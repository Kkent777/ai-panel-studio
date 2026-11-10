import { expect, it } from 'vitest';
import { openDatabase } from '../../db/connection.mjs';
import { createEngine } from '../engine.mjs';
import { readSnapshot } from '../store.mjs';
import { useEngineFixture } from './support.mjs';

const fixture = useEngineFixture();
const counts = model => Object.fromEntries(Object.entries(model.calls).map(([type, calls]) => [type, calls.length]));

it('直播房间不能再次生成阵容，返回 409 且所有可观察状态不变', async () => {
  const { db, model, room } = fixture();
  const roomId = room({ status: 'live' });
  const engine = createEngine({ db, model });
  const observe = () => ({ snapshot: readSnapshot(db, roomId), calls: counts(model) });
  const before = observe();
  const response = await Promise.resolve().then(() => engine.requestRoster(roomId))
    .catch(error => ({ status: error.code, body: {} }));
  await engine.drain();
  expect.soft(response).toMatchObject({ status: 409, body: { roomId, state: 'live', code: 'INVALID_STATE' } });
  expect(observe()).toEqual(before);
});

it('一轮有效短场由主持人总结一次，刷新和第二位观众都读取同一收尾', async () => {
  const { db, filename, model, guests } = fixture();
  const engine = createEngine({ db, model });
  const writingDuringCall = [];
  for (const method of ['generateRoster', 'open', 'discuss', 'summarize']) {
    const generate = model[method];
    model[method] = (...args) => {
      writingDuringCall.push(db.isTransaction);
      return generate(...args);
    };
  }
  const { roomId } = engine.create({ topic: '夜间花店是否共用一辆配送车', stepLimit: 1, expertCount: 2 });
  model.proposals.roster = guests.slice(0, 3);
  model.proposals.candidates = [{
    id: 'flower-driver', speakerId: 'engineer', intent: 'jump_in', replyTo: null, text: '先约定同一时间出单时谁先出车。',
  }];
  model.proposals.summary = guests.find(guest => guest.id === 'engineer').name + '说：“先约定同一时间出单时谁先出车。”';
  await engine.requestRoster(roomId);
  await engine.drain();
  const receipt = engine.start(roomId);
  expect(receipt.status).toBe(200);
  await engine.drain();

  expect(counts(model)).toEqual({ roster: 1, opening: 1, discussion: 1, summary: 1 });
  expect(writingDuringCall).toEqual([false, false, false, false]);
  const [summaryInput] = model.calls.summary;
  expect(summaryInput.roomId).toBe(roomId);
  expect(summaryInput.summaryLines).toContain(model.proposals.summary);
  expect(summaryInput.transcript.map(speech => speech.guestId)).toEqual(['host', 'engineer']);
  const ended = db.prepare("SELECT payload_json FROM events WHERE room_id = ? AND type = 'room.ended'").all(roomId);
  expect(ended.map(row => JSON.parse(row.payload_json))).toEqual([{ roomId, summary: model.proposals.summary }]);
  const final = readSnapshot(db, roomId);
  expect(final).toMatchObject({ state: 'ended', summary: model.proposals.summary });
  const beforeReading = counts(model);
  const viewer = openDatabase(filename, { readOnly: true });
  try {
    expect(readSnapshot(viewer, roomId)).toEqual(final);
    expect(engine.snapshot(roomId)).toEqual(final);
    expect(counts(model)).toEqual(beforeReading);
  } finally {
    viewer.close();
  }
});

it('异步生成先交付 202，在途再次提交 409，名单只公开一次', async () => {
  const { db, model, guests } = fixture();
  const engine = createEngine({ db, model });
  const { roomId } = engine.create({ topic: '值班手册是否改为双人交接' });
  const pending = Promise.withResolvers();
  model.proposals.roster = () => pending.promise;
  const first = engine.requestRoster(roomId);
  try {
    expect(first).toEqual({ status: 202, body: { roomId, state: 'generating' } });
    const waiting = engine.snapshot(roomId);
    expect(waiting.guests).toEqual([]);
    expect(engine.requestRoster(roomId)).toMatchObject({ status: 409, body: { state: 'generating' } });
    expect(engine.snapshot(roomId).cursor).toBe(waiting.cursor);
  } finally {
    pending.resolve(guests);
    await engine.drain();
  }
  expect(model.calls.roster).toHaveLength(1);
  expect(engine.snapshot(roomId)).toMatchObject({ state: 'awaiting_confirmation' });
});

it('一场总结故障时另一场结束，重启只续作失败的收尾', async () => {
  const { db, model, guests } = fixture();
  const engine = createEngine({ db, model });
  const input = { topic: '两校是否共用周六实验室', stepLimit: 1, expertCount: 2 };
  const a = engine.create(input).roomId;
  const b = engine.create(input).roomId;
  model.proposals.roster = guests.slice(0, 3);
  model.proposals.hostFollowUp = { id: 'follow-up', speakerId: 'host', text: '撞上同一时段时谁优先？' };
  model.proposals.summary = ({ roomId }) => {
    if (roomId === a) throw Object.assign(new Error('invalid response'), { status: 400 });
    return '双方同意先收集预约时段，冲突的场次由值班人协调。';
  };
  engine.requestRoster(a);
  engine.requestRoster(b);
  await engine.drain();
  engine.start(a);
  engine.start(b);
  await engine.drain();
  const interrupted = engine.snapshot(a);
  const completed = engine.snapshot(b);
  expect(interrupted).toMatchObject({ state: 'failed', failure: { stage: 'live' } });
  expect(completed.state).toBe('ended');
  expect(interrupted.speeches).toHaveLength(2);

  model.proposals.summary = '实验室先开放互约，两校会把冲突的预约单独记录。';
  const recovered = createEngine({ db, model });
  recovered.recover();
  await recovered.drain();
  const final = recovered.snapshot(a);
  expect(final.state).toBe('ended');
  expect(final.startSeq).toBe(interrupted.startSeq);
  expect(final.speeches).toEqual(interrupted.speeches);
  expect(recovered.snapshot(b)).toEqual(completed);
  expect(counts(model)).toEqual({ roster: 2, opening: 2, discussion: 2, summary: 3 });
  const terminalEvents = db.prepare("SELECT type FROM events WHERE room_id = ? AND type IN ('room.failed','room.ended') ORDER BY seq");
  expect(terminalEvents.all(a).map(event => event.type)).toEqual(['room.failed', 'room.ended']);
  expect(terminalEvents.all(b).map(event => event.type)).toEqual(['room.ended']);
});

it('重启时把中断的阵容标为可重试，重试时清除失败并重新认领一次', async () => {
  const { db, model, room } = fixture();
  const roomId = room({ status: 'generating' });
  const engine = createEngine({ db, model });
  engine.recover();
  expect(engine.snapshot(roomId)).toMatchObject({ state: 'failed', failure: { stage: 'generation' } });
  expect(engine.requestRoster(roomId).status).toBe(202);
  expect(engine.snapshot(roomId).failure).toBeNull();
  await engine.drain();
  expect(engine.snapshot(roomId).state).toBe('awaiting_confirmation');
  expect(counts(model)).toEqual({ roster: 1, opening: 0, discussion: 0, summary: 0 });
});

it('停止在途讨论后重启，保留已播开场，再次请求讨论且只发布一次', async () => {
  const { db, model } = fixture();
  const engine = createEngine({ db, model });
  const { roomId } = engine.create({ topic: '社区教室能否开放晚间预约', stepLimit: 1 });
  const entered = Promise.withResolvers();
  const upstream = Promise.withResolvers();
  const discuss = model.discuss;
  model.proposals.hostFollowUp = { id: 'late-followup', speakerId: 'host', text: '管理员几点锁门？' };
  model.discuss = async input => {
    const proposal = await discuss(input);
    entered.resolve();
    await upstream.promise;
    return proposal;
  };
  engine.requestRoster(roomId);
  await engine.drain();
  engine.start(roomId);
  await entered.promise;
  const aired = engine.snapshot(roomId).speeches;
  expect(aired.map(speech => speech.guestId)).toEqual(['host']);
  await engine.shutdown();
  upstream.resolve();
  model.discuss = discuss;
  const resumed = createEngine({ db, model });
  resumed.recover();
  await resumed.drain();
  const final = resumed.snapshot(roomId);
  expect(final.state).toBe('ended');
  expect(final.speeches).toHaveLength(2);
  expect(final.speeches[0]).toEqual(aired[0]);
  expect(counts(model)).toEqual({ roster: 1, opening: 1, discussion: 2, summary: 1 });
});

it('耗尽每场尝试上限后中断，重启不会重复广播失败或继续消费额度', async () => {
  const { db, model } = fixture();
  const options = { db, model, roomAttemptLimit: 2 };
  const engine = createEngine(options);
  const { roomId } = engine.create({ topic: '机房晚班是否保留现场值守', stepLimit: 1 });
  engine.requestRoster(roomId);
  await engine.drain();
  engine.start(roomId);
  await engine.drain();
  const interrupted = engine.snapshot(roomId);
  expect(interrupted).toMatchObject({ state: 'failed', failure: { stage: 'live', message: '本场模型请求次数已达上限。' } });
  expect(counts(model)).toEqual({ roster: 1, opening: 1, discussion: 0, summary: 0 });
  const recovered = createEngine(options);
  recovered.recover();
  await recovered.drain();
  expect(recovered.snapshot(roomId)).toEqual(interrupted);
  expect(counts(model)).toEqual({ roster: 1, opening: 1, discussion: 0, summary: 0 });
});
