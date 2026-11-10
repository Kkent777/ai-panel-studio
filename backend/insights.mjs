import assert from 'node:assert/strict';
import { supportedInsight } from './editorial.mjs';
import { cursor, emit } from './store.mjs';

export function invalidInsightSource() {
  return Object.assign(new Error('洞察必须引用本房已播出的至少两位嘉宾的原话。'), { code: 'INVALID_INSIGHT_SOURCE' });
}

// Validate before changing the current projection. Every published version stays in the event log.
export function appendInsight(db, roomId, { kind, text, sourceIds, revisesId }, suppliedId) {
  assert.ok(db.isTransaction, 'publish an insight inside a write transaction');
  const findSource = db.prepare(`SELECT s.guest_id AS guestId, s.text, s.seq, g.role, g.title, g.name, g.occupation FROM published_speeches s
    JOIN guests g ON g.room_id = s.room_id AND g.id = s.guest_id WHERE s.room_id = ? AND s.id = ?`);
  const sources = [];
  for (const id of sourceIds) {
    const source = findSource.get(roomId, id);
    if (!source) throw invalidInsightSource();
    sources.push(source);
  }
  if (new Set(sources.map(source => source.guestId)).size < 2 || new Set(sourceIds).size !== sourceIds.length) throw invalidInsightSource();

  const findSources = db.prepare('SELECT speech_id FROM citations WHERE room_id = ? AND insight_id = ? ORDER BY position');
  const previous = revisesId
    ? db.prepare('SELECT id, kind, text FROM insights WHERE room_id = ? AND id = ?').all(roomId, revisesId)
    : db.prepare('SELECT id, kind, text FROM insights WHERE room_id = ? AND kind = ? AND text = ?').all(roomId, kind, text);
  if (revisesId && !previous.length) throw invalidInsightSource();
  // A weak editorial proposal is deferred independently of the selected speaker.
  // Unknown IDs, duplicate sources and cross-room references still fail the step.
  const { topic } = db.prepare('SELECT topic FROM rooms WHERE id = ?').get(roomId);
  const questions = db.prepare(`SELECT s.text FROM published_speeches s JOIN guests g
    ON g.room_id = s.room_id AND g.id = s.guest_id WHERE s.room_id = ? AND g.role = 'host' AND s.seq < ? ORDER BY s.seq`)
    .all(roomId, Math.max(...sources.map(s => s.seq))).map(row => row.text);
  if (!supportedInsight({ kind, text }, sources, topic, questions)) return;
  for (const prior of previous) {
    const sources = findSources.all(roomId, prior.id);
    if (kind === prior.kind && text === prior.text && sources.length === sourceIds.length
      && sources.every((row, i) => row.speech_id === sourceIds[i])) return;
  }

  const seq = cursor(db, roomId) + 1;
  const insightId = revisesId ?? suppliedId ?? `I${seq}`;
  if (revisesId) {
    db.prepare('UPDATE insights SET kind = ?, text = ?, seq = ? WHERE room_id = ? AND id = ?')
      .run(kind, text, seq, roomId, insightId);
    db.prepare('DELETE FROM citations WHERE room_id = ? AND insight_id = ?').run(roomId, insightId);
  } else {
    db.prepare('INSERT INTO insights(room_id, id, kind, text, seq) VALUES(?, ?, ?, ?, ?)')
      .run(roomId, insightId, kind, text, seq);
  }
  const cite = db.prepare('INSERT INTO citations(room_id, insight_id, speech_id, position) VALUES(?, ?, ?, ?)');
  sourceIds.forEach((speechId, index) => cite.run(roomId, insightId, speechId, index + 1));
  const citations = sourceIds.map(speechId => ({ speechId }));
  emit(db, roomId, 'insight.published', { insight: { insightId, kind, text, citations, seq } });
}
