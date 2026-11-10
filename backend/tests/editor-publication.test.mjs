import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { openDatabase } from '../../db/connection.mjs';
import { createEngine } from '../engine.mjs';
import { runDiscussionRound } from '../round.mjs';
import { cursor, emit, readSnapshot, replayEvents, transaction } from '../store.mjs';
import { useEngineFixture } from './support.mjs';

const stage = name => JSON.parse(readFileSync(new URL('../../docs/stage-06/' + name, import.meta.url), 'utf8'));
const recording = stage('gemini-room.json');
const review = stage('gemini-review.json').findings;
const newTopic = '学校冷库发生偏温时，是否当日停用该批样品？';
const unsupported = '今后所有偏温样品都按销毁流程处理。';
const statement = '我主张当天暂停使用，等复检以后再解封。';

function rehearsal(f) {
  const guests = recording.guests.map(({ guestId, ...guest }, i) => ({ ...f.guests[i], ...guest, id: guestId }));
  return f.room({ topic: recording.topic, guests, expertCount: 2 });
}

function proposalAt(seq) {
  const item = recording.insightHistory.find(turn => turn.seq === seq);
  return { kind: item.kind, text: item.text, sourceIds: item.citations.map(source => source.speechId) };
}

function addRecording(f, roomId, count) {
  for (const { speechId: id, guestId: speakerId, text } of recording.speeches.slice(0, count)) {
    f.addSpeech(roomId, { id, speakerId, text });
  }
}

function readPublic(f, roomId, after) {
  const reader = openDatabase(f.filename, { readOnly: true });
  try {
    return { snapshot: readSnapshot(reader, roomId), frames: replayEvents(reader, roomId, after),
      citations: reader.prepare('SELECT speech_id FROM citations WHERE room_id = ? ORDER BY position').all(roomId).map(row => row.speech_id) };
  } finally {
    reader.close();
  }
}

async function closeRoom(f, roomId, response) {
  f.db.prepare("UPDATE rooms SET step_limit = 1, checkpoint_json = json_set(checkpoint_json, '$.round', 1) WHERE id = ?").run(roomId);
  f.model.proposals.summary = response;
  const engine = createEngine({ db: f.db, model: f.model });
  engine.recover();
  await engine.drain();
  const { frames, snapshot } = readPublic(f, roomId, 0);
  expect(snapshot.state).toBe('ended');
  expect(frames.filter(frame => frame.event === 'room.ended').map(frame => frame.data.summary)).toEqual([snapshot.summary]);
  return snapshot.summary;
}

describe('已播立场与主持人收尾的发布边界', () => {
  const fixture = useEngineFixture();

  it('I19@19 的提问不能代替第二方立场，仍播出同一步的有效专家回应', async () => {
    const f = fixture();
    const roomId = rehearsal(f);
    addRecording(f, roomId, 3);
    const before = readSnapshot(f.db, roomId);
    const bad = proposalAt(19);
    expect(bad.text).toBe(review.find(row => row.target === 'I19@19').originalProposition);
    f.model.proposals.insights = [bad];
    const next = recording.speeches[3];
    f.model.proposals.candidates = [{ id: 'response', speakerId: next.guestId, intent: 'rebut',
      replyTo: before.speeches.at(-1).speechId, text: next.text }];
    await runDiscussionRound(f.db, f.model, roomId);
    const { snapshot, frames, citations } = readPublic(f, roomId, before.cursor);
    expect(snapshot.state).toBe('live');
    expect(snapshot.speeches.at(-1).text).toBe(next.text);
    expect(frames.filter(frame => frame.event === 'speech.published')).toHaveLength(1);
    expect({ insights: snapshot.insights, publications: frames.filter(frame => frame.event === 'insight.published'), citations })
      .toEqual({ insights: [], publications: [], citations: [] });
  });

  it('I19@34 的两方陈述照常发布，整段旧总结不能把未表态的共同目标写进收尾', async () => {
    const f = fixture();
    const roomId = rehearsal(f);
    addRecording(f, roomId, 6);
    const supported = proposalAt(34);
    expect(review.find(row => row.target === 'I19@34')).toMatchObject({ decision: '保留', originalProposition: supported.text });
    f.model.proposals.insights = [supported];
    await runDiscussionRound(f.db, f.model, roomId);
    const { snapshot, frames, citations } = readPublic(f, roomId, 0);
    expect(snapshot.insights).toHaveLength(1);
    expect(frames.filter(frame => frame.event === 'insight.published').map(frame => frame.data.insight)).toEqual(snapshot.insights);
    expect(citations).toEqual(supported.sourceIds);
    const result = await closeRoom(f, roomId, recording.summary);
    expect(result).toContain(supported.text);
    expect(result).not.toContain('最大化服务于公共文化事业');
    expect(result).not.toContain('按比例拆分');
  });

  it('新议题中没有问号的设问也要暂缓；包含后续提问的明确陈述仍可引用', async () => {
    const f = fixture();
    const roomId = f.room({ topic: newTopic });
    f.addSpeech(roomId, { id: 'ask', speakerId: 'host', text: '请说明是否应该立即停用样品。' });
    f.addSpeech(roomId, { id: 'first', speakerId: 'manager', text: statement });
    const finding = { kind: 'disagreement', text: '两位对复检前要不要停用意见不同。', sourceIds: ['ask', 'first'] };
    f.model.proposals.insights = [finding];
    await runDiscussionRound(f.db, f.model, roomId);
    expect(readPublic(f, roomId, 0).snapshot.insights).toEqual([]);
    f.addSpeech(roomId, { id: 'second', speakerId: 'engineer', text: '我反对立即停用，复检后再决定。由谁负责复检？' });
    f.model.proposals.insights = [{ ...finding, sourceIds: ['first', 'second'] }];
    await runDiscussionRound(f.db, f.model, roomId);
    expect(readPublic(f, roomId, 0).citations).toEqual(['first', 'second']);
    const result = await closeRoom(f, roomId, unsupported);
    expect(result).toContain(finding.text);
    expect(result).not.toContain('销毁');
  });

  it('旧库已发布的薄弱洞察保留历史，但恢复收尾时不能作为已证共识再播', async () => {
    const f = fixture();
    const roomId = rehearsal(f);
    addRecording(f, roomId, 2);
    const old = proposalAt(19);
    const insightId = 'legacy-I19';
    // Recreate the pre-gate projection and its matching immutable event.
    transaction(f.db, () => {
      const seq = cursor(f.db, roomId) + 1;
      f.db.prepare('INSERT INTO insights(room_id,id,kind,text,seq) VALUES(?,?,?,?,?)')
        .run(roomId, insightId, old.kind, old.text, seq);
      old.sourceIds.forEach((speechId, i) => f.db.prepare('INSERT INTO citations(room_id,insight_id,speech_id,position) VALUES(?,?,?,?)')
        .run(roomId, insightId, speechId, i + 1));
      emit(f.db, roomId, 'insight.published', { insight: { insightId, kind: old.kind, text: old.text, seq,
        citations: old.sourceIds.map(speechId => ({ speechId })) } });
    });
    const before = readPublic(f, roomId, 0);
    const result = await closeRoom(f, roomId, '本场分歧：' + old.text);
    expect(result).not.toContain(old.text);
    expect(f.model.calls.summary[0].summaryLines).not.toContain('本场分歧：' + old.text);
    const after = readPublic(f, roomId, 0);
    expect(after.snapshot.insights).toEqual(before.snapshot.insights);
    expect(after.frames.slice(0, before.frames.length)).toEqual(before.frames);
  });

  it('问号位于引述的标题、主持人明确选边时，实际陈述可引；旁述背景再请教则暂缓', async () => {
    const f = fixture();
    const roomId = f.room({ topic: '展览要用哪个标题？' });
    f.addSpeech(roomId, { id: 'intro', speakerId: 'engineer', text: '展期只剩两天了。你选哪个标题？' });
    f.addSpeech(roomId, { id: 'first', speakerId: 'manager', text: '我建议用简短的地名。' });
    f.addSpeech(roomId, { id: 'second', speakerId: 'host', text: '我支持用“候鸟去哪儿？”当展览标题。' });
    const finding = { kind: 'disagreement', text: '主持人和馆员选择了不同的展览标题。', sourceIds: ['intro', 'first'] };
    f.model.proposals.insights = [finding];
    await runDiscussionRound(f.db, f.model, roomId);
    expect(readPublic(f, roomId, 0).snapshot.insights).toEqual([]);
    f.model.proposals.insights = [{ ...finding, sourceIds: ['first', 'second'] }];
    await runDiscussionRound(f.db, f.model, roomId);
    expect(readPublic(f, roomId, 0).citations).toEqual(['first', 'second']);
  });

  it.each([
    ['请教一下大家对预约制的看法。', false],
    ['我不知道该不该预约。', false],
    ['我没有意见。', false],
    ['请两位介绍一下各自的看法。', false],
    ['我只是想确认一下大家的看法。', false],
    ['我支持提前预约，是否有空位可以事先查清。', true],
    ['我对票价没有意见，但我支持提前预约。', true],
    ['我只是想确认一下大家的看法。我支持提前预约。', true],
    ['我支持提前预约，请两位介绍一下各自的看法？', true],
    ['我支持提前预约，还是反对提前预约？', false],
  ])('引用专家原话“%s”的发布结果为 %s', async (text, publish) => {
    const f = fixture();
    const roomId = f.room({ topic: '参观展览是否要提前预约？' });
    f.addSpeech(roomId, { id: 'first', speakerId: 'manager', text: '我赞成提前预约。' });
    f.addSpeech(roomId, { id: 'second', speakerId: 'engineer', text });
    f.model.proposals.insights = [{ kind: 'consensus', text: '两人赞成提前预约。', sourceIds: ['first', 'second'] }];
    await runDiscussionRound(f.db, f.model, roomId);
    const { citations, snapshot, frames } = readPublic(f, roomId, 0);
    expect(citations).toEqual(publish ? ['first', 'second'] : []);
    expect(snapshot.insights).toHaveLength(publish ? 1 : 0);
    expect(frames.filter(frame => frame.event === 'insight.published').map(frame => frame.data.insight)).toEqual(snapshot.insights);
  });

  it('总结可选取具体嘉宾逐字陈述，模型混入的隐含共同决定不进入同一段', async () => {
    const f = fixture();
    const roomId = f.room({ topic: newTopic });
    f.addSpeech(roomId, { id: 'first', speakerId: 'manager', text: statement });
    f.addSpeech(roomId, { id: 'another', speakerId: 'engineer', text: '我只负责记录温度。' });
    const name = f.guests.find(guest => guest.id === 'manager').name;
    const line = name + '说：“' + statement + '”';
    expect(await closeRoom(f, roomId, line + unsupported)).toBe(line);
  });
});

describe('正常开播后，以两方原话核对提案中的决定与立场', () => {
  const fixture = useEngineFixture();
  const topic = '场馆的门应该提前开吗？';
  const agreed = '双方一致主张提前开门';
  const disputed = '双方对是否提前开门存在分歧';
  const first = '我支持场馆提前开门。';
  const opposite = '我反对场馆提前开门。';
  const closingTurn = '这条补充意见也应该播出。';
  it.each([
    ['相反的立场不能作为肯定共识', first, opposite, 'consensus', agreed, false],
    ['同一行动两人都赞成', first, '我也赞成场馆提前开门。', 'consensus', agreed, true],
    ['两人都反对也不能发布肯定共识', opposite, '我不赞成场馆提前开门。', 'consensus', agreed, false],
    ['两人均表示反对时可以发布否定共识', opposite, '我不赞成场馆提前开门。', 'consensus', '双方都反对场馆提前开门', true],
    ['条件不同不能写成无条件共识', '若有人值班，我赞同场馆提前开门。', '仅在双休日我才主张场馆提前开门。', 'consensus', agreed, false],
    ['不能去掉两人相同的前提', '只有安排值班，我才赞成提前开门。', '只有安排值班，我才支持提前开门。', 'consensus', agreed, false],
    ['相同条件和行动可共同认可', '我赞成满员时暂停售票。', '我建议满员时暂停售票。', 'consensus', '双方主张满员时暂停售票', true],
    ['两人说的触发条件不同', '我赞成满员时暂停售票。', '我赞成检票设备故障时暂停售票。', 'consensus', '双方主张满员时暂停售票', false],
    ['同一条件下不能把相反操作合并', '我赞成满员时暂停售票。', '我主张满员时恢复售票。', 'consensus', '双方主张满员时暂停售票', false],
    ['两位支持暂停不能归因为支持恢复', '我赞成满员时暂停售票。', '我赞成满员时暂停售票。', 'consensus', '双方主张满员时恢复售票', false],
    ['条件不同不能把表面正反判为分歧', '我赞成满员时暂停售票。', '我反对检票设备故障时暂停售票。', 'disagreement', '双方对是否满员时暂停售票意见不同', false],
    ['原话说的是两项决定', first, '我反对场馆提前售票。', 'disagreement', disputed, false],
    ['赞同同一安排不能写成分歧', first, '我赞同场馆提前开门。', 'disagreement', disputed, false],
    ['另一个议题的共识不能借用本题原话', first, first, 'consensus', '双方同意场馆提前售票', false],
    ['两方确实就同一决定意见相反', first, opposite, 'disagreement', disputed, true],
    ['新议题上的否定用语', '我建议推迟提交报告。', '我不赞成推迟提交报告。', 'disagreement', '双方对是否推迟提交报告意见不同', true],
  ])('%s', async (_, left, right, kind, text, publish) => {
    const f = fixture();
    const engine = createEngine({ db: f.db, model: f.model, log() {} });
    const question = text.includes('报告') ? '报告何时提交？' : text.includes('售票') ? '何时应该停止售票？' : topic;
    const { roomId } = engine.create({ topic: question, expertCount: 2, stepLimit: 3 });
    f.model.proposals.roster = f.guests.slice(0, 3);
    f.model.proposals.opening = { id: 'open', speakerId: 'host', text: question };
    f.model.discuss = async ({ transcript }) => {
      const step = transcript.length;
      const turn = [left, right, closingTurn][step - 1];
      return {
        candidates: [{ id: 'c-' + step, speakerId: step === 2 ? 'engineer' : 'manager',
          intent: 'rebut', replyTo: transcript.at(-1).speechId, text: turn }],
        hostFollowUp: null, insights: step === 3 ? [{ kind, text, sourceIds: transcript.slice(1).map(s => s.speechId) }] : [],
      };
    };
    const conclusion = (kind === 'consensus' ? '本场共识：' : '本场分歧：') + text + '。';
    f.model.proposals.summary = conclusion;
    expect(engine.requestRoster(roomId).status).toBe(202);
    await engine.drain();
    expect(engine.start(roomId).status).toBe(200);
    await engine.drain();

    const { snapshot, frames, citations } = readPublic(f, roomId, 0);
    expect(snapshot.state).toBe('ended');
    expect(frames.filter(e => e.event === 'speech.published').map(e => e.data.speech.text)).toEqual([question, left, right, closingTurn]);
    const proposals = publish ? [{ kind, text }] : [];
    const observable = insight => ({ kind: insight.kind, text: insight.text });
    expect.soft(frames.filter(e => e.event === 'insight.published').map(e => observable(e.data.insight)), '公开事件').toEqual(proposals);
    expect.soft(snapshot.insights.map(observable), 'SQLite 快照').toEqual(proposals);
    expect.soft(citations, '已写入引文').toEqual(publish ? snapshot.speeches.slice(1, 3).map(s => s.speechId) : []);
    expect.soft(snapshot.summary.includes(conclusion), '主持总结：' + snapshot.summary).toBe(publish);
    expect(frames.filter(e => e.event === 'room.ended').map(e => e.data.summary)).toEqual([snapshot.summary]);
  });
});
