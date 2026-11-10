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
