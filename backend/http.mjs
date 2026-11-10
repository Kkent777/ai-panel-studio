import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { cursor, onCommit, replayEvents } from './store.mjs';

export const localOrigins = ['http://127.0.0.1:5173', 'http://localhost:5173'];
const integerIn = (n, low, high) => Number.isInteger(n) && n >= low && n <= high;

function respond(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

async function readRoomInput(req) {
  if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') return null;
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 16_384) return null;
    chunks.push(chunk);
  }
  let body;
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return null; }
  if (!body || typeof body.topic !== 'string' ||
      Object.keys(body).some(k => !['topic', 'expertCount', 'stepLimit'].includes(k))) return null;
  const { expertCount = 4, stepLimit = 6 } = body;
  const topic = body.topic.trim();
  if (!integerIn([...topic].length, 1, 300) || topic.includes('\0') ||
      !integerIn(expertCount, 2, 6) || !integerIn(stepLimit, 1, 12)) return null;
  return { topic, expertCount, stepLimit };
}

function authorized(req, res, db, roomId) {
  const token = /^Bearer ([A-Za-z0-9_-]{1,256})$/i.exec(req.headers.authorization ?? '')?.[1];
  const owner = token && db.prepare('SELECT id FROM rooms WHERE owner_token_hash = ?')
    .get(createHash('sha256').update(token).digest('hex'));
  if (owner?.id === roomId) return true;
  if (!owner) res.setHeader('WWW-Authenticate', 'Bearer');
  respond(res, owner ? 403 : 401, owner
    ? { code: 'NOT_OWNER', message: '此凭证没有本房的管理权限。' }
    : { code: 'UNAUTHORIZED', message: '请提供有效的管理凭证。' });
  return false;
}

function streamRoom(req, res, db, roomId, after) {
  const value = req.headers['last-event-id'] ?? after ?? '0';
  let delivered = Number(value);
  if (!/^(0|[1-9]\d*)$/.test(value) || !Number.isSafeInteger(delivered)) {
    return respond(res, 400, { code: 'INVALID_CURSOR', message: '游标必须是非负安全整数。', roomId });
  }
  const latest = cursor(db, roomId);
  if (delivered > latest) return respond(res, 409, { code: 'CURSOR_AHEAD', message: '请重读房间快照。', roomId });
  const state = db.prepare('SELECT status FROM rooms WHERE id = ?').get(roomId).status;
  if (state === 'ended' && delivered === latest) { res.writeHead(204); res.end(); return; }

  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  // SQLite is the source of truth. A wakeup merely schedules a replay after COMMIT.
  function flush() {
    if (res.destroyed || res.writableEnded || res.writableNeedDrain) return;
    for (const frame of replayEvents(db, roomId, delivered)) {
      const writable = res.write(`id: ${frame.id}\nevent: ${frame.event}\ndata: ${JSON.stringify(frame.data)}\n\n`);
      delivered = frame.id;
      if (frame.event === 'room.ended') { res.end(); return; }
      if (!writable) return;
    }
  }
  let queued;
  function wake(changedRoom) {
    if (changedRoom !== roomId || queued) return;
    queued = setImmediate(() => { queued = undefined; flush(); });
  }
  const unsubscribe = onCommit(db, wake);
  const catchUp = setInterval(flush, 1000);
  const heartbeat = setInterval(() => { if (!res.writableNeedDrain) res.write(': heartbeat\n\n'); }, 15000);
  res.on('drain', flush);
  res.once('close', () => {
    unsubscribe();
    clearImmediate(queued);
    clearInterval(catchUp);
    clearInterval(heartbeat);
  });
  flush();
}

export function createRoomServer({ db, engine, origins = localOrigins }) {
  const allowedOrigins = new Set(origins);
  async function handle(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Vary', 'Origin');
    const port = req.socket.localPort;
    const host = req.headers.host;
    const origin = req.headers.origin;
    if (![`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`].includes(host) ||
        (origin !== undefined && !allowedOrigins.has(origin))) {
      return respond(res, 403, { code: 'UNTRUSTED_SOURCE', message: '此请求来源未获允许。' });
    }
    if (origin) res.setHeader('Access-Control-Allow-Origin', origin);
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type, Last-Event-ID' });
      res.end(); return;
    }
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/rooms') {
      if (req.method === 'GET') return respond(res, 200, engine.list());
      if (req.method === 'POST') {
        const input = await readRoomInput(req);
        if (!input) return respond(res, 422, { code: 'INVALID_INPUT', message: '请检查议题、专家数和讨论步数。' });
        return respond(res, 201, engine.create(input));
      }
    }
    const path = /^\/rooms\/([^/]+)\/(roster|start|snapshot|events)$/.exec(url.pathname);
    if (path) {
      let roomId;
      try { roomId = decodeURIComponent(path[1]); } catch { roomId = ''; }
      if (db.prepare('SELECT 1 FROM rooms WHERE id = ?').get(roomId)) {
        const action = path[2];
        if (req.method === 'GET' && action === 'snapshot') return respond(res, 200, engine.snapshot(roomId));
        if (req.method === 'GET' && action === 'events') return streamRoom(req, res, db, roomId, url.searchParams.get('after'));
        if (req.method === 'POST' && (action === 'roster' || action === 'start')) {
          if (!authorized(req, res, db, roomId)) return;
          const receipt = action === 'start' ? engine.start(roomId) : engine.requestRoster(roomId);
          return respond(res, receipt.status, receipt.body);
        }
      }
    }
    respond(res, 404, { code: 'ROOM_NOT_FOUND', message: '找不到该房间或操作。' });
  }
  return createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) respond(res, 500, { code: 'INTERNAL_ERROR', message: '本地服务暂时无法完成操作。' });
      else res.destroy();
    });
  });
}
