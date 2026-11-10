import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { callModel } from './gateway.mjs';
import { publishHostOpening } from './round.mjs';
import { cursor, emit, insertGuest, readSnapshot, transaction } from './store.mjs';

export function createRoom(db, { topic, expertCount = 4, stepLimit = 6 }) {
  const roomId = randomUUID();
  const ownerToken = randomBytes(32).toString('base64url');
  const digest = createHash('sha256').update(ownerToken).digest('hex');
  return transaction(db, () => {
    db.prepare('INSERT INTO rooms(id, topic, owner_token_hash, expert_count, step_limit) VALUES(?, ?, ?, ?, ?)')
      .run(roomId, topic.trim(), digest, expertCount, stepLimit);
    emit(db, roomId, 'room.state', { state: 'draft' });
    return { roomId, state: 'draft', ownerToken };
  });
}

function invalidState(db, roomId, message) {
  const { state } = db.prepare('SELECT status AS state FROM rooms WHERE id = ?').get(roomId);
  return { status: 409, body: { roomId, state, code: 'INVALID_STATE', message } };
}

export function failRoom(db, roomId, stage, message, { generation = null, allowResume = true } = {}) {
  const previous = stage === 'generation' ? 'generating' : 'live';
  transaction(db, () => {
    const changed = db.prepare(`UPDATE rooms SET status = 'failed', failure_phase = ?, failure_message = ?,
      checkpoint_json = json_set(checkpoint_json, '$.allowResume', ?)
      WHERE id = ? AND status = ?
      AND (? IS NULL OR json_extract(checkpoint_json, '$.generation') = ?)`)
      .run(stage, message, Number(allowResume), roomId, previous, generation, generation);
    if (changed.changes) emit(db, roomId, 'room.failed', { failure: { stage, message } });
  });
}

function claimRoster(db, roomId) {
  return transaction(db, () => {
    const claimed = db.prepare(`UPDATE rooms SET status = 'generating', failure_phase = NULL, failure_message = NULL,
      checkpoint_json = json_set(checkpoint_json, '$.generation', COALESCE(json_extract(checkpoint_json, '$.generation'), 0) + 1)
      WHERE id = ? AND (status = 'draft' OR (status = 'failed' AND failure_phase = 'generation'))
      RETURNING topic, expert_count AS expertCount, json_extract(checkpoint_json, '$.generation') AS generation`).get(roomId);
    if (claimed) emit(db, roomId, 'room.state', { state: 'generating' });
    return claimed;
  });
}

async function completeRoster(context, roomId, { topic, expertCount, generation }) {
  const { db, signal } = context;
  try {
    const proposed = await callModel(context, 'roster', { roomId, topic, expertCount });
    const hosts = proposed.filter(member => member.role === 'host');
    if (hosts.length !== 1 || proposed.length !== expertCount + 1 ||
        new Set(proposed.map(member => member.id)).size !== proposed.length ||
        new Set(proposed.map(member => member.color.toLowerCase())).size !== proposed.length) {
      throw new Error('incomplete or ambiguous roster');
    }
    transaction(db, () => {
      const changed = db.prepare(`UPDATE rooms SET status = 'awaiting_confirmation'
        WHERE id = ? AND status = 'generating' AND json_extract(checkpoint_json, '$.generation') = ?`)
        .run(roomId, generation);
      if (!changed.changes) return;
      const guests = proposed.map(member => insertGuest(db, roomId, member));
      emit(db, roomId, 'roster.ready', { guests });
    });
  } catch (error) {
    if (!signal?.aborted) failRoom(db, roomId, 'generation', failureMessage(error, 'generation'), { generation });
  }
}

// The HTTP command returns its receipt at claim time. Direct service callers can await completion.
export function requestRoster(context, roomId) {
  const claim = claimRoster(context.db, roomId);
  if (!claim) return invalidState(context.db, roomId, '当前状态不能生成阵容。');
  context.enqueue(roomId, () => completeRoster(context, roomId, claim));
  return { status: 202, body: { roomId, state: 'generating' } };
}

export async function generateRoster(context, roomId) {
  let job;
  const receipt = requestRoster({ ...context, enqueue: (_id, run) => { job = run(); } }, roomId);
  await job;
  return receipt;
}

// Only public, room-local evidence is passed across the model boundary.
export function liveInput(snapshot) {
  return {
    roomId: snapshot.roomId,
    topic: snapshot.topic,
    guests: snapshot.guests,
    transcript: snapshot.speeches.slice(-16),
    insights: snapshot.insights.filter(insight => !insight.withdrawnBy).slice(-12),
  };
}

export async function openDiscussion(context, roomId) {
  const { db } = context;
  const snapshot = readSnapshot(db, roomId);
  if (snapshot.state !== 'live' || snapshot.speeches.length) return;
  const proposal = await callModel(context, 'opening', liveInput(snapshot));
  transaction(db, () => {
    const changed = db.prepare(`UPDATE rooms SET checkpoint_json = json_set(checkpoint_json, '$.opened', 1, '$.round', 0)
      WHERE id = ? AND status = 'live' AND NOT EXISTS (SELECT 1 FROM published_speeches WHERE room_id = ?)
      AND COALESCE(json_extract(checkpoint_json, '$.opened'), 0) = 0`).run(roomId, roomId);
    if (changed.changes) publishHostOpening(db, roomId, proposal);
  });
}

export function confirmRoom(context, roomId) {
  const { db, enqueue, runLive = openDiscussion } = context;
  const receipt = transaction(db, () => {
    const started = db.prepare(`SELECT r.status AS state, e.seq AS startSeq FROM rooms r
      JOIN events e ON e.room_id = r.id AND e.type = 'room.started' WHERE r.id = ?`).get(roomId);
    if (started) return { status: 200, body: { roomId, ...started, replayed: true } };
    const claim = db.prepare(`UPDATE rooms SET status = 'live'
      WHERE id = ? AND status = 'awaiting_confirmation'
      AND 1 = (SELECT COUNT(*) FROM guests WHERE room_id = rooms.id AND role = 'host')
      AND expert_count = (SELECT COUNT(*) FROM guests WHERE room_id = rooms.id AND role = 'expert')`).run(roomId);
    if (!claim.changes) return invalidState(db, roomId, '请等待完整阵容并确认开播。');
    const startSeq = emit(db, roomId, 'room.started', { startSeq: cursor(db, roomId) + 1 });
    return { status: 200, body: { roomId, state: 'live', startSeq, replayed: false } };
  });
  if (receipt.status === 200 && !receipt.body.replayed) enqueue(roomId, () => runLive(context, roomId));
  return receipt;
}

export function failureMessage(error, stage) {
  if (error?.code === 'MODEL_TIMEOUT') return '模型请求已超时，已保存本场进度。';
  if (error?.code === 'MODEL_RATE_LIMIT') return '项目请求暂受限，已保存本场进度。';
  if (error?.code === 'MODEL_BUDGET') return '本场模型请求次数已达上限。';
  return stage === 'generation' ? '阵容生成未完成，可重新生成。' : '本场讨论已中断，已播原话可继续查看。';
}
