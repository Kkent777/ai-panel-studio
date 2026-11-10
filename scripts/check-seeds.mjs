import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../db/connection.mjs';

const seeds = JSON.parse(readFileSync(new URL('../content/seeds/rooms.json', import.meta.url), 'utf8'));
assert.ok(seeds.length >= 5);
assert.equal(new Set(seeds.map(s => s.id)).size, seeds.length);
assert.equal(seeds[0].id, 'demo-weekend-support');
const temp = mkdtempSync(join(tmpdir(), 'panel-seed-check-'));

function run(script, filename, conflictId) {
  const path = fileURLToPath(new URL(`../db/${script}.mjs`, import.meta.url));
  const result = spawnSync(process.execPath, [path, filename], { encoding: 'utf8' });
  if (result.error) throw result.error;
  assert.equal(result.status, conflictId ? 1 : 0, result.stderr);
  if (conflictId) assert.ok(result.stderr.includes(`Seed conflict for ${conflictId}`), result.stderr);
  return result.stdout;
}

function withDb(filename, readOnly, check) {
  const db = openDatabase(filename, { readOnly });
  try {
    return check(db);
  } finally {
    db.close();
  }
}

function addOrdinaryRoom(db, id) {
  db.prepare('INSERT INTO rooms(id, topic, owner_token_hash) VALUES (?, ?, ?)').run(id, '另一个真实房间', 'a'.repeat(64));
  db.prepare("INSERT INTO events VALUES (?, 1, 'room.state', ?)").run(id, JSON.stringify({ roomId: id, state: 'draft' }));
}

function verifyScenario(db, seed) {
  const { id, topic, guests, ...brief } = seed;
  const row = db.prepare('SELECT * FROM rooms WHERE id = ?').get(id);
  assert.equal(row.topic, topic);
  assert.equal(row.status, 'awaiting_confirmation');
  assert.equal(row.step_limit, 6);
  assert.equal(row.summary, null);
  assert.equal(row.failure_phase, null);
  assert.equal(row.failure_message, null);
  assert.deepEqual(JSON.parse(row.checkpoint_json), {});
  assert.match(row.owner_token_hash, /^[a-f0-9]{64}$/);
  const events = db.prepare('SELECT seq, type, payload_json FROM events WHERE room_id = ? ORDER BY seq').all(id);
  const roster = guests.map(({ id: guestId, role, name, occupation, title, stance, color }) =>
    ({ guestId, role, name, occupation, title, stance, color, state: 'idle', focus: null }));
  assert.deepEqual(events.map(e => [e.seq, e.type, JSON.parse(e.payload_json)]), [
    [1, 'room.state', { roomId: id, state: 'draft' }],
    [2, 'room.state', { roomId: id, state: 'generating' }],
    [3, 'roster.ready', { roomId: id, guests: roster }],
  ]);

  const profiles = db.prepare(`SELECT g.id, g.role, g.name, g.title, g.stance, g.color, g.state, g.focus,
      p.occupation, p.change_condition AS changeCondition FROM guests g
      LEFT JOIN seed_guest_profiles p ON p.room_id = g.room_id AND p.guest_id = g.id
      WHERE g.room_id = ? ORDER BY p.position`).all(id);
  const distinctColors = new Set(profiles.map(g => g.color.toLowerCase()));
  assert.equal(distinctColors.size, profiles.length);
  assert.equal(profiles.filter(g => g.role === 'host').length, 1);
  assert.equal(profiles.filter(g => g.role === 'expert').length, row.expert_count);
  assert.ok(row.expert_count >= 2 && row.expert_count <= 6);
  assert.deepEqual(profiles.map(g => ({ ...g })), guests.map(g => ({ ...g, state: 'idle', focus: null })));
  for (const { occupation, changeCondition } of profiles) assert.ok(occupation.trim() && changeCondition.trim());

  const stored = JSON.parse(db.prepare('SELECT brief_json FROM seed_scenarios WHERE room_id = ?').get(id).brief_json);
  assert.deepEqual(stored, brief);
  for (const key of ['fictionNotice', 'decisionMaker', 'hostQuestion']) assert.ok(stored[key].trim());
  for (const key of ['options', 'constraints', 'stakeholders']) {
    assert.ok(stored[key].length >= (key === 'options' ? 2 : 1) && stored[key].every(v => v.trim()));
  }
  for (const { claim, title, url } of stored.sources) {
    assert.ok(claim.trim() && title.trim() && ['https:', 'http:'].includes(new URL(url).protocol));
  }
  return row.owner_token_hash;
}

try {
  const filename = join(temp, 'rooms.sqlite');
  run('init', filename);
  const ordinaryId = 'ordinary-room';
  const ordinary = withDb(filename, false, db => {
    assert.equal(db.prepare('SELECT count(*) AS n FROM rooms').get().n, 0);
    addOrdinaryRoom(db, ordinaryId);
    return db.prepare('SELECT * FROM rooms WHERE id = ?').get(ordinaryId);
  });
  assert.equal(run('seed', filename).trim(), `Imported ${seeds.length} scenarios; 0 already present.`);
  const hashes = withDb(filename, true, db => {
    assert.equal(db.prepare('SELECT count(*) AS n FROM rooms').get().n, 6);
    const hashes = seeds.map(s => verifyScenario(db, s));
    assert.equal(new Set(hashes).size, seeds.length);
    for (const table of ['published_speeches', 'insights', 'citations']) {
      assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, 0);
    }
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    return hashes;
  });
  console.log(`PASS  ${seeds.length} 场样例待确认。公开阵容和各场三条事件一致，职业、改变判断的条件及来源可读回。`);

  const first = seeds[0].id;
  withDb(filename, false, db => {
    db.exec('BEGIN IMMEDIATE');
    db.prepare("UPDATE rooms SET status = 'live' WHERE id = ?").run(first);
    db.prepare("INSERT INTO events VALUES (?, 4, 'room.started', ?)").run(first, JSON.stringify({ roomId: first, startSeq: 4 }));
    db.exec('COMMIT');
  });
  assert.equal(run('seed', filename).trim(), `Imported 0 scenarios; ${seeds.length} already present.`);
  withDb(filename, true, db => {
    assert.equal(db.prepare('SELECT status FROM rooms WHERE id = ?').get(first).status, 'live');
    assert.equal(db.prepare('SELECT count(*) AS n FROM events WHERE room_id = ?').get(first).n, 4);
    assert.deepEqual(seeds.map(s => db.prepare('SELECT owner_token_hash AS hash FROM rooms WHERE id = ?').get(s.id).hash), hashes);
    assert.deepEqual(db.prepare('SELECT * FROM rooms WHERE id = ?').get(ordinaryId), ordinary);
    assert.equal(db.prepare('SELECT count(*) AS n FROM events WHERE room_id = ?').get(ordinaryId).n, 1);
    assert.equal(db.prepare('SELECT * FROM seed_scenarios WHERE room_id = ?').get(ordinaryId), undefined);
  });
  console.log('PASS  重跑新增零场，已开播房间仍在直播，原有凭证、游标和非样例房间均保留。');

  withDb(filename, false, db => {
    db.prepare("UPDATE seed_scenarios SET brief_json = json_set(brief_json, '$.decisionMaker', '本地修订') WHERE room_id = ?").run(first);
  });
  run('seed', filename, first);
  withDb(filename, true, db => {
    assert.equal(db.prepare("SELECT json_extract(brief_json, '$.decisionMaker') AS value FROM seed_scenarios WHERE room_id = ?").get(first).value,
      '本地修订');
  });

  const conflictFile = join(temp, 'conflict.sqlite');
  const last = seeds.at(-1).id;
  run('init', conflictFile);
  withDb(conflictFile, false, db => addOrdinaryRoom(db, last));
  run('seed', conflictFile, last);
  withDb(conflictFile, true, db => {
    assert.deepEqual(db.prepare('SELECT id, topic FROM rooms').all().map(r => [r.id, r.topic]), [[last, '另一个真实房间']]);
    assert.equal(db.prepare('SELECT count(*) AS n FROM guests').get().n, 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM events').get().n, 1);
    assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name LIKE 'seed_%'").get().n, 0);
  });
  console.log('PASS  本地修订不会被覆盖；末场与普通房间同名时整批回滚，包括此前写入的场次及补充表。');
} finally {
  rmSync(temp, { recursive: true, force: true });
}
