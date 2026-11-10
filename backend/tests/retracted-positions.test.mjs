import { describe, expect, it } from 'vitest';
import { openDatabase } from '../../db/connection.mjs';
import { createEngine } from '../engine.mjs';
import { appendInsight } from '../insights.mjs';
import { readSnapshot, replayEvents, transaction } from '../store.mjs';
import { useEngineFixture } from './support.mjs';

const venue = '场馆提前开门';
const retraction = '我收回刚才的意见。我反对场馆提前开门。';
const say = (speakerId, text, proposal) => ({ speakerId, text, proposal });
const first = action => say('manager', '我支持' + action + '。');
const second = action => say('engineer', '我赞成' + action + '。');
const consensus = (action, turns = [1, 2]) => ({ kind: 'consensus', text: '双方一致主张' + action, turns });
const disagreement = (action, turns) => ({ kind: 'disagreement', text: '双方对是否' + action + '存在分歧', turns });
const record = proposal => say('engineer', '我会在周五公布统计结果。', proposal);
const closingLine = insight => (insight.kind === 'consensus' ? '本场共识：' : '本场分歧：') + insight.text + '。';

function readPublic(filename, roomId) {
  const reader = openDatabase(filename, { readOnly: true });
  try {
    const snapshot = readSnapshot(reader, roomId);
    const events = replayEvents(reader, roomId, 0);
    return { snapshot, events, publications: events.filter(e => e.event === 'insight.published').map(e => e.data.insight) };
  } finally {
    reader.close();
  }
}

// Observe committed output at each call boundary, before the model proposes the next step.
// Turn indices in the script are resolved to actual server-assigned speech IDs.
async function broadcast(f, action, turns, proposedSummary) {
  const topic = '是否应该' + action + '？';
  const engine = createEngine({ db: f.db, model: f.model, log() {} });
  const { roomId } = engine.create({ topic, expertCount: 2, stepLimit: turns.length });
  const live = [];
  f.model.proposals.roster = f.guests.slice(0, 3);
  f.model.proposals.opening = { id: 'intro', speakerId: 'host', text: topic };
  f.model.discuss = async ({ transcript }) => {
    live.push(readPublic(f.filename, roomId));
    const step = live.length;
    const { speakerId, text, proposal } = turns[step - 1];
    const insights = proposal ? [{ kind: proposal.kind, text: proposal.text,
      sourceIds: proposal.turns.map(index => transcript[index].speechId) }] : [];
    return { candidates: [{ id: 'turn-' + step, speakerId, intent: 'supplement', replyTo: transcript.at(-1).speechId, text }],
      hostFollowUp: null, insights };
  };
  const oldQuote = f.guests[1].name + '说：“' + turns[0].text + '”';
  f.model.proposals.summary = () => {
    live.push(readPublic(f.filename, roomId));
    return proposedSummary ?? [closingLine(consensus(action)), closingLine(disagreement(action)), oldQuote].join('');
  };
  expect(engine.requestRoster(roomId).status).toBe(202);
  await engine.drain();
  expect(engine.start(roomId).status).toBe(200);
  await engine.drain();
  const ended = readPublic(f.filename, roomId);
  expect(ended.snapshot.state).toBe('ended');
  expect(ended.events.filter(e => e.event === 'speech.published').map(e => e.data.speech.text))
    .toEqual([topic, ...turns.map(turn => turn.text)]);
  expect(ended.events.filter(e => e.event === 'room.ended').map(e => e.data.summary)).toEqual([ended.snapshot.summary]);
  expect(live.every(point => point.snapshot.state === 'live')).toBe(true);
  return { live, ended, oldQuote, summaryLines: f.model.calls.summary[0].summaryLines };
}

describe('用发言的播出顺序复核立场', () => {
  const fixture = useEngineFixture();

  it.each([venue, '推迟提交报告'])('%s：改口后才提交旧共识，公开事件、快照和总结均应拒绝', async action => {
    const agree = consensus(action);
    const { ended, oldQuote, summaryLines } = await broadcast(fixture(), action, [
      first(action), second(action), say('manager', '我收回刚才的意见。我反对' + action + '。'), record(agree),
    ]);
    expect.soft(ended.publications, '改口在前，模型提案在后').toEqual([]);
    expect.soft(ended.snapshot.insights, '独立连接读出的当前洞察').toEqual([]);
    expect.soft(ended.snapshot.summary, '主持人最终总结').not.toContain(agree.text);
    expect.soft(ended.snapshot.summary).not.toContain(oldQuote);
    expect.soft(summaryLines).not.toContain(closingLine(agree));
  });

  it.each([
    ['先发共识', true, '场馆提前开门', '我收回刚才的意见。我坚决反对场馆提前开门。'],
    ['迟报共识', false, '场馆提前开门', '我坚决反对场馆提前开门。'],
    ['先发共识', true, '延长自习室开放时间', '我不再支持延长自习室开放时间了。'],
    ['迟报共识', false, '开放夜间预约', '我不再支持开放夜间预约了。'],
  ])('%s后复核“%s / %s / %s”的公开版本', async (_, early, action, text) => {
    const agree = consensus(action);
    const change = say('manager', text);
    const { ended, oldQuote } = await broadcast(fixture(), action, [
      first(action), second(action), ...(early ? [record(agree), change] : [change, record(agree)]),
    ]);
    expect(ended.publications.map(i => Boolean(i.withdrawnBy))).toEqual(early ? [false, true] : []);
    expect(ended.snapshot.insights.filter(i => !i.withdrawnBy)).toEqual([]);
    expect(ended.snapshot.summary).not.toContain(agree.text);
    expect(ended.snapshot.summary).not.toContain(oldQuote);
  });

  it('先发布有据共识，改口当轮没有模型修订也要向直播观众纠正', async () => {
    const agree = consensus(venue);
    const { live, ended, oldQuote } = await broadcast(fixture(), venue, [
      first(venue), second(venue), record(agree), say('manager', retraction),
    ]);
    const earlier = live[3];
    expect(earlier.publications).toHaveLength(1);
    const [original] = earlier.publications;
    expect(original).toMatchObject({ kind: 'consensus', text: agree.text,
      citations: earlier.snapshot.speeches.slice(1, 3).map(({ speechId }) => ({ speechId })) });
    expect(original).not.toHaveProperty('withdrawnBy');
    expect(earlier.snapshot.insights).toEqual([original]);
    expect(ended.events.slice(0, earlier.events.length)).toEqual(earlier.events);
    const change = ended.snapshot.speeches[4];
    expect.soft(ended.publications, '保留首次真实发布，再追加撤回版本').toHaveLength(2);
    const revision = ended.publications[1];
    expect.soft(revision).toMatchObject({ insightId: original.insightId, kind: original.kind, text: original.text,
      citations: original.citations, withdrawnBy: change.speechId });
    expect.soft(revision?.seq).toBeGreaterThan(change.seq);
    expect.soft(live[4].snapshot.insights, '房间尚未结束时当前版本已经修订').toEqual([revision]);
    expect.soft(ended.snapshot.insights).toEqual([revision]);
    expect.soft(ended.snapshot.summary).not.toContain(agree.text);
    expect.soft(ended.snapshot.summary).not.toContain(oldQuote);
  });

  it('同一讨论步先播出改口，再处理只引两条旧原话的提案', async () => {
    const agree = consensus(venue);
    const { ended } = await broadcast(fixture(), venue, [
      first(venue), second(venue), say('manager', retraction, agree),
    ]);
    expect.soft(ended.publications).toEqual([]);
    expect.soft(ended.snapshot.insights).toEqual([]);
    expect.soft(ended.snapshot.summary).not.toContain(agree.text);
  });

  it('只收回支持也会终止共识，尚未说反对时不能发布分歧', async () => {
    const agree = consensus(venue);
    const dispute = disagreement(venue, [2, 4]);
    const { ended } = await broadcast(fixture(), venue, [
      first(venue), second(venue), record(agree), say('manager', '我收回对场馆提前开门的支持。'),
      say('engineer', '请大家先核对两份记录。', dispute),
    ]);
    const [original, revision] = ended.publications;
    expect.soft(ended.publications).toHaveLength(2);
    expect.soft(revision).toMatchObject({ insightId: original.insightId, withdrawnBy: ended.snapshot.speeches[4].speechId });
    expect.soft(ended.snapshot.insights.filter(item => !item.withdrawnBy)).toEqual([]);
    expect.soft(ended.snapshot.summary).not.toContain(agree.text);
    expect.soft(ended.snapshot.summary).not.toContain(dispute.text);
  });

  it.each([
    ['改口谈另一项决定', venue, '我收回对提前售票的意见。我反对提前售票。'],
    ['相同动作、不同适用条件', '周六提前开门', '我收回对周日提前开门的意见。我反对周日提前开门。'],
    ['不同条件前置', '周六提前开门', '周日，我反对提前开门。'],
    ['追问同一决定', venue, '场馆提前开门后，谁先到岗？'],
  ])('%s仍保留此前有据共识', async (_, action, later) => {
    const agree = consensus(action);
    const { ended } = await broadcast(fixture(), action, [
      first(action), second(action), record(agree), say('manager', later),
    ]);
    expect(ended.publications).toHaveLength(1);
    expect(ended.publications[0]).toMatchObject({ kind: 'consensus', text: agree.text });
    expect(ended.publications[0]).not.toHaveProperty('withdrawnBy');
    expect(ended.snapshot.insights).toEqual(ended.publications);
    expect(ended.snapshot.summary).toContain(closingLine(agree));
  });

  it('前置相同的条件后明确改为反对，仍应修订原共识', async () => {
    const action = '周六提前开门';
    const agree = consensus(action);
    const { ended } = await broadcast(fixture(), action, [
      first(action), second(action), record(agree), say('manager', '周六，我反对提前开门。'),
    ]);
    expect(ended.publications).toHaveLength(2);
    expect(ended.publications[1]).toMatchObject({ insightId: ended.publications[0].insightId,
      withdrawnBy: ended.snapshot.speeches[4].speechId });
    expect(ended.snapshot.insights).toEqual([ended.publications[1]]);
    expect(ended.snapshot.summary).not.toContain(agree.text);
  });

  it('同一条发言里有两个决定时，只撤回另一项不应改变当前共识', async () => {
    const action = '提前开门';
    const agree = consensus(action);
    const { ended } = await broadcast(fixture(), action, [
      say('manager', '我支持提前开门。我支持延后闭馆。'), second(action), record(agree),
      say('manager', '我收回对延后闭馆的支持。'),
    ]);
    expect(ended.publications).toHaveLength(1);
    expect(ended.snapshot.insights).toEqual(ended.publications);
    expect(ended.snapshot.insights[0]).not.toHaveProperty('withdrawnBy');
    expect(ended.snapshot.summary).toContain(closingLine(agree));
  });

  it.each(['我赞同场馆提前开门。', '我支持场馆提前开门。'])('用“%s”重申后仅新引文能恢复共识', async renewed => {
    const agree = consensus(venue);
    const { live, ended, oldQuote } = await broadcast(fixture(), venue, [
      first(venue), second(venue), record(agree), say('manager', retraction), say('manager', renewed),
      say('engineer', '先请大家核对刚才的记录。', agree),
      say('manager', '值班名单周四最后确认。', consensus(venue, [5, 2])),
    ]);
    const afterWithdrawal = live[4].publications;
    expect.soft(afterWithdrawal).toHaveLength(2);
    expect.soft(live[6].publications).toEqual(afterWithdrawal);
    expect.soft(live[6].snapshot.insights.filter(item => !item.withdrawnBy), '以前的两条原话不能恢复洞察').toEqual([]);
    const current = ended.snapshot.insights.filter(item => !item.withdrawnBy);
    expect(current).toHaveLength(1);
    expect(current[0]).toMatchObject({ text: agree.text,
      citations: [5, 2].map(index => ({ speechId: ended.snapshot.speeches[index].speechId })) });
    expect(ended.publications.at(-1)).toEqual(current[0]);
    expect(current[0].citations.map(c => c.speechId)).not.toContain(ended.snapshot.speeches[1].speechId);
    expect(ended.snapshot.summary).toContain(closingLine(agree));
    if (renewed !== first(venue).text) expect(ended.snapshot.summary).not.toContain(oldQuote);
  });

  it('纯撤回后重新赞成且未提议新洞察，主持人只能选现行原话收尾', async () => {
    const f = fixture();
    const agree = consensus(venue);
    const withdrawn = '我收回对场馆提前开门的支持。';
    const renewed = '我再次赞成场馆提前开门。';
    const withdrawnQuote = f.guests[1].name + '说：“' + withdrawn + '”';
    const { ended, oldQuote, summaryLines } = await broadcast(f, venue, [
      first(venue), second(venue), record(agree), say('manager', withdrawn), say('manager', renewed),
    ], withdrawnQuote);
    expect.soft(ended.publications).toHaveLength(2);
    expect.soft(ended.snapshot.insights.filter(item => !item.withdrawnBy)).toEqual([]);
    for (const obsolete of [oldQuote, withdrawnQuote, closingLine(agree)]) {
      expect.soft(summaryLines).not.toContain(obsolete);
      expect.soft(ended.snapshot.summary).not.toContain(obsolete);
    }
    for (const current of [f.guests[1].name + '说：“' + renewed + '”', f.guests[2].name + '说：“' + second(venue).text + '”']) {
      expect.soft(summaryLines).toContain(current);
      expect.soft(ended.snapshot.summary).toContain(current);
    }
  });

  it('恢复已播出改口、尚未收尾的旧房，只追加一次修订并重审总结供选', async () => {
    const f = fixture();
    const agree = consensus(venue);
    const roomId = f.room({ topic: '是否应该场馆提前开门？' });
    f.addSpeech(roomId, { id: 'old-a', speakerId: 'manager', text: first(venue).text });
    f.addSpeech(roomId, { id: 'old-b', speakerId: 'engineer', text: second(venue).text });
    transaction(f.db, () => appendInsight(f.db, roomId, {
      kind: agree.kind, text: agree.text, sourceIds: ['old-a', 'old-b'],
    }));
    // The old publisher committed the reversal and its checkpoint before exiting.
    f.addSpeech(roomId, { id: 'reversal', speakerId: 'manager', text: retraction });
    f.db.prepare("UPDATE rooms SET step_limit = 3, checkpoint_json = json_set(checkpoint_json, '$.round', 3) WHERE id = ?")
      .run(roomId);
    const before = readPublic(f.filename, roomId);
    expect(before.publications).toHaveLength(1);
    const [original] = before.publications;
    expect(original).not.toHaveProperty('withdrawnBy');
    const oldQuote = f.guests[1].name + '说：“' + first(venue).text + '”';
    f.model.proposals.summary = closingLine(agree) + oldQuote;
    const engine = createEngine({ db: f.db, model: f.model, log() {} });
    engine.recover();
    await engine.drain();
    engine.recover();
    await engine.drain();

    const after = readPublic(f.filename, roomId);
    expect(after.snapshot.state).toBe('ended');
    expect(after.events.slice(0, before.events.length)).toEqual(before.events);
    expect.soft(after.publications).toHaveLength(2);
    const revision = after.publications[1];
    expect.soft(revision).toMatchObject({ insightId: original.insightId, withdrawnBy: 'reversal' });
    expect.soft(after.snapshot.insights).toEqual([revision]);
    expect(after.events.filter(e => e.event === 'room.ended').map(e => e.data.summary)).toEqual([after.snapshot.summary]);
    expect(f.model.calls.summary).toHaveLength(1);
    expect.soft(f.model.calls.summary[0].summaryLines).not.toContain(closingLine(agree));
    expect.soft(f.model.calls.summary[0].summaryLines).not.toContain(oldQuote);
    expect.soft(after.snapshot.summary).not.toContain(agree.text);
    expect.soft(after.snapshot.summary).not.toContain(oldQuote);
  });

  it.each([
    retraction, '我改主意了。我反对场馆提前开门。', '我原先支持场馆提前开门，现在我反对场馆提前开门。',
  ])('“%s”触发修订，收到有据提案后才能发布分歧', async changed => {
    const agree = consensus(venue);
    const dispute = disagreement(venue, [2, 4]);
    const { live, ended } = await broadcast(fixture(), venue, [
      first(venue), second(venue), record(agree), say('manager', changed),
      say('engineer', '下次再对照实际到馆人数。', dispute),
    ]);
    expect.soft(live[4].publications.map(item => item.kind)).not.toContain('disagreement');
    const active = ended.snapshot.insights.filter(item => !item.withdrawnBy);
    expect.soft(active).toHaveLength(1);
    expect.soft(active[0]).toMatchObject({ kind: 'disagreement', text: dispute.text,
      citations: [2, 4].map(index => ({ speechId: ended.snapshot.speeches[index].speechId })) });
    expect.soft(ended.snapshot.summary).toContain(closingLine(dispute));
    expect.soft(ended.snapshot.summary).not.toContain(agree.text);
  });
});
