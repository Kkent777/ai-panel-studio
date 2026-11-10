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
  ['我支持上门取件。', '如果仓库有人，我支持快递寄送。', 0],
  ['我支持上门取件。', '我支持快递寄送，但只在周三。', 0],
  ['我支持上门取件。', '有人主张快递寄送，我还没有决定。', 0],
  ['我支持上门取件。', '快递寄送值得考虑吗？', 0],
  ['我支持上门取件。', '我支持上门取件。我也支持快递寄送。', 0],
  ['我支持上门取件。', '我支持快递寄送补贴。', 0],
  ['我支持上门取件。', '我支持提前开门。', 0],
])('异题中按公开选择核实两人原话：%s / %s', async (left, right, count) => {
  const {f, roomId} = start('维修单应该上门取件，还是快递寄送？');
  await turn(f, roomId, 'a', 'manager', left);
  const live = await turn(f, roomId, 'b', 'engineer', right);
  expect(live.insights).toHaveLength(count);
});
