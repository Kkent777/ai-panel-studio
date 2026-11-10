import { expect, it } from 'vitest';
import { openDatabase, initializeSchema } from '../../db/connection.mjs';
import { createEngine } from '../engine.mjs';
import { geminiSchema } from '../schemas.mjs';
import { applyEvent } from '../../frontend/src/discussion.ts';
import { replayEvents, readSnapshot } from '../store.mjs';
import { useEngineFixture } from './support.mjs';

const fixture = useEngineFixture();

it('正常建场后 roster.ready 和独立 SQLite 读连接保留急诊医生与夜班负责人', async () => {
  const { db, filename, model, guests } = fixture();
  const engine = createEngine({ db, model });
  const { roomId } = engine.create({ topic: '深夜的社区接驳车应该整点发车吗？', expertCount: 2 });
  const [host, expert, driver] = guests;
  model.proposals.roster = [host, { ...expert, occupation: '急诊医生', title: '夜班负责人' }, driver];
  expect(engine.requestRoster(roomId).status).toBe(202);
  await engine.drain();
  const reader = openDatabase(filename, { readOnly: true });
  try {
    const roster = replayEvents(reader, roomId, 0).find(e => e.event === 'roster.ready').data.guests;
    const snapshot = readSnapshot(reader, roomId);
    for (const list of [roster, snapshot.guests]) {
      expect.soft(list.find(g => g.guestId === expert.id)).toMatchObject({ occupation: '急诊医生', title: '夜班负责人' });
      expect(list.find(g => g.guestId === host.id)).toMatchObject({ occupation: host.occupation, title: host.title });
    }
  } finally { reader.close(); await engine.shutdown(); }
});

it('新阵容的生成协议要求职业，缺少主持人职业的提案不能开播', async () => {
  const { db, model, guests } = fixture();
  const engine = createEngine({ db, model, log() {} });
  const { roomId } = engine.create({ topic: '社区门诊是否延长周末接诊？', expertCount: 2 });
  const [host, ...experts] = guests.slice(0, 3);
  const { occupation, ...hostWithoutOccupation } = host;
  model.proposals.roster = [hostWithoutOccupation, ...experts];
  try {
    expect.soft(geminiSchema('roster', {}).items.required).toContain('occupation');
    engine.requestRoster(roomId);
    await engine.drain();
    expect(engine.snapshot(roomId)).toMatchObject({ state: 'failed', guests: [] });
    model.proposals.roster = [host, ...experts];
    engine.requestRoster(roomId);
    await engine.drain();
    expect(engine.snapshot(roomId)).toMatchObject({ state: 'awaiting_confirmation' });
  } finally { await engine.shutdown(); }
});

it('只有 title 的旧表与历史 roster.ready 在初始化升级后仍能读回', () => {
  const { db } = fixture();
  const hasOccupation = db.prepare('PRAGMA table_info(guests)').all().some(col => col.name === 'occupation');
  if (hasOccupation) db.exec('ALTER TABLE guests DROP COLUMN occupation');
  const roomId = 'old-room';
  db.prepare('INSERT INTO rooms(id, topic, expert_count, owner_token_hash, status) VALUES(?, ?, ?, ?, ?)')
    .run(roomId, '旧场景', 2, '0'.repeat(64), 'awaiting_confirmation');
  const guests = [
    ['host', 'host', '周云', '主持人'], ['doctor', 'expert', '夏盈', '夜班负责人'], ['driver', 'expert', '文舒', '车队领班'],
  ].map(([guestId, role, name, title]) => ({
    guestId, role, name, title, stance: '保持现行班表。', color: '#496587', state: 'idle', focus: null,
  }));
  const insert = db.prepare('INSERT INTO guests(room_id, id, role, name, title, stance, color) VALUES(?,?,?,?,?,?,?)');
  for (const g of guests) insert.run(roomId, g.guestId, g.role, g.name, g.title, g.stance, g.color);
  const event = db.prepare('INSERT INTO events(room_id,seq,type,payload_json) VALUES(?,?,?,?)');
  event.run(roomId, 1, 'room.state', JSON.stringify({ roomId, state: 'draft' }));
  event.run(roomId, 2, 'room.state', JSON.stringify({ roomId, state: 'generating' }));
  event.run(roomId, 3, 'roster.ready', JSON.stringify({ roomId, guests }));
  initializeSchema(db);
  initializeSchema(db);
  const snapshot = readSnapshot(db, roomId);
  expect(snapshot.guests).toEqual(guests);
  const history = replayEvents(db, roomId, 0);
  expect(history.at(-1).data.guests).toEqual(guests);
  const projected = history.reduce(applyEvent, { ...snapshot, state: 'draft', guests: [], cursor: 0 });
  expect(projected).toEqual(snapshot);
});
