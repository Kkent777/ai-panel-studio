import { expect, it } from 'vitest';
import { openDatabase } from '../../db/connection.mjs';
import { closingEvidence } from '../editorial.mjs';
import { runDiscussionRound } from '../round.mjs';
import { readSnapshot, replayEvents } from '../store.mjs';
import { useEngineFixture } from './support.mjs';

const fixture = useEngineFixture();
const question = '社区图书馆周六只有两名值班员，应提前一小时开门，还是维持原开门时间并在午间增开借阅台？';
const early = '我认为提前一小时开门更合理，早间社区居民的阅读积极性普遍较高，能有效利用馆内高峰前后的空档。';
const noon = '提前开门忽视了上班族午休的借阅需求，维持原开门时间并利用午间值班才是更全面的服务覆盖。';

function start(topic) {
  const f = fixture();
  const roomId = f.room({ topic });
  f.addSpeech(roomId, { id: 'opening', speakerId: 'host', text: topic });
  return { f, roomId };
}
async function turn(f, roomId, id, speakerId, text, insights = []) {
  const last = readSnapshot(f.db, roomId).speeches.at(-1);
  f.model.proposals.candidates = [{ id, speakerId, text, intent: 'supplement', replyTo: last.speechId }];
  f.model.proposals.insights = insights;
  await runDiscussionRound(f.db, f.model, roomId);
  return readSnapshot(f.db, roomId);
}

it.each([false, true])('真实图书馆两方表态已播、缺少有效模型分歧（过度概括=%s），直播和结束均可核对两句原话', async invalid => {
  const { f, roomId } = start(question);
  const one = await turn(f, roomId, 'a', 'manager', early);
  expect(one.insights).toEqual([]);
  const weak = { kind: 'consensus', text: '双方都支持全天无人值守。', sourceIds: one.speeches.map(s => s.speechId) };
  const live = await turn(f, roomId, 'b', 'engineer', noon, invalid ? [weak] : []);
  expect(live.state).toBe('live');
  expect(live.insights).toHaveLength(1);
  const [dispute] = live.insights;
  expect(dispute).toMatchObject({ kind: 'disagreement', citations: live.speeches.slice(1).map(({speechId}) => ({speechId})) });
  expect(dispute.text).toContain('提前一小时开门');
  expect(dispute.text).toContain('维持原开门时间');
  expect(closingEvidence(live).summaryLines[0]).toContain(dispute.text);
  await turn(f, roomId, 'c', 'engineer', '建议先记录客流。');
  const reader = openDatabase(f.filename, { readOnly: true });
  try {
    expect(readSnapshot(reader, roomId).insights).toEqual([dispute]);
    expect(replayEvents(reader, roomId, 0).filter(e => e.event === 'insight.published').map(e => e.data.insight)).toEqual([dispute]);
  } finally { reader.close(); }
});

it.each([
  ['我支持上门取件。', '我支持快递寄送。', 1],
  ['我选择上门取件。因为社区住户白天要上班，夜间有专人接单。', '我选择快递寄送。因为取件网点遍布各区。', 1],
  ['我选择上门取件。因为这里白天有人，但仅限周三。', '我选择快递寄送。', 0],
  ['我选择上门取件。因为这只是我引用的例句。', '我选择快递寄送。', 0],
  ['我选择上门取件。因为主管说应该这样回答，我实际支持快递寄送。', '我选择快递寄送。', 0],
  ['我支持上门取件。', '如果仓库有人，我支持快递寄送。', 0],
  ['我支持上门取件。', '我支持快递寄送，但只在周三。', 0],
  ['我支持上门取件。', '有人主张快递寄送，我还没有决定。', 0],
  ['我支持上门取件。', '快递寄送值得考虑吗？', 0],
  ['我支持上门取件。', '我支持上门取件。我也支持快递寄送。', 0],
  ['我支持上门取件。', '我支持快递寄送补贴。', 0],
  ['我支持上门取件。', '我支持提前开门。', 0],
  ['两项措施可以同时实施。我支持上门取件。', '我也同意两项措施同时实施。我支持快递寄送。', 0],
  ['人手充足的话，我支持上门取件。', '人手不足的话，我支持快递寄送。', 0],
  ['上门取件更合理这个说法我完全不同意。', '我支持快递寄送。', 0],
  ['馆长的原话是，上门取件更合理。', '我支持快递寄送。', 0],
  ['我支持上门取件。两种办法完全可以并行。', '我支持快递寄送。', 0],
])('异题中按公开选择核实两人原话：%s / %s', async (left, right, count) => {
  const {f, roomId} = start('维修单应该上门取件，还是快递寄送？');
  await turn(f, roomId, 'a', 'manager', left);
  const live = await turn(f, roomId, 'b', 'engineer', right);
  expect(live.insights).toHaveLength(count);
});

it('同一议题重复提案与改选：保留首次来源、改选后修订旧卡', async () => {
  const { f, roomId } = start('维修单应该上门取件，还是快递寄送？');
  await turn(f, roomId, 'a', 'manager', '我支持上门取件。');
  const live = await turn(f, roomId, 'b', 'engineer', '我支持快递寄送。');
  const first = live.insights[0];
  const rephrase = { kind: 'disagreement', text: '双方对上门取件还是快递寄送存在分歧。',
    sourceIds: live.speeches.slice(1).map(s => s.speechId) };
  const confirmed = await turn(f, roomId, 'c', 'engineer', '下周汇总收件记录。', [rephrase]);
  expect(confirmed.insights).toEqual([first]);
  const switched = await turn(f, roomId, 'd', 'manager', '我现在支持快递寄送。');
  expect(switched.insights.filter(i => !i.withdrawnBy)).toEqual([]);
  expect(switched.insights[0].withdrawnBy).toBe(switched.speeches.at(-1).speechId);
  expect(closingEvidence(switched).summaryLines.join('')).not.toContain(first.text);
});

it('只有一句带理由的明确表态，后续无条件收回也可修订旧卡', async () => {
  const { f, roomId } = start(question);
  await turn(f, roomId, 'a', 'manager', early);
  await turn(f, roomId, 'b', 'engineer', noon);
  const withdrawn = await turn(f, roomId, 'c', 'engineer', '我收回刚才的意见。');
  expect(withdrawn.insights).toHaveLength(1);
  expect(withdrawn.insights[0].withdrawnBy).toBe(withdrawn.speeches.at(-1).speechId);
});

it.each([
  [question, '我支持提前一小时开门，早间人流高峰期能更高效地满足周边居民的借阅需求。',
    '我支持午间增开借阅台，这样不仅能覆盖下班族群，也能避免员工疲劳作战导致的服务质量下降。', true],
  ['邮局应该提早一小时营业，还是沿用现有营业时段并在午休开放自提柜？',
    '我支持提早一小时营业，排队的居民可以提前取件。', '我支持午休开放自提柜，也能减少等候时间。', true],
  ['邮局应该沿用现有营业时段，还是沿用现有营业时段并开放自提柜？',
    '我支持沿用现有营业时段。', '我支持沿用现有营业时段并开放自提柜。', false],
  ['社区应该开设夜间班，还是增加导诊台并提供咨询？', '我支持开设夜间班。', '我支持提供咨询。', false],
  ['社区应该开设夜间班，还是保留原值班热线并提供咨询？', '我支持开设夜间班。', '我支持提供咨询。', false],
  ['邮局应该延长取餐时间，还是保持现有营业时间并提供自提柜？', '我支持延长取餐时间。', '我支持提供自提柜。', false],
  ['维修单应该上门取件，还是维持原流程并上门取件？', '我支持上门取件。', '我支持维持原流程并上门取件。', false],
  [question, '我支持提前一小时开门，但必须额外配一名值班员。', '我支持午间增开借阅台。', false],
  [question, '我支持提前一小时开门。', '我只是转述：我支持午间增开借阅台。', false],
])('据完整上下文核实保留现行安排时的另一种服务：%s / %s / %s', async (topic, left, right, expected) => {
  const { f, roomId } = start(topic);
  await turn(f, roomId, 'one', 'manager', left);
  const room = await turn(f, roomId, 'two', 'engineer', right);
  expect(room.insights).toHaveLength(expected ? 1 : 0);
  if (!expected) return;
  const [finding] = room.insights;
  expect(finding.kind).toBe('disagreement');
  expect(finding.citations.map(c => room.speeches.find(s => s.speechId === c.speechId).text)).toEqual([left, right]);
  expect(closingEvidence(room).summaryLines[0]).toContain(finding.text);
});
