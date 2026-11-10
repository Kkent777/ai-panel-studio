import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { cursor, emit, insertGuest, transaction } from './store.mjs';

// In-process command handlers used after owner authorization. The transport is a later stage.
export function createRoom(db, { topic, expertCount = 4, stepLimit = 6 }) {
  const roomId = randomUUID();
  const ownerToken = randomBytes(32).toString('base64url');
  const digest = createHash('sha256').update(ownerToken).digest('hex');
  return transaction(db, () => {
    db.prepare('INSERT INTO rooms(id, topic, owner_token_hash, expert_count, step_limit) VALUES(?, ?, ?, ?, ?)')
      .run(roomId, topic, digest, expertCount, stepLimit);
    emit(db, roomId, 'room.state', { state: 'draft' });
    return { roomId, state: 'draft', ownerToken };
  });
}

// Run the accepted roster job to completion. Phase 01 supplied a fixed list at this
// boundary; here the caller provides its model so that the same writes can be exercised.
export async function generateRoster({ db, model }, roomId) {
  const input = transaction(db, () => {
    db.prepare("UPDATE rooms SET status = 'generating' WHERE id = ?").run(roomId);
    emit(db, roomId, 'room.state', { state: 'generating' });
    return db.prepare('SELECT id AS roomId, topic, expert_count AS expertCount FROM rooms WHERE id = ?').get(roomId);
  });
  const proposed = await model.generateRoster(input);
  transaction(db, () => {
    const guests = proposed.map(member => insertGuest(db, roomId, member));
    db.prepare("UPDATE rooms SET status = 'awaiting_confirmation' WHERE id = ?").run(roomId);
    emit(db, roomId, 'roster.ready', { guests });
  });
}

// Reuse the persisted claim from phase 01. No discussion worker exists at this baseline.
export function confirmRoom({ db }, roomId) {
  return transaction(db, () => {
    const { state } = db.prepare('SELECT status AS state FROM rooms WHERE id = ?').get(roomId);
    const existing = db.prepare("SELECT seq FROM events WHERE room_id = ? AND type = 'room.started'").get(roomId);
    if (existing) return { status: 200, body: { roomId, state, startSeq: existing.seq, replayed: true } };

    const claim = db.prepare("UPDATE rooms SET status = 'live' WHERE id = ? AND status = 'awaiting_confirmation'")
      .run(roomId);
    if (!claim.changes) {
      return { status: 409, body: { roomId, state, code: 'INVALID_STATE', message: '请等待嘉宾阵容生成完毕。' } };
    }
    const startSeq = emit(db, roomId, 'room.started', { startSeq: cursor(db, roomId) + 1 });
    return { status: 200, body: { roomId, state: 'live', startSeq, replayed: false } };
  });
}
