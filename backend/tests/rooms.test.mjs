import { describe, expect, it } from 'vitest';
import { openDatabase } from '../../db/connection.mjs';
import { confirmRoom, createRoom, generateRoster } from '../rooms.mjs';
import { useEngineFixture } from './support.mjs';

const get = useEngineFixture();
const topic = '六人客服团队能否取消周末人工一线';

function eventCount(db, roomId, type) {
  return db.prepare('SELECT COUNT(*) AS n FROM events WHERE room_id = ? AND type = ?').get(roomId, type).n;
}

function roomState(db, roomId) {
  return db.prepare('SELECT status FROM rooms WHERE id = ?').get(roomId).status;
}

// Let the service enqueue real job callbacks; drain them before observing model calls.
function jobQueue() {
  const jobs = [];
  return {
    jobs,
    enqueue(roomId, run) { jobs.push({ roomId, run }); },
    async drain() {
      for (const job of jobs) await job.run();
    },
  };
}

describe('创建与生成阵容', () => {
  it.each([
    ['默认四位专家', {}, 4],
    ['用户指定两位专家', { expertCount: 2 }, 2],
  ])('%s，由本房议题生成一名主持人与相应专家，等待确认', async (_, options, count) => {
    const { db, model, guests } = get();
    const { roomId } = createRoom(db, { topic, ...options });
    const proposed = guests.slice(0, count + 1);
    model.proposals.roster = proposed;
    await generateRoster({ db, model }, roomId);

    expect(model.calls.roster).toHaveLength(1);
    expect(model.calls.roster[0]).toMatchObject({ roomId, topic, expertCount: count });
    const members = db.prepare('SELECT id, role FROM guests WHERE room_id = ? ORDER BY id').all(roomId);
    expect(members.filter(g => g.role === 'host')).toHaveLength(1);
    expect(members.filter(g => g.role === 'expert')).toHaveLength(count);
    expect(members).toEqual(proposed.map(({ id, role }) => ({ id, role })).sort((a, b) => a.id.localeCompare(b.id)));
    const ready = db.prepare("SELECT payload_json FROM events WHERE room_id = ? AND type = 'roster.ready'").all(roomId);
    expect(ready).toHaveLength(1);
    expect(JSON.parse(ready[0].payload_json).guests.map(g => g.guestId)).toEqual(proposed.map(g => g.id));
    expect(roomState(db, roomId)).toBe('awaiting_confirmation');
    expect(eventCount(db, roomId, 'room.started')).toBe(0);
    expect(model.calls.opening).toHaveLength(0);
  });

  it.each([
    ['缺主持人', guests => guests.filter(g => g.role !== 'host')],
    ['指定四位专家只到三位', guests => guests.slice(0, 4)],
  ])('%s的模型名单使阵容生成失败，整组不公开', async (_, incomplete) => {
    const { db, model, guests } = get();
    const { roomId } = createRoom(db, { topic, expertCount: 4 });
    model.proposals.roster = incomplete(guests);
    await generateRoster({ db, model }, roomId);

    expect(model.calls.roster).toHaveLength(1);
    const row = db.prepare('SELECT status, failure_phase FROM rooms WHERE id = ?').get(roomId);
    expect({
      state: row.status,
      failurePhase: row.failure_phase,
      members: db.prepare('SELECT COUNT(*) AS n FROM guests WHERE room_id = ?').get(roomId).n,
      readyEvents: eventCount(db, roomId, 'roster.ready'),
      failureEvents: eventCount(db, roomId, 'room.failed'),
      openingCalls: model.calls.opening.length,
    }).toEqual({
      state: 'failed', failurePhase: 'generation', members: 0, readyEvents: 0, failureEvents: 1, openingCalls: 0,
    });
  });
});

describe('创建者确认开播', () => {
  it.each(['draft', 'generating'])('%s 房间无法提前开播', async state => {
    const { db, room, model } = get();
    const roomId = room({ status: state, guests: [] });
    const queue = jobQueue();
    const response = await confirmRoom({ db, model, enqueue: queue.enqueue }, roomId);
    await queue.drain();

    expect(response).toMatchObject({ status: 409, body: { roomId, state, code: 'INVALID_STATE' } });
    expect(roomState(db, roomId)).toBe(state);
    expect(eventCount(db, roomId, 'room.started')).toBe(0);
    expect(queue.jobs).toHaveLength(0);
    expect(model.calls.opening).toHaveLength(0);
  });

  it.each([
    ['缺主持人', guests => guests.filter(g => g.role !== 'host')],
    ['指定四位专家实到三位', guests => guests.slice(0, 4)],
  ])('待确认名单%s，拒绝请求且没有开播副作用', async (_, incomplete) => {
    const { db, room, guests, model } = get();
    const roomId = room({ status: 'awaiting_confirmation', guests: incomplete(guests), expertCount: 4 });
    const beforeStarts = eventCount(db, roomId, 'room.started');
    const beforeOpenings = model.calls.opening.length;
    const queue = jobQueue();
    const response = await confirmRoom({ db, model, enqueue: queue.enqueue }, roomId);
    await queue.drain();

    expect({
      status: response.status,
      state: roomState(db, roomId),
      newStartEvents: eventCount(db, roomId, 'room.started') - beforeStarts,
      newJobs: queue.jobs.length,
      newOpenings: model.calls.opening.length - beforeOpenings,
    }).toEqual({ status: 409, state: 'awaiting_confirmation', newStartEvents: 0, newJobs: 0, newOpenings: 0 });
  });

  it('两个连接同时有效确认，只发一个开播回执序号，一项生成任务仅调用一次开场', async () => {
    const { db, filename, room, model } = get();
    const roomId = room({ status: 'awaiting_confirmation' });
    const secondWriter = openDatabase(filename);
    const queue = jobQueue();
    try {
      // Release both requests together. The normal Node service executes each synchronous
      // SQLite transaction to completion while async job work can overlap the next request.
      const start = Promise.withResolvers();
      const requests = [db, secondWriter].map(async writer => {
        await start.promise;
        return confirmRoom({ db: writer, model, enqueue: queue.enqueue }, roomId);
      });
      start.resolve();
      const receipts = await Promise.all(requests);
      await queue.drain();
      const starts = db.prepare("SELECT seq FROM events WHERE room_id = ? AND type = 'room.started'").all(roomId);

      expect(starts).toHaveLength(1);
      expect(roomState(db, roomId)).toBe('live');
      const base = { roomId, state: 'live', startSeq: starts[0].seq };
      expect(receipts).toEqual(expect.arrayContaining([
        { status: 200, body: { ...base, replayed: false } },
        { status: 200, body: { ...base, replayed: true } },
      ]));
      expect({
        queuedFor: queue.jobs.map(job => job.roomId),
        openingCalls: model.calls.opening.length,
      }).toEqual({ queuedFor: [roomId], openingCalls: 1 });
    } finally {
      secondWriter.close();
    }
  });
});
