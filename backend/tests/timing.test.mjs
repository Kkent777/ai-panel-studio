import { afterEach, expect, it, vi } from 'vitest';
import { generateRoster } from '../rooms.mjs';
import { useEngineFixture } from './support.mjs';

const get = useEngineFixture();
afterEach(() => vi.useRealTimers());

function rosterResult(db, roomId) {
  return db.prepare(`SELECT status AS state, failure_phase AS failurePhase,
    (SELECT COUNT(*) FROM events WHERE room_id = rooms.id AND type = 'roster.ready') AS ready,
    (SELECT COUNT(*) FROM events WHERE room_id = rooms.id AND type = 'room.failed') AS failed
    FROM rooms WHERE id = ?`).get(roomId);
}

it('阵容生成收到 429，在 Retry-After 的两秒结束后重试一次并公开名单', async () => {
  vi.useFakeTimers();
  const { db, model, guests, room } = get();
  const roomId = room({ status: 'draft' });
  model.proposals.roster = () => {
    if (model.calls.roster.length === 1) {
      throw Object.assign(new Error('Too Many Requests'), {
        status: 429, headers: new Headers({ 'Retry-After': '2' }),
      });
    }
    return guests;
  };
  // Observe rejection immediately so a missing retry is reported by the business assertion.
  const finished = Promise.allSettled([generateRoster({ db, model, maxAttempts: 2 }, roomId)]);
  await vi.advanceTimersByTimeAsync(1999);
  expect(model.calls.roster).toHaveLength(1);
  expect(rosterResult(db, roomId)).toMatchObject({ state: 'generating', ready: 0 });
  await vi.advanceTimersByTimeAsync(1);
  const [job] = await finished;
  expect({ job: job.status, calls: model.calls.roster.length, ...rosterResult(db, roomId) }).toEqual({
    job: 'fulfilled', calls: 2, state: 'awaiting_confirmation', failurePhase: null, ready: 1, failed: 0,
  });
});

it('单次阵容请求超时后落一条失败事件，迟到的名单不得公开', async () => {
  vi.useFakeTimers();
  const { db, model, guests, room } = get();
  const roomId = room({ status: 'draft' });
  const upstream = Promise.withResolvers();
  model.proposals.roster = () => upstream.promise;
  const finished = Promise.allSettled([
    generateRoster({ db, model, requestTimeoutMs: 1000, maxAttempts: 1 }, roomId),
  ]);
  let atDeadline;
  try {
    await vi.advanceTimersByTimeAsync(999);
    expect(model.calls.roster).toHaveLength(1);
    expect(rosterResult(db, roomId)).toMatchObject({ state: 'generating', failed: 0 });
    await vi.advanceTimersByTimeAsync(1);
    atDeadline = rosterResult(db, roomId);
  } finally {
    upstream.resolve(guests);
    await finished;
  }
  const timedOut = { state: 'failed', failurePhase: 'generation', ready: 0, failed: 1 };
  expect({ atDeadline, afterLateResult: rosterResult(db, roomId) }).toEqual({
    atDeadline: timedOut, afterLateResult: timedOut,
  });
});
