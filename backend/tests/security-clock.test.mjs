import { once } from 'node:events';
import { get as httpGet } from 'node:http';
import { mkdirSync, writeFileSync } from 'node:fs';
import { afterAll, expect, it, vi } from 'vitest';
import { createEngine } from '../engine.mjs';
import { createRoomServer } from '../http.mjs';
import { useEngineFixture } from './support.mjs';

const fixture = useEngineFixture();
const measurements = [];
afterAll(() => {
  if (process.env.WRITE_STAGE06_EVIDENCE !== '1' || measurements.length !== 2) return;
  const directory = new URL('../../docs/stage-06/', import.meta.url);
  mkdirSync(directory, { recursive: true });
  writeFileSync(new URL('security-clock.json', directory), JSON.stringify(measurements, null, 2) + '\n');
});

// Use real TCP while controlling only the timers that can cause model timeouts/backoff.
function readPublic(server, roomId) {
  const url = 'http://127.0.0.1:' + server.address().port + '/rooms/' + roomId + '/snapshot';
  return new Promise((resolve, reject) => {
    httpGet(url, res => {
      let body = '';
      res.setEncoding('utf8').on('data', chunk => { body += chunk; });
      res.on('end', () => {
        try { expect(res.statusCode).toBe(200); resolve(JSON.parse(body)); } catch (error) { reject(error); }
      });
    }).on('error', reject);
  });
}

it.each(['连续429', '超时迟到'])('通过真实快照在故障边界观察 A 和 B：%s', async fault => {
  const { db, model, guests } = fixture();
  vi.useFakeTimers({ now: 0, toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const engine = createEngine({ db, model, requestTimeoutMs: 1000 });
  const server = createRoomServer({ db, engine });
  const late = Promise.withResolvers();
  const times = [];
  const proposal = { candidates: [], insights: [], hostFollowUp: { id: 'question', speakerId: 'host', text: '下个班次由谁交接？' } };
  model.proposals.summary = guests.find(guest => guest.role === 'host').name + '问：“' + proposal.hostFollowUp.text + '”';
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const a = engine.create({ topic: '夜间要不要保留一班接送车', stepLimit: 1 }).roomId;
    const b = engine.create({ topic: '夜间要不要保留一班接送车', stepLimit: 1 }).roomId;
    const result = db.prepare('SELECT phase,retry,outcome FROM model_attempts WHERE room_id=? ORDER BY attempt_no');
    const readings = [];
    async function recordPublicStates() {
      const [first, second] = await Promise.all([readPublic(server, a), readPublic(server, b)]);
      const visible = (room, id) => ({ state: room.state, speeches: room.speeches.length, attempts: result.all(id).length });
      readings.push({ milliseconds: Date.now(), A: visible(first, a), B: visible(second, b) });
      return first;
    }
    model.discuss = async ({ roomId }) => {
      if (roomId === b) return proposal;
      times.push(Date.now());
      if (fault === '超时迟到') return late.promise;
      throw Object.assign(new Error('simulated limit'), {
        status: 429, headers: new Headers(times.length === 1 ? { 'Retry-After': '2' } : {}),
      });
    };
    engine.requestRoster(a);
    engine.requestRoster(b);
    await engine.drain();
    engine.start(a);
    await vi.advanceTimersByTimeAsync(0);
    expect(times).toEqual([0]);
    expect((await readPublic(server, a)).state).toBe('live');
    engine.start(b);
    await vi.advanceTimersByTimeAsync(0);

    if (fault === '连续429') {
      // The first header requests 2s. The second 429 omits it; retry index 1 also waits 2s.
      expect((await readPublic(server, b)).state).toBe('ended');
      await vi.advanceTimersByTimeAsync(1999);
      expect(times).toEqual([0]);
      expect((await recordPublicStates()).state).toBe('live');
      await vi.advanceTimersByTimeAsync(1);
      expect(times).toEqual([0, 2000]);
      await vi.advanceTimersByTimeAsync(1999);
      expect(times).toEqual([0, 2000]);
      expect((await recordPublicStates()).state).toBe('live');
      await vi.advanceTimersByTimeAsync(1);
      expect(times).toEqual([0, 2000, 4000]);
      expect(result.all(a).filter(r => r.phase === 'discussion').map(r => [r.retry, r.outcome]))
        .toEqual([[0, 'waiting'], [1, 'waiting'], [2, 'failed']]);
    } else {
      await vi.advanceTimersByTimeAsync(999);
      const waiting = await readPublic(server, b);
      expect(waiting).toMatchObject({ state: 'live', speeches: [] });
      expect((await recordPublicStates()).state).toBe('live');
      await vi.advanceTimersByTimeAsync(1);
      expect(times).toEqual([0]);
      expect(result.all(a).filter(r => r.phase === 'discussion').map(r => r.outcome)).toEqual(['failed']);
    }
    await engine.drain();
    const aFinal = await recordPublicStates();
    const bFinal = await readPublic(server, b);
    expect(aFinal).toMatchObject({ state: 'failed', summary: null, failure: { stage: 'live' } });
    expect(aFinal.speeches).toHaveLength(1);
    expect(bFinal).toMatchObject({ state: 'ended', summary: model.proposals.summary });
    expect(bFinal.speeches).toHaveLength(2);
    expect(result.all(a)).toHaveLength(times.length + 2);
    expect(result.all(b).map(r => [r.phase, r.outcome])).toEqual(['roster', 'opening', 'discussion', 'summary'].map(k => [k, 'success']));
    const attempts = result.all(a);
    late.resolve(proposal);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await readPublic(server, a)).toEqual(aFinal);
    expect(await readPublic(server, b)).toEqual(bFinal);
    expect(result.all(a)).toEqual(attempts);
    measurements.push({ fault, discussionAttemptMilliseconds: times, readings, publicStateStableAfterExtra5000ms: true });
  } finally {
    late.resolve(proposal);
    await engine.shutdown();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    vi.useRealTimers();
  }
});
