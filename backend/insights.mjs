import assert from 'node:assert/strict';
import { supportedInsight } from './editorial.mjs';
import { supersedingSpeech } from './stance-evidence.mjs';
import { cursor, emit } from './store.mjs';

export function invalidInsightSource() {
  return Object.assign(new Error('洞察必须引用本房已播出的至少两位嘉宾的原话。'), { code: 'INVALID_INSIGHT_SOURCE' });
}

function roomEvidence(db, roomId) {
  const { topic } = db.prepare('SELECT topic FROM rooms WHERE id = ?').get(roomId);
  const speeches = db.prepare(`SELECT s.id AS speechId, s.guest_id AS guestId, s.text, s.seq,
      g.role, g.title, g.name, g.occupation FROM published_speeches s
    JOIN guests g ON g.room_id = s.room_id AND g.id = s.guest_id
    WHERE s.room_id = ? ORDER BY s.seq`).all(roomId);
  const byId = new Map(speeches.map(speech => [speech.speechId, speech]));
  return { topic, speeches, byId };
}

// Append corrections even when the model supplied no insight. The chosen speech,
// corrections and vetted proposals all commit at the same discussion checkpoint.
export function updateRoomInsights(db, roomId, current, proposals) {
  assert.ok(db.isTransaction, 'revise insights inside a write transaction');
  const active = current.filter(insight => !insight.withdrawnBy);
  if (!active.length && !proposals.length) return;
  const evidence = roomEvidence(db, roomId);
  for (const insight of active) {
    const sources = insight.citations.map(citation => evidence.byId.get(citation.speechId));
    const changed = supersedingSpeech(insight, sources, evidence.speeches, evidence.topic);
    if (!changed) continue;
    const seq = cursor(db, roomId) + 1;
    db.prepare('UPDATE insights SET seq = ? WHERE room_id = ? AND id = ?').run(seq, roomId, insight.insightId);
    emit(db, roomId, 'insight.published', { insight: { ...insight, seq, withdrawnBy: changed.speechId } });
  }
  for (const proposal of proposals) appendInsight(db, roomId, proposal, undefined, evidence);
}

export function appendInsight(db, roomId, { kind, text, sourceIds, revisesId }, suppliedId, evidence = roomEvidence(db, roomId)) {
  assert.ok(db.isTransaction, 'publish an insight inside a write transaction');
  const sources = sourceIds.map(id => evidence.byId.get(id));
  if (sources.some(source => !source) || new Set(sources.map(source => source.guestId)).size < 2
    || new Set(sourceIds).size !== sourceIds.length) throw invalidInsightSource();

  const findSources = db.prepare('SELECT speech_id FROM citations WHERE room_id = ? AND insight_id = ? ORDER BY position');
  const previous = revisesId
    ? db.prepare('SELECT id, kind, text FROM insights WHERE room_id = ? AND id = ?').all(roomId, revisesId)
    : db.prepare('SELECT id, kind, text FROM insights WHERE room_id = ? AND kind = ? AND text = ? ORDER BY seq DESC').all(roomId, kind, text);
  if (revisesId && !previous.length) throw invalidInsightSource();
  // A weak editorial proposal is deferred independently of the selected speaker.
  // Unknown IDs, duplicate sources and cross-room references still fail the step.
  const { topic, speeches } = evidence;
  const last = Math.max(...sources.map(s => s.seq));
  const questions = speeches.filter(s => s.role === 'host' && s.seq < last).map(s => s.text);
  if (!supportedInsight({ kind, text }, sources, topic, questions)
    || supersedingSpeech({ kind, text }, sources, speeches, topic)) return;
  for (const prior of previous) {
    const sources = findSources.all(roomId, prior.id);
    if (kind === prior.kind && text === prior.text && sources.length === sourceIds.length
      && sources.every((row, i) => row.speech_id === sourceIds[i])) return;
  }

  const seq = cursor(db, roomId) + 1;
  const insightId = previous[0]?.id ?? suppliedId ?? `I${seq}`;
  if (previous.length) {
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
