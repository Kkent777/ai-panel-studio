import assert from 'node:assert/strict';

export function transaction(db, action, begin = 'BEGIN IMMEDIATE') {
  db.exec(begin);
  try {
    const result = action();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function cursor(db, roomId) {
  return db.prepare('SELECT COALESCE(MAX(seq), 0) AS n FROM events WHERE room_id = ?')
    .get(roomId).n;
}

export function emit(db, roomId, type, fields) {
  assert.ok(db.isTransaction, 'allocate sequence under the write transaction');
  const seq = cursor(db, roomId) + 1;
  db.prepare('INSERT INTO events(room_id, seq, type, payload_json) VALUES(?, ?, ?, ?)')
    .run(roomId, seq, type, JSON.stringify({ roomId, ...fields }));
  return seq;
}

export function insertGuest(db, roomId, { id: guestId, role, name, title, stance, color }) {
  db.prepare(`INSERT INTO guests(room_id, id, role, name, title, stance, color)
              VALUES (?, ?, ?, ?, ?, ?, ?)`).run(roomId, guestId, role, name, title, stance, color);
  return { guestId, role, name, title, stance, color, state: 'idle', focus: null };
}

export function publishSpeech(db, roomId, { id: speechId, speakerId: guestId, text }) {
  const seq = cursor(db, roomId) + 1;
  db.prepare('INSERT INTO published_speeches(room_id, id, guest_id, text, seq) VALUES(?, ?, ?, ?, ?)')
    .run(roomId, speechId, guestId, text, seq);
  return emit(db, roomId, 'speech.published', { speech: { speechId, guestId, text, seq } });
}

export function replayEvents(db, roomId, after) {
  return db.prepare(`SELECT seq, type, payload_json FROM events
    WHERE room_id = ? AND seq > ? ORDER BY seq`).all(roomId, after)
    .map(row => ({ id: row.seq, event: row.type, data: JSON.parse(row.payload_json) }));
}

// Run all reads inside one snapshot, including the high-water mark.
export function readSnapshot(db, roomId) {
  return transaction(db, () => {
    const room = db.prepare(`SELECT id AS roomId, topic, status AS state, expert_count AS expertCount,
        step_limit AS stepLimit, summary, failure_phase, failure_message,
        (SELECT seq FROM events WHERE room_id = rooms.id AND type = 'room.started') AS startSeq
        FROM rooms WHERE id = ?`).get(roomId);
    const { failure_phase, failure_message, ...publicRoom } = room;
    publicRoom.failure = failure_phase ? { stage: failure_phase, message: failure_message } : null;
    const guests = db.prepare(`SELECT id AS guestId, role, name, title, stance, color, state, focus
        FROM guests WHERE room_id = ? ORDER BY role DESC, id`).all(roomId);
    const speeches = db.prepare(`SELECT id AS speechId, guest_id AS guestId, text, seq
        FROM published_speeches WHERE room_id = ? ORDER BY seq`).all(roomId);
    const insights = db.prepare(`SELECT id AS insightId, kind, text, seq
        FROM insights WHERE room_id = ? ORDER BY seq`).all(roomId);
    const findCitations = db.prepare(`SELECT speech_id AS speechId FROM citations
        WHERE room_id = ? AND insight_id = ? ORDER BY position`);
    for (const insight of insights) insight.citations = findCitations.all(roomId, insight.insightId);
    return { ...publicRoom, guests, speeches, insights, cursor: cursor(db, roomId) };
  }, 'BEGIN');
}
