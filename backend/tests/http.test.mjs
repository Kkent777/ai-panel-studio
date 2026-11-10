import { request as rawRequest } from 'node:http';
import { once } from 'node:events';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createEngine } from '../engine.mjs';
import { createRoomServer } from '../http.mjs';
import { transaction, emit } from '../store.mjs';
import { useEngineFixture } from './support.mjs';

const get = useEngineFixture();
const origin = 'http://127.0.0.1:5173';
const json = { 'content-type': 'application/json', origin };
let engine, server, base;

beforeEach(async () => {
  const { db, model } = get();
  engine = createEngine({ db, model });
  server = createRoomServer({ db, engine, origins: [origin] });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = 'http://127.0.0.1:' + server.address().port;
});
afterEach(async () => {
  if (server) {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
  await engine?.shutdown?.();
});

function post(path, headers = {}, body) {
  return fetch(base + path, { method: 'POST', headers: { ...json, ...headers }, body: JSON.stringify(body) });
}
async function create(topic) {
  const res = await post('/rooms', {}, { topic });
  expect(res.status).toBe(201);
  return res.json();
}

describe('本机 HTTP 与浏览器来源', () => {
  it('跨站 Origin、null Origin 与伪造 Host 均在写入前返回 403', async () => {
    for (const bad of ['https://attacker.invalid', 'null']) {
      const res = await post('/rooms', { origin: bad }, { topic: '跨站' });
      expect(res.status).toBe(403);
      expect(res.headers.has('access-control-allow-origin')).toBe(false);
    }
    const status = await new Promise((resolve, reject) => {
      const req = rawRequest(base + '/rooms', { method: 'POST', headers: { host: 'evil.invalid', ...json } }, res => {
        res.resume(); resolve(res.statusCode);
      });
      req.on('error', reject);
      req.end(JSON.stringify({ topic: '伪造 Host' }));
    });
    expect(status).toBe(403);
    expect(get().db.prepare('SELECT COUNT(*) AS n FROM rooms').get().n).toBe(0);
  });

  it('预检只放行受信前端，输入校验拒绝多余字段与超限参数', async () => {
    const cors = await fetch(base + '/rooms', { method: 'OPTIONS', headers: { origin,
      'access-control-request-method': 'POST', 'access-control-request-headers': 'authorization,content-type',
    } });
    expect(cors.status).toBe(204);
    expect(cors.headers.get('access-control-allow-origin')).toBe(origin);
    for (const data of [{ topic: ' ' }, { topic: '海'.repeat(301) }, { topic: '海', expertCount: 7 },
      { topic: '海', stepLimit: 0 }, { topic: '海', status: 'live' }]) {
      expect((await post('/rooms', {}, data)).status).toBe(422);
    }
    const a = await create('  🌊  ');
    const list = await (await fetch(base + '/rooms')).json();
    expect(list.rooms).toEqual([{ roomId: a.roomId, state: 'draft', topic: '🌊' }]);
  });

  it('有效的外房凭证为 403，无凭证和未知凭证为 401，模型调用保持为零', async () => {
    const a = await create('夜班'), b = await create('夜班');
    for (const action of ['roster', 'start']) {
      const path = '/rooms/' + a.roomId + '/' + action;
      expect((await post(path)).status).toBe(401);
      expect((await post(path, { authorization: 'Bearer invalid' })).status).toBe(401);
      expect((await post(path, { authorization: 'Bearer ' + b.ownerToken })).status).toBe(403);
      expect((await post(path, { authorization: 'Bearer ' + a.ownerToken, origin: 'http://evil.invalid' })).status).toBe(403);
    }
    expect(get().model.calls.roster).toHaveLength(0);
    expect((await fetch(base + '/rooms/absent/snapshot')).status).toBe(404);
  });

  it('阵容任务先返回 202；模型阻塞时真实快照为 generating，重复提交 409', async () => {
    const f = get();
    const release = Promise.withResolvers();
    f.model.proposals.roster = () => release.promise;
    try {
      const a = await create('独立题');
      const url = '/rooms/' + a.roomId;
      const headers = { authorization: 'Bearer ' + a.ownerToken };
      const accepted = await post(url + '/roster', headers);
      expect(accepted.status).toBe(202);
      expect(await accepted.json()).toEqual({ roomId: a.roomId, state: 'generating' });
      expect((await (await fetch(base + url + '/snapshot')).json()).state).toBe('generating');
      expect((await post(url + '/roster', headers)).status).toBe(409);
      release.resolve(f.guests);
      await engine.drain();
      expect((await (await fetch(base + url + '/snapshot')).json()).state).toBe('awaiting_confirmation');
      expect(f.model.calls.roster).toHaveLength(1);
    } finally { release.resolve(f.guests); }
  });
});

it('SSE 优先 Last-Event-ID、按房回放、追到结束后 204、游标非法或超前有 JSON 错误', async () => {
  const { db, room, addSpeech } = get();
  for (const roomId of ['A', 'B']) {
    room({ roomId });
    addSpeech(roomId, { id: 'T1', speakerId: 'host', text: roomId + ' 房原话。' });
    transaction(db, () => {
      db.prepare("UPDATE rooms SET status='ended',summary=? WHERE id=?").run('本场已决定。', roomId);
      emit(db, roomId, 'room.ended', { summary: '本场已决定。' });
    });
  }
  const path = base + '/rooms/A/events?after=';
  const res = await fetch(path + '6', { headers: { 'last-event-id': '4' } });
  expect(res.headers.get('content-type')).toContain('text/event-stream');
  const wire = await res.text();
  expect(wire).toContain('id: 5\nevent: speech.published\ndata: {"roomId":"A"');
  expect(wire).toContain('id: 6\nevent: room.ended\n');
  expect(wire).not.toContain('B 房原话');
  expect((await fetch(path + '6')).status).toBe(204);
  for (const [value, status] of [['01', 400], ['-1', 400], ['99999999999999999', 400], ['7', 409]]) {
    expect((await fetch(path + value)).status).toBe(status);
  }
});
