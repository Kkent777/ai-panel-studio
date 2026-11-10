import { afterEach, expect, it, vi } from 'vitest';
import { openDatabase } from '../../db/connection.mjs';
import { callModel } from '../gateway.mjs';
import { useEngineFixture } from './support.mjs';

const get = useEngineFixture();
afterEach(() => vi.useRealTimers());
const limited = () => Object.assign(new Error('secret upstream detail'), { status: 429 });

it('A 的 429 退避释放项目名额给 B；缺少 Retry-After 时按有上限的指数退避', async () => {
  vi.useFakeTimers();
  const { db, model, room } = get();
  room({ roomId: 'A' });
  room({ roomId: 'B' });
  const logs = [];
  const options = { db, model, log: row => logs.push(row), maxAttempts: 4, backoffMs: 100, maxBackoffMs: 150 };
  const times = [];
  model.summarize = async ({ roomId }) => {
    expect(db.isTransaction).toBe(false);
    if (roomId === 'B') return 'B 已总结。';
    times.push(Date.now());
    if (times.length < 4) throw limited();
    return 'A 已总结。';
  };
  const pending = Promise.allSettled([callModel(options, 'summary', { roomId: 'A', topic: '私密议题' })]);
  await vi.advanceTimersByTimeAsync(0);
  await expect(callModel(options, 'summary', { roomId: 'B' })).resolves.toBe('B 已总结。');
  await vi.advanceTimersByTimeAsync(400);
  expect((await pending)[0]).toEqual({ status: 'fulfilled', value: 'A 已总结。' });
  expect(times.map(t => t - times[0])).toEqual([0, 100, 250, 400]);
  expect(logs.filter(row => row.roomId === 'A').map(row => row.outcome)).toEqual(['waiting', 'waiting', 'waiting', 'success']);
  expect(JSON.stringify(logs)).not.toMatch(/secret upstream|私密议题/);
});

it('项目同一时刻仅一场发起请求；模型调用期间没有写事务', async () => {
  const { db, model, room } = get();
  room({ roomId: 'A' });
  room({ roomId: 'B' });
  const hold = Promise.withResolvers();
  const calls = [];
  model.summarize = async ({ roomId }) => {
    calls.push(roomId);
    expect(db.isTransaction).toBe(false);
    if (roomId === 'A') await hold.promise;
    return '本场已总结。';
  };
  const pending = Promise.all(['A', 'B'].map(roomId => callModel({ db, model }, 'summary', { roomId })));
  try {
    await new Promise(resolve => setImmediate(resolve));
    expect(calls).toEqual(['A']);
  } finally {
    hold.resolve();
    await pending;
  }
  expect(calls).toEqual(['A', 'B']);
});

it('A 进程重开后仍受硬预算限制，B 可使用自己的预算', async () => {
  const { db, model, room, filename } = get();
  room({ roomId: 'A' });
  room({ roomId: 'B' });
  await callModel({ db, model, roomAttemptLimit: 1 }, 'opening', { roomId: 'A' });
  const reader = openDatabase(filename);
  try {
    const options = { db: reader, model, roomAttemptLimit: 1 };
    await expect(callModel(options, 'summary', { roomId: 'A' })).rejects.toMatchObject({ code: 'MODEL_BUDGET' });
    await expect(callModel(options, 'summary', { roomId: 'B' })).resolves.toBe(model.proposals.summary);
    expect(model.calls.summary.map(call => call.roomId)).toEqual(['B']);
  } finally {
    reader.close();
  }
});

it('中断正在等待 Retry-After 的 A 后不再请求，B 正常返回', async () => {
  vi.useFakeTimers();
  const { db, model, room } = get();
  room({ roomId: 'A' });
  room({ roomId: 'B' });
  const stop = new AbortController();
  const calls = [];
  model.summarize = async ({ roomId }) => {
    calls.push(roomId);
    if (roomId === 'A') throw Object.assign(limited(), { headers: new Headers({ 'Retry-After': '10' }) });
    return 'B 已总结。';
  };
  const pending = Promise.allSettled([callModel({ db, model, signal: stop.signal }, 'summary', { roomId: 'A' })]);
  await vi.advanceTimersByTimeAsync(10);
  stop.abort();
  expect((await pending)[0]).toMatchObject({ status: 'rejected', reason: { code: 'MODEL_INTERRUPTED' } });
  await vi.advanceTimersByTimeAsync(10_000);
  await callModel({ db, model }, 'summary', { roomId: 'B' });
  expect(calls).toEqual(['A', 'B']);
});

it.each([
  ['超过两句的候选', { candidates: [{ id:'p', speakerId:'expert', intent:'rebut', replyTo:'s', text:'先停。再想。再做。' }], insights: [], hostFollowUp: null }],
  ['试图夹带私有推理', { candidates: [], insights: [], hostFollowUp: null, hiddenReasoning:'secret' }],
])('%s 在服务端拒绝且不重试，同项目 B 可继续', async (_, proposal) => {
  const { db, model, room } = get();
  room({ roomId: 'A' });
  room({ roomId: 'B' });
  let attempts = 0;
  model.discuss = async () => { attempts++; return proposal; };
  await expect(callModel({ db, model }, 'discussion', { roomId: 'A' })).rejects.toMatchObject({ code: 'MODEL_OUTPUT' });
  await expect(callModel({ db, model }, 'summary', { roomId: 'B' })).resolves.toBe(model.proposals.summary);
  expect(attempts).toBe(1);
});

it('阵容遇到一次临时 503，按已有房间预算退避后公开完整名单', async () => {
  vi.useFakeTimers();
  const { db, model, guests, room } = get();
  const roomId = room({ status: 'draft' });
  const { createEngine } = await import('../engine.mjs');
  model.proposals.roster = () => {
    if (model.calls.roster.length === 1) throw Object.assign(new Error('UNAVAILABLE'), { status: 503 });
    return guests;
  };
  const engine = createEngine({ db, model });
  expect(engine.requestRoster(roomId).status).toBe(202);
  await vi.advanceTimersByTimeAsync(999);
  expect(model.calls.roster).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1);
  await engine.drain();
  expect(engine.snapshot(roomId)).toMatchObject({ state: 'awaiting_confirmation', guests: expect.any(Array) });
  expect(db.prepare('SELECT retry, outcome FROM model_attempts WHERE room_id=? ORDER BY attempt_no').all(roomId))
    .toEqual([{ retry: 0, outcome: 'waiting' }, { retry: 1, outcome: 'success' }]);
});

it('本地后端可给慢速模型设置更长时限，31 秒成功的调用只消耗一次预算', async () => {
  vi.useFakeTimers();
  vi.stubEnv('GEMINI_REQUEST_TIMEOUT_MS', '90000');
  const { db, model, room } = get();
  const roomId = room();
  try {
    model.summarize = () => new Promise(resolve => setTimeout(() => resolve('夜间排练室先试用四周。'), 31_000));
    const finished = Promise.allSettled([callModel({ db, model }, 'summary', { roomId })]);
    await vi.advanceTimersByTimeAsync(31_000);
    expect((await finished)[0]).toEqual({ status: 'fulfilled', value: '夜间排练室先试用四周。' });
    expect(db.prepare('SELECT retry,outcome FROM model_attempts WHERE room_id=?').all(roomId))
      .toEqual([{ retry: 0, outcome: 'success' }]);
  } finally { vi.unstubAllEnvs(); }
});

it('启用免费项目间隔后，双房 FIFO 和重试按请求开始时间间隔派发；排队中取消不消耗尝试', async () => {
  vi.useFakeTimers();
  vi.stubEnv('GEMINI_MIN_INTERVAL_MS', '13000');
  const { db, model, room } = get();
  room({ roomId: 'A' });
  room({ roomId: 'B' });
  const clockStart = Date.now();
  const starts = [];
  model.summarize = async ({ roomId }) => {
    starts.push([roomId, Date.now() - clockStart]);
    if (starts.length === 1) throw limited();
    return '已给出本场小结。';
  };
  const attempts = () => db.prepare('SELECT room_id, retry FROM model_attempts ORDER BY rowid').all();
  try {
    // A fresh module represents one server process with an independent project clock.
    vi.resetModules();
    const { callModel: dispatch } = await import('../gateway.mjs');
    const options = { db, model, requestTimeoutMs: 20, log() {} };
    const a = dispatch(options, 'summary', { roomId: 'A' });
    await vi.advanceTimersByTimeAsync(0);
    const aborted = new AbortController();
    const cancelled = Promise.allSettled([dispatch({ ...options, signal: aborted.signal }, 'summary', { roomId: 'B' })]);
    const b = dispatch(options, 'summary', { roomId: 'B' });
    await vi.advanceTimersByTimeAsync(400);
    aborted.abort();
    expect.soft((await cancelled)[0]).toMatchObject({ status: 'rejected', reason: { code: 'MODEL_INTERRUPTED' } });
    await vi.advanceTimersByTimeAsync(12_599);
    expect.soft(starts).toEqual([['A', 0]]);
    expect.soft(attempts()).toEqual([{ room_id: 'A', retry: 0 }]);
    await vi.advanceTimersByTimeAsync(1);
    expect.soft(starts).toEqual([['A', 0], ['B', 13_000]]);
    await vi.advanceTimersByTimeAsync(12_999);
    expect.soft(attempts()).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    await expect(Promise.all([a, b])).resolves.toEqual(['已给出本场小结。', '已给出本场小结。']);
    expect(starts).toEqual([['A', 0], ['B', 13_000], ['A', 26_000]]);
    expect(attempts()).toEqual([{ room_id: 'A', retry: 0 }, { room_id: 'B', retry: 0 }, { room_id: 'A', retry: 1 }]);
  } finally { vi.unstubAllEnvs(); }
});

it.each(['-1', '13000.5', '120001', 'invalid'])('派发间隔 %s 无效时拒绝发起模型请求', async value => {
  vi.stubEnv('GEMINI_MIN_INTERVAL_MS', value);
  const { db, model, room } = get();
  const roomId = room();
  try {
    await expect(callModel({ db, model }, 'summary', { roomId })).rejects.toThrow('GEMINI_MIN_INTERVAL_MS');
    expect(db.prepare('SELECT COUNT(*) AS n FROM model_attempts').get().n).toBe(0);
  } finally { vi.unstubAllEnvs(); }
});
