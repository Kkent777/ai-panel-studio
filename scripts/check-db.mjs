// Rehearse the storage contract on a fresh file. This is fixture code, not the HTTP service.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initializeSchema, openDatabase } from '../db/connection.mjs';

const args = process.argv.slice(2);
if (args.length && (args.length !== 2 || args[0] !== '--snapshot-out' || !args[1])) {
  throw new Error('Usage: node scripts/check-db.mjs [--snapshot-out FILE]');
}
const snapshotFile = args[1];
const topic = '周末客服是否应该延长人工服务时间？';
const aWords = [
  '我建议把周六人工客服延长到晚上八点，先试两周。',
  '我主张周六仍在六点结束，先核算延时两小时的排班成本。',
];
const bWords = [
  '我们在周日上午积压的工单最多，我建议把这段时间作为试点。',
  '周日上午排班尚有空缺，我建议先从预约回拨开始。',
];

function transaction(db, begin, action) {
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

function cursor(db, roomId) {
  return db.prepare('SELECT COALESCE(MAX(seq), 0) AS n FROM events WHERE room_id = ?')
    .get(roomId).n;
}

function emit(db, roomId, type, fields) {
  assert.ok(db.isTransaction, 'allocate sequence under the write transaction');
  const seq = cursor(db, roomId) + 1;
  db.prepare('INSERT INTO events(room_id, seq, type, payload_json) VALUES(?, ?, ?, ?)')
    .run(roomId, seq, type, JSON.stringify({ roomId, ...fields }));
  return seq;
}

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

function publishSpeech(db, roomId, speechId, guestId, text) {
  const seq = cursor(db, roomId) + 1;
  db.prepare('INSERT INTO published_speeches(room_id, id, guest_id, text, seq) VALUES(?, ?, ?, ?, ?)')
    .run(roomId, speechId, guestId, text, seq);
  emit(db, roomId, 'speech.published', { speech: { speechId, guestId, text, seq } });
}

function publishDisagreement(db, roomId, insightId, text, speechIds) {
  const seq = cursor(db, roomId) + 1;
  db.prepare('INSERT INTO insights(room_id, id, kind, text, seq) VALUES(?, ?, ?, ?, ?)')
    .run(roomId, insightId, 'disagreement', text, seq);
  const cite = db.prepare('INSERT INTO citations(room_id, insight_id, speech_id, position) VALUES(?, ?, ?, ?)');
  speechIds.forEach((speechId, index) => cite.run(roomId, insightId, speechId, index + 1));
  const supporters = db.prepare(`SELECT COUNT(DISTINCT s.guest_id) AS n FROM citations c
      JOIN published_speeches s ON s.room_id = c.room_id AND s.id = c.speech_id
      WHERE c.room_id = ? AND c.insight_id = ? AND s.seq < ?`).get(roomId, insightId, seq);
  assert.ok(supporters.n >= 2, 'disagreement requires earlier words from two different guests');
  const citations = speechIds.map(speechId => ({ speechId }));
  emit(db, roomId, 'insight.published', { insight: { insightId, kind: 'disagreement', text, citations, seq } });
}

function seed(db, roomId, words) {
  transaction(db, 'BEGIN IMMEDIATE', () => {
    createRoom(db, roomId);
    assert.throws(() => startRoom(db, roomId), /requires awaiting_confirmation/);
    createRoster(db, roomId);
    assert.equal(startRoom(db, roomId), 4);
    assert.equal(startRoom(db, roomId), 4);
    for (const [index, guestId] of ['a-ops', 'a-finance'].entries()) {
      const focus = index === 0 ? '服务时段' : '延时两小时的排班成本';
      setGuestState(db, roomId, guestId, 'ready', focus);
      setGuestState(db, roomId, guestId, 'speaking', focus);
      publishSpeech(db, roomId, 'a-s' + (index + 1), guestId, words[index]);
      setGuestState(db, roomId, guestId, 'finished', null);
    }
    const disagreement = roomId === 'room-a'
      ? '周六人工服务应先试行延长到八点，还是维持六点结束并先核算排班成本，运营与财务意见不同。'
      : '周日上午是直接增加人工坐席，还是先用预约回拨验证需求？';
    publishDisagreement(db, roomId, 'a-i1', disagreement, ['a-s1', 'a-s2']);
  });
}

// Run all reads inside one snapshot, including the high-water mark.
function readSnapshot(db, roomId) {
  return transaction(db, 'BEGIN', () => {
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
  transaction(db, 'BEGIN IMMEDIATE', () => {
    publishSpeech(db, 'room-b', 'b-only-s', 'a-ops', '我可以先收集回拨预约。');
    publishDisagreement(db, 'room-b', 'b-only-i', '现有人手能否接单？', ['b-only-s', 'a-s2']);
  });
  const insert = db.prepare('INSERT INTO citations(room_id, insight_id, speech_id, position) VALUES(?, ?, ?, 3)');
  // A and B share a-i1 / a-s1 / a-s2. Only B has these two additional IDs.
  assert.throws(() => insert.run('room-a', 'a-i1', 'b-only-s'), /FOREIGN KEY constraint failed/);
  assert.throws(() => insert.run('room-a', 'b-only-i', 'a-s1'), /FOREIGN KEY constraint failed/);
  assert.equal(db.prepare("SELECT count(*) AS n FROM citations WHERE room_id = 'room-a'").get().n, 2);

  // A candidate with no speech.published event can never become a persistent citation target.
  assert.throws(() => transaction(db, 'BEGIN IMMEDIATE', () => {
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
  transaction(reopenedWriter, 'BEGIN IMMEDIATE', () => {
    reopenedWriter.prepare("UPDATE rooms SET status = 'ended', summary = ? WHERE id = ?").run(summary, 'room-a');
    emit(reopenedWriter, 'room-a', 'room.ended', { summary });
  });
  const replay = viewerA.prepare(`SELECT seq, type, payload_json FROM events
      WHERE room_id = ? AND seq > ? ORDER BY seq`).all('room-a', first.cursor);
  assert.deepEqual(replay.map(row => [row.seq, row.type, JSON.parse(row.payload_json)]),
    [[14, 'room.ended', { roomId: 'room-a', summary }]]);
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
