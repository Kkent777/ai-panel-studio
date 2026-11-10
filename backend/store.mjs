import assert from 'node:assert/strict';

const subscribers = new WeakMap();
const changedRooms = new WeakMap();

export function onCommit(db, callback) {
  let listeners = subscribers.get(db);
  if (!listeners) {
    listeners = new Set();
    subscribers.set(db, listeners);
  }
  listeners.add(callback);
  return () => listeners.delete(callback);
}

export function transaction(db, action, begin = 'BEGIN IMMEDIATE') {
  const changed = new Set();
  db.exec(begin);
  changedRooms.set(db, changed);
  let result;
  try {
    result = action();
    db.exec('COMMIT');
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  } finally {
    changedRooms.delete(db);
  }
  for (const roomId of changed) {
    for (const listener of subscribers.get(db) ?? []) {
      try { listener(roomId); } catch { /* Readers can replay after a disconnect. */ }
    }
  }
  return result;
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
  changedRooms.get(db)?.add(roomId);
  return seq;
}

export function insertGuest(db, roomId, { id: guestId, role, name, occupation, title, stance, color }) {
  db.prepare(`INSERT INTO guests(room_id, id, role, name, occupation, title, stance, color)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(roomId, guestId, role, name, occupation ?? null, title, stance, color);
  return { guestId, role, name, ...(occupation ? { occupation } : {}), title, stance, color, state: 'idle', focus: null };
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

// The row points to its latest immutable publication. Old events have no withdrawal marker.
export function readInsights(db, roomId) {
  const rows = db.prepare(`SELECT i.id AS insightId, i.kind, i.text, i.seq,
      json_extract(e.payload_json, '$.insight.withdrawnBy') AS withdrawnBy
    FROM insights i JOIN events e ON e.room_id = i.room_id AND e.seq = i.seq
    WHERE i.room_id = ? ORDER BY i.seq`).all(roomId);
  const citations = db.prepare(`SELECT speech_id AS speechId FROM citations
    WHERE room_id = ? AND insight_id = ? ORDER BY position`);
  return rows.map(({ withdrawnBy, ...insight }) => ({
    ...insight, citations: citations.all(roomId, insight.insightId), ...(withdrawnBy ? { withdrawnBy } : {}),
  }));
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
    const guests = db.prepare(`SELECT id AS guestId, role, name, occupation, title, stance, color, state, focus
        FROM guests WHERE room_id = ? ORDER BY role DESC, id`).all(roomId)
      .map(({ occupation, ...guest }) => occupation ? { ...guest, occupation } : guest);
    const speeches = db.prepare(`SELECT id AS speechId, guest_id AS guestId, text, seq
        FROM published_speeches WHERE room_id = ? ORDER BY seq`).all(roomId);
    const insights = readInsights(db, roomId);
    return { ...publicRoom, guests, speeches, insights, cursor: cursor(db, roomId) };
  }, 'BEGIN');
}
