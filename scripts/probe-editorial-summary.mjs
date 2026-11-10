// Run from backend with node --env-file=.env ../scripts/probe-editorial-summary.mjs.
// Restore only public materials into an in-memory room; the live engine makes the summary request.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { initializeSchema, openDatabase } from '../db/connection.mjs';
import { createEngine } from '../backend/engine.mjs';
import { createGeminiModel } from '../backend/model.mjs';
import { appendInsight } from '../backend/insights.mjs';
import { cursor, emit, insertGuest, publishSpeech, replayEvents, transaction } from '../backend/store.mjs';

const archive = JSON.parse(readFileSync(new URL('../docs/stage-06/gemini-room.json', import.meta.url), 'utf8'));
const retained = archive.insightHistory.find(insight => insight.seq === 34);
const gemini = createGeminiModel();
if (!gemini.available) {
  console.error('未配置 GEMINI_API_KEY。实际请求 0 次。');
  process.exitCode = 1;
} else {
  const db = openDatabase(':memory:');
  initializeSchema(db);
  let offered = [];
  let proposed = '';
  const engine = createEngine({ db, log() {}, model: {
    async summarize(input, signal) {
      offered = input.summaryLines;
      proposed = await gemini.summarize(input, signal);
      return proposed;
    },
  } });
  try {
    const { roomId } = engine.create({ topic: archive.topic, expertCount: archive.expertCount, stepLimit: archive.stepLimit });
    transaction(db, () => {
      const guests = archive.guests.map((guest, i) => insertGuest(db, roomId, { ...guest, id: guest.guestId,
        stance: '见本场已播原话', color: ['#506270', '#26705A', '#A95D42'][i] }));
      emit(db, roomId, 'roster.ready', { guests });
      emit(db, roomId, 'room.started', { startSeq: cursor(db, roomId) + 1 });
      for (const speech of archive.speeches) {
        publishSpeech(db, roomId, { id: speech.speechId, speakerId: speech.guestId, text: speech.text });
      }
      appendInsight(db, roomId, { kind: retained.kind, text: retained.text,
        sourceIds: retained.citations.map(source => source.speechId) }, retained.insightId);
      db.prepare("UPDATE rooms SET status='live', checkpoint_json=? WHERE id=?")
        .run(JSON.stringify({ opened: 1, round: archive.completedSteps }), roomId);
    });
    engine.recover();
    await engine.drain();
    const { state, summary, failure } = engine.snapshot(roomId);
    const attempts = db.prepare('SELECT phase, retry, outcome FROM model_attempts WHERE room_id=? ORDER BY attempt_no').all(roomId);
    const endedEvents = replayEvents(db, roomId, 0).filter(event => event.event === 'room.ended');
    const selected = offered.filter(line => typeof proposed === 'string' && proposed.includes(line));
    console.log(JSON.stringify({ model: gemini.modelName, archiveRoomId: archive.roomId, restoredInsightSeq: retained.seq,
      state, attempts, retries: attempts.filter(attempt => attempt.retry > 0).length, offeredLines: offered.length,
      selectedLines: selected, summary, failure, endedEvents: endedEvents.length }, null, 2));
    assert.ok(attempts.length && attempts.every(attempt => attempt.phase === 'summary'));
    assert.equal(state, 'ended');
    assert.equal(endedEvents.length, 1);
    assert.equal(endedEvents[0].data.summary, summary);
    assert.ok(!summary.includes('最大化服务于公共文化事业'));
  } finally {
    await engine.shutdown();
    db.close();
  }
}
