import { closingEvidence, publishableSummary } from './editorial.mjs';
import { updateRoomInsights } from './insights.mjs';
import { callModel } from './gateway.mjs';
import { createRoom, confirmRoom, failRoom, failureMessage, liveInput, openDiscussion, requestRoster } from './rooms.mjs';
import { runDiscussionRound } from './round.mjs';
import { emit, readInsights, readSnapshot, transaction } from './store.mjs';

function progress(db, roomId) {
  return db.prepare(`SELECT status, step_limit AS stepLimit,
    COALESCE(json_extract(checkpoint_json, '$.round'), 0) AS round FROM rooms WHERE id = ?`).get(roomId);
}

async function finishDiscussion(context, roomId) {
  const { db } = context;
  const snapshot = readSnapshot(db, roomId);
  const evidence = closingEvidence(snapshot);
  const proposal = await callModel(context, 'summary', { ...liveInput(snapshot), summaryLines: evidence.summaryLines });
  const summary = publishableSummary(proposal, evidence);
  transaction(db, () => {
    const changed = db.prepare(`UPDATE rooms SET status = 'ended', summary = ?
      WHERE id = ? AND status = 'live' AND json_extract(checkpoint_json, '$.round') = step_limit`)
      .run(summary, roomId);
    if (changed.changes) emit(db, roomId, 'room.ended', { summary });
  });
}

async function runLive(context, roomId) {
  const { db, signal, model } = context;
  try {
    await openDiscussion(context, roomId);
    while (!signal.aborted) {
      const { status, stepLimit, round } = progress(db, roomId);
      if (status !== 'live') return;
      if (round >= stepLimit) {
        await finishDiscussion(context, roomId);
        return;
      }
      await runDiscussionRound(db, model, roomId, context);
    }
  } catch (error) {
    if (!signal.aborted) {
      failRoom(db, roomId, 'live', failureMessage(error, 'live'), { allowResume: error?.code !== 'MODEL_BUDGET' });
    }
  }
}

function restoreLiveCheckpoint(db, roomId, previousState) {
  transaction(db, () => {
    // Early rooms have immutable broadcasts but no numbered steps. Some rehearsals began with an expert.
    const { round } = db.prepare("SELECT json_extract(checkpoint_json, '$.round') AS round FROM rooms WHERE id = ?").get(roomId);
    if (round === null) {
      const speakers = db.prepare(`SELECT g.role FROM published_speeches s
        JOIN guests g ON g.room_id = s.room_id AND g.id = s.guest_id
        WHERE s.room_id = ? ORDER BY s.seq`).all(roomId);
      const completedSteps = speakers[0]?.role === 'host' ? speakers.length - 1 : speakers.length;
      db.prepare("UPDATE rooms SET checkpoint_json = json_set(checkpoint_json, '$.round', MIN(step_limit, ?)) WHERE id = ?")
        .run(completedSteps, roomId);
    }
    if (previousState === 'failed') {
      db.prepare("UPDATE rooms SET status = 'live', failure_phase = NULL, failure_message = NULL WHERE id = ? AND status = 'failed'").run(roomId);
      emit(db, roomId, 'room.state', { state: 'live' });
    }
    // A pre-upgrade room can have a published change of mind without the correction.
    updateRoomInsights(db, roomId, readInsights(db, roomId), []);
  });
}

export function createEngine(options) {
  const { db } = options;
  const tasks = new Map();
  const controller = new AbortController();
  const context = { ...options, enqueue, runLive, signal: controller.signal };

  function enqueue(roomId, run) {
    const previous = tasks.get(roomId) ?? Promise.resolve();
    const task = previous.then(run).finally(() => {
      if (tasks.get(roomId) === task) tasks.delete(roomId);
    });
    tasks.set(roomId, task);
  }

  function recover() {
    // SQLite's start event is the durable job registration; viewing a room never schedules a job.
    const rooms = db.prepare(`SELECT id, status FROM rooms WHERE status IN ('generating','live')
      OR (status = 'failed' AND failure_phase = 'live' AND COALESCE(json_extract(checkpoint_json, '$.allowResume'), 1) = 1)
      ORDER BY rowid`).all();
    for (const { id, status } of rooms) {
      if (tasks.has(id)) continue;
      db.prepare("UPDATE model_attempts SET outcome = 'interrupted' WHERE room_id = ? AND outcome = 'started'").run(id);
      if (status === 'generating') {
        failRoom(db, id, 'generation', '上次生成中断，可重新生成。');
        continue;
      }
      if (!db.prepare("SELECT 1 FROM events WHERE room_id = ? AND type = 'room.started'").get(id)) continue;
      restoreLiveCheckpoint(db, id, status);
      enqueue(id, () => runLive(context, id));
    }
  }

  const drain = async () => {
    while (tasks.size) await Promise.all([...tasks.values()]);
  };
  return {
    create: input => createRoom(db, input),
    requestRoster: roomId => requestRoster(context, roomId),
    start: roomId => confirmRoom(context, roomId),
    snapshot: roomId => readSnapshot(db, roomId),
    list: () => ({ rooms: db.prepare('SELECT id AS roomId, topic, status AS state FROM rooms ORDER BY rowid DESC').all() }),
    recover,
    drain,
    async shutdown() {
      controller.abort();
      await drain();
    },
  };
}
