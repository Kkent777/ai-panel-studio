// Rehearse the storage contract on a fresh file. This is fixture code, not the HTTP service.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initializeSchema, openDatabase } from '../db/connection.mjs';

import { appendInsight } from '../backend/insights.mjs';
import { cursor, emit, publishSpeech, readSnapshot, replayEvents, transaction } from '../backend/store.mjs';

const args = process.argv.slice(2);
if (args.length && (args.length !== 2 || args[0] !== '--snapshot-out' || !args[1])) {
  throw new Error('Usage: node scripts/check-db.mjs [--snapshot-out FILE]');
}
const snapshotFile = args[1];
const topic = '周末客服是否应该延长人工服务时间？';
const aWords = [
  '我建议连续两周把周六人工客服延长到晚上八点。',
  '我反对连续两周把周六人工客服延长到晚上八点。我建议先核算延时两小时的排班成本。',
];
const bWords = [
  '我建议周日上午增加人工坐席。',
  '我反对周日上午增加人工坐席。我建议先试预约回拨。',
];

function createRoom(db, roomId) {
  const digest = createHash('sha256').update(randomBytes(32)).digest('hex');
  if (roomId === 'room-a') {
    db.prepare('INSERT INTO rooms(id, topic, owner_token_hash) VALUES(?, ?, ?)').run(roomId, topic, digest);
  } else {
    db.prepare('INSERT INTO rooms(id, topic, owner_token_hash, expert_count, step_limit) VALUES(?, ?, ?, 2, 3)')
      .run(roomId, topic, digest);
  }
  emit(db, roomId, 'room.state', { state: 'draft' });
}

function createRoster(db, roomId) {
  const isA = roomId === 'room-a';
  db.prepare("UPDATE rooms SET status = 'generating' WHERE id = ?").run(roomId);
  emit(db, roomId, 'room.state', { state: 'generating' });
  const members = [
    ['a-host', 'host', isA ? '许宁' : '范明', '圆桌主持人', '请各方说明判断依据。', '#395974'],
    ['a-ops', 'expert', isA ? '林岚' : '沈夏', '客服运营主管', '愿意用短期试行观察晚间需求。', '#1C7257'],
    ['a-finance', 'expert', isA ? '周衡' : '徐平', '财务经理', '先核算周末延时的排班成本。', '#924638'],
  ];
  if (isA) {
    members.push(
      ['a-cx', 'expert', '唐欣', '客户体验研究员', '先找出晚间等待最久的工单类型。', '#664F97'],
      ['a-schedule', 'expert', '陈舟', '排班主管', '试行前需要确定谁来接晚班。', '#80601B'],
    );
  }
  const guests = members.map(([guestId, role, name, title, stance, color]) => {
    db.prepare(`INSERT INTO guests(room_id, id, role, name, title, stance, color)
                VALUES (?, ?, ?, ?, ?, ?, ?)`).run(roomId, guestId, role, name, title, stance, color);
    return { guestId, role, name, title, stance, color, state: 'idle', focus: null };
  });
  db.prepare("UPDATE rooms SET status = 'awaiting_confirmation' WHERE id = ?").run(roomId);
  emit(db, roomId, 'roster.ready', { guests });
}

// The guarded state change and unique event are the persistence side of owner confirmation.
function startRoom(db, roomId) {
  const existing = db.prepare("SELECT seq FROM events WHERE room_id = ? AND type = 'room.started'").get(roomId);
  if (existing) return existing.seq;
  const claim = db.prepare("UPDATE rooms SET status = 'live' WHERE id = ? AND status = 'awaiting_confirmation'")
    .run(roomId);
  assert.equal(claim.changes, 1, 'start requires awaiting_confirmation');
  return emit(db, roomId, 'room.started', { startSeq: cursor(db, roomId) + 1 });
}

function setGuestState(db, roomId, guestId, state, focus) {
  db.prepare('UPDATE guests SET state = ?, focus = ? WHERE room_id = ? AND id = ?')
    .run(state, focus, roomId, guestId);
  emit(db, roomId, 'guest.state', { guestId, state, focus });
}

function publishDisagreement(db, roomId, insightId, text, speechIds) {
  appendInsight(db, roomId, { kind: 'disagreement', text, sourceIds: speechIds }, insightId);
}

function seed(db, roomId, words) {
  transaction(db, () => {
    createRoom(db, roomId);
    assert.throws(() => startRoom(db, roomId), /requires awaiting_confirmation/);
    createRoster(db, roomId);
    assert.equal(startRoom(db, roomId), 4);
    assert.equal(startRoom(db, roomId), 4);
    for (const [index, guestId] of ['a-ops', 'a-finance'].entries()) {
      const focus = index === 0 ? '服务时段' : '延时两小时的排班成本';
      setGuestState(db, roomId, guestId, 'ready', focus);
      setGuestState(db, roomId, guestId, 'speaking', focus);
      publishSpeech(db, roomId, { id: 'a-s' + (index + 1), speakerId: guestId, text: words[index] });
      setGuestState(db, roomId, guestId, 'finished', null);
    }
    const disagreement = roomId === 'room-a'
      ? '双方对是否连续两周把周六人工客服延长到晚上八点意见不同。'
      : '双方对是否周日上午增加人工坐席意见不同。';
    publishDisagreement(db, roomId, 'a-i1', disagreement, ['a-s1', 'a-s2']);
  });
}

function resolveOriginals(snapshot) {
  return snapshot.insights[0].citations.map(({ speechId }) => {
    const speech = snapshot.speeches.find(row => row.speechId === speechId);
    const guest = snapshot.guests.find(row => row.guestId === speech.guestId);
    return { name: guest.name, text: speech.text };
  });
}

function checkConstraints(db) {
  transaction(db, () => {
    publishSpeech(db, 'room-b', { id: 'b-only-s', speakerId: 'a-ops', text: '我支持周日上午增加人工坐席。' });
    publishDisagreement(db, 'room-b', 'b-only-i', '两位对是否周日上午增加人工坐席有分歧。', ['b-only-s', 'a-s2']);
    assert.ok(db.prepare('SELECT 1 FROM insights WHERE room_id = ? AND id = ?').get('room-b', 'b-only-i'));
  });
  const insert = db.prepare('INSERT INTO citations(room_id, insight_id, speech_id, position) VALUES(?, ?, ?, 3)');
  // A and B share a-i1 / a-s1 / a-s2. Only B has these two additional IDs.
  assert.throws(() => insert.run('room-a', 'a-i1', 'b-only-s'), /FOREIGN KEY constraint failed/);
  assert.throws(() => insert.run('room-a', 'b-only-i', 'a-s1'), /FOREIGN KEY constraint failed/);
  assert.equal(db.prepare("SELECT count(*) AS n FROM citations WHERE room_id = 'room-a'").get().n, 2);

  // A candidate with no speech.published event can never become a persistent citation target.
  assert.throws(() => transaction(db, () => {
    db.prepare("INSERT INTO published_speeches(room_id, id, guest_id, text, seq) VALUES('room-a', 'draft', 'a-ops', '候选', 1)").run();
    insert.run('room-a', 'a-i1', 'draft');
  }), /FOREIGN KEY constraint failed/);
  // New evidence cannot be backdated into an earlier insight.
  assert.throws(() => insert.run('room-b', 'a-i1', 'b-only-s'), /citation must refer to an earlier speech/);
  assert.throws(() => db.prepare("UPDATE published_speeches SET text = '改写' WHERE room_id = 'room-a' AND id = 'a-s1'").run(),
    /published words are immutable/);
  assert.throws(() => db.prepare(`INSERT OR REPLACE INTO published_speeches(room_id, id, guest_id, text, seq)
      VALUES('room-a', 'a-s1', 'a-ops', '偷偷替换', 7)`).run(), /published words are immutable/);
  const event = db.prepare("INSERT INTO events(room_id, seq, type, payload_json) VALUES('room-a', ?, ?, ?)");
  const payload = JSON.stringify({ roomId: 'room-a', startSeq: 14 });
  assert.throws(() => event.run(14, 'room.started', payload), /UNIQUE constraint failed/);
  assert.throws(() => event.run(15, 'room.state', payload), /next room event sequence/);
  assert.throws(() => event.run(14, 'room.state', '{"roomId":"room-b"}'), /CHECK constraint failed/);
  assert.equal(cursor(db, 'room-a'), 13);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
}

const temp = mkdtempSync(join(tmpdir(), 'panel-contract-'));
const filename = join(temp, 'contract.sqlite');
const active = [];
function connect(readOnly = false) {
  const db = openDatabase(filename, { readOnly });
  assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
  active.push(db);
  return db;
}

try {
  const writer = connect();
  initializeSchema(writer);
  initializeSchema(writer);
  seed(writer, 'room-a', aWords);
  seed(writer, 'room-b', bWords);
  checkConstraints(writer);
  console.log('PASS  空库初始化可重跑；同房引用成功；跨房发言和跨房洞察均被 FOREIGN KEY 拒绝。');
  console.log('PASS  未播候选事务回滚；开播记录唯一；事件序号、payload.roomId 受约束。');
  active.pop().close();

  const viewerA = connect(true);
  const secondViewer = connect(true);
  const first = readSnapshot(viewerA, 'room-a');
  assert.equal(first.cursor, 13);
  assert.equal(first.state, 'live');
  assert.equal(first.expertCount, 4);
  assert.equal(first.stepLimit, 6);
  assert.equal(first.guests.filter(g => g.role === 'expert').length, 4);
  assert.equal(first.startSeq, 4);
  assert.deepEqual(resolveOriginals(first), [
    { name: '林岚', text: aWords[0] }, { name: '周衡', text: aWords[1] },
  ]);
  assert.deepEqual(readSnapshot(secondViewer, 'room-a'), first);
  assert.deepEqual(resolveOriginals(readSnapshot(secondViewer, 'room-b')).map(row => row.text), bWords);
  assert.throws(() => secondViewer.prepare("UPDATE rooms SET step_limit = 5 WHERE id = 'room-a'").run(), /readonly/i);
  console.log('PASS  重开数据库，两位只读观众从 A 场游标 13 定位到两位 A 嘉宾的原话。');

  if (snapshotFile) writeFileSync(snapshotFile, JSON.stringify(first, null, 2) + '\n');

  const reopenedWriter = connect();
  const summary = '运营建议试行两周，财务希望先核算两小时晚班的成本。双方尚未商定开始日期。';
  transaction(reopenedWriter, () => {
    reopenedWriter.prepare("UPDATE rooms SET status = 'ended', summary = ? WHERE id = ?").run(summary, 'room-a');
    emit(reopenedWriter, 'room-a', 'room.ended', { summary });
  });
  const replay = replayEvents(viewerA, 'room-a', first.cursor);
  assert.deepEqual(replay, [{ id: 14, event: 'room.ended', data: { roomId: 'room-a', summary } }]);
  const refreshed = readSnapshot(secondViewer, 'room-a');
  assert.equal(refreshed.state, 'ended');
  assert.equal(refreshed.summary, summary);
  assert.equal(refreshed.startSeq, 4);
  assert.equal(refreshed.cursor, 14);
  console.log('PASS  两连接均开启外键；第二观众写入失败；按 A 游标续读只得到本场序号 14 的自然语言总结。');
} finally {
  for (const db of active.reverse()) db.close();
  rmSync(temp, { recursive: true, force: true });
}
