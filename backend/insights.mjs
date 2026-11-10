import assert from 'node:assert/strict';
import { cursor, emit, transaction } from './store.mjs';

// Called inside a publication transaction. The stage-01 rehearsal keeps its own stable IDs.
export function appendInsight(db, roomId, { kind, text, sourceIds }, suppliedId) {
  assert.ok(db.isTransaction, 'publish an insight inside a write transaction');
  const seq = cursor(db, roomId) + 1;
  const insightId = suppliedId ?? `I${seq}`;
  db.prepare('INSERT INTO insights(room_id, id, kind, text, seq) VALUES(?, ?, ?, ?, ?)')
    .run(roomId, insightId, kind, text, seq);
  const cite = db.prepare('INSERT INTO citations(room_id, insight_id, speech_id, position) VALUES(?, ?, ?, ?)');
  sourceIds.forEach((speechId, index) => cite.run(roomId, insightId, speechId, index + 1));

  if (kind === 'disagreement') {
    const { count } = db.prepare(`
      SELECT COUNT(DISTINCT s.guest_id) AS count FROM citations c
      JOIN published_speeches s ON s.room_id = c.room_id AND s.id = c.speech_id
      WHERE c.room_id = ? AND c.insight_id = ? AND s.seq < ?
    `).get(roomId, insightId, seq);
    if (count < 2) {
      const error = new Error('disagreement requires earlier words from two different guests');
      error.code = 'INVALID_INSIGHT_SOURCE';
      throw error;
    }
  }
  const citations = sourceIds.map(speechId => ({ speechId }));
  emit(db, roomId, 'insight.published', { insight: { insightId, kind, text, citations, seq } });
}

export function publishInsights(db, roomId, proposals) {
  if (!proposals.length) return;
  transaction(db, () => {
    for (const proposal of proposals) appendInsight(db, roomId, proposal);
  });
}
