import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { expect, it, vi } from 'vitest';
import { openDatabase } from '../../db/connection.mjs';
import { createEngine } from '../engine.mjs';
import { emit, readSnapshot, transaction } from '../store.mjs';
import { useEngineFixture } from './support.mjs';

const fixture = useEngineFixture();
const followUp = { id: 'Q2', speakerId: 'host', text: '如果当晚无人接班，谁负责锁门？' };

it.each([
  ['429 耗尽', 2],
  ['超时后迟到', 1],
  ['无效提案', 1],
])('A 的讨论步%s，B 仍然结束，已播开场只保留一条', async (fault, aDiscussionCalls) => {
  const { db, model, guests } = fixture();
  const timed = fault !== '无效提案';
  if (timed) vi.useFakeTimers();
  const engine = createEngine({ db, model, requestTimeoutMs: 1000, maxAttempts: 2, roomAttemptLimit: 5 });
  const roomInput = { topic: '学校活动室是否开放周末夜场', stepLimit: 1 };
  const a = engine.create(roomInput).roomId;
  const b = engine.create(roomInput).roomId;
  const upstream = Promise.withResolvers();
  const discuss = model.discuss;
  model.proposals.hostFollowUp = followUp;
  model.proposals.summary = guests.find(guest => guest.role === 'host').name + '问：“' + followUp.text + '”';
  model.discuss = async input => {
    const proposals = await discuss(input);
    if (input.roomId === b) return proposals;
    if (fault === '超时后迟到') return upstream.promise;
    if (fault === '无效提案') return { candidates: '错误的外部类型' };
    throw Object.assign(new Error('quota'), { status: 429, headers: new Headers({ 'Retry-After': '1' }) });
  };
  try {
    engine.requestRoster(a);
    engine.requestRoster(b);
    await engine.drain();
    engine.start(a);
    engine.start(b);
    if (timed) await vi.advanceTimersByTimeAsync(2500);
    await engine.drain();

    const stalled = engine.snapshot(a);
    const completed = engine.snapshot(b);
    expect(stalled).toMatchObject({ state: 'failed', failure: { stage: 'live' } });
    expect(stalled.speeches.map(s => s.guestId)).toEqual(['host']);
    expect(completed).toMatchObject({ state: 'ended', summary: model.proposals.summary });
    expect(completed.speeches).toHaveLength(2);
    const events = db.prepare("SELECT type FROM events WHERE room_id = ? AND type IN ('room.started','speech.published','room.ended','room.failed') ORDER BY seq");
    expect(events.all(a).map(e => e.type)).toEqual(['room.started', 'speech.published', 'room.failed']);
    expect(events.all(b).map(e => e.type)).toEqual(['room.started', 'speech.published', 'speech.published', 'room.ended']);
    const attempts = db.prepare('SELECT COUNT(*) AS n FROM model_attempts WHERE room_id = ?');
    expect(attempts.get(a).n).toBe(2 + aDiscussionCalls);
    expect(attempts.get(b).n).toBe(4);

    upstream.resolve({ candidates: [], insights: [], hostFollowUp: followUp });
    await Promise.resolve();
    expect(engine.snapshot(a)).toEqual(stalled);
  } finally {
    upstream.resolve({ candidates: [], insights: [], hostFollowUp: followUp });
    await engine.shutdown();
    if (timed) vi.useRealTimers();
  }
});

it.each([
  ['主持人开场后一次回应', 'host', 1],
  ['旧演练直接播出两次专家回应', 'engineer', 2],
])('旧库%s、无轮次断点时只补总结，已结束房间不变', async (_, firstSpeaker, stepLimit) => {
  const { db, filename, model, room, addSpeech } = fixture();
  const a = room({ roomId: 'old-live' });
  db.prepare('UPDATE rooms SET step_limit = ? WHERE id = ?').run(stepLimit, a);
  addSpeech(a, { id: 'old-Q', speakerId: firstSpeaker, text: '晚间需要谁留守？' });
  addSpeech(a, { id: 'old-A', speakerId: 'manager', text: '值班人留守。' });
  const b = room({ roomId: 'old-ended' });
  transaction(db, () => {
    db.prepare("UPDATE rooms SET status = 'ended', summary = ? WHERE id = ?").run('保留原排班。', b);
    emit(db, b, 'room.ended', { summary: '保留原排班。' });
  });
  const before = readSnapshot(db, a);
  const unchanged = readSnapshot(db, b);
  const reopened = openDatabase(filename);
  try {
    const engine = createEngine({ db: reopened, model });
    engine.recover();
    await engine.drain();
    expect(engine.snapshot(a)).toMatchObject({ speeches: before.speeches, state: 'ended', startSeq: before.startSeq });
    expect(engine.snapshot(b)).toEqual(unchanged);
    expect(model.calls.opening).toHaveLength(0);
    expect(model.calls.discussion).toHaveLength(0);
    expect(model.calls.summary).toHaveLength(1);
  } finally {
    reopened.close();
  }
});

it('模型请求在途时杀掉子进程，重新开库后续播同一房间并保留旧开场', async () => {
  const { db, filename, model } = fixture();
  const setup = createEngine({ db, model });
  const { roomId } = setup.create({ topic: '社团要不要合办晚间活动', stepLimit: 1 });
  setup.requestRoster(roomId);
  await setup.drain();
  // The child runs the same SQLite engine. It signals only after the mock provider receives a discussion request.
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { openDatabase } from '../db/connection.mjs';
    import { createEngine } from './engine.mjs';
    const [file, roomId] = process.argv.slice(1);
    const engine = createEngine({ db: openDatabase(file), model: {
      async open() { return { id: 'crash-opening', speakerId: 'host', text: '晚上谁管钥匙？' }; },
      async discuss() { process.send(roomId); return new Promise(() => {}); }
    } });
    engine.start(roomId);
    await engine.drain();
  `, filename, roomId], { cwd: new URL('../', import.meta.url), stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const exit = once(child, 'exit');
  try {
    const listening = once(child, 'message');
    const [reported] = await Promise.race([listening, exit.then(() => { throw new Error('child exited before discussion'); })]);
    expect(reported).toBe(roomId);
  } finally {
    child.kill('SIGKILL');
    await exit;
  }
  const interrupted = setup.snapshot(roomId);
  expect(interrupted.speeches).toHaveLength(1);
  const reopened = openDatabase(filename);
  try {
    model.proposals.hostFollowUp = followUp;
    const engine = createEngine({ db: reopened, model });
    engine.recover();
    await engine.drain();
    const final = engine.snapshot(roomId);
    expect(final).toMatchObject({ state: 'ended', startSeq: interrupted.startSeq });
    expect(final.speeches).toHaveLength(2);
    expect(final.speeches[0]).toEqual(interrupted.speeches[0]);
    expect(model.calls.opening).toHaveLength(0);
    expect(model.calls.discussion).toHaveLength(1);
    expect(model.calls.summary).toHaveLength(1);
    expect(reopened.prepare('SELECT outcome FROM model_attempts WHERE room_id = ? AND phase = ? ORDER BY attempt_no')
      .all(roomId, 'discussion').map(attempt => attempt.outcome)).toEqual(['interrupted', 'success']);
  } finally {
    reopened.close();
  }
});
