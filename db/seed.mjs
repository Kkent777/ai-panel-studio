import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { initializeSchema, openDatabase } from './connection.mjs';

const isText = value => typeof value === 'string' && value.trim().length > 0 && !value.includes('\0');
const isTextList = (value, min) => Array.isArray(value) && value.length >= min && value.every(isText);

function scenarioBrief({ fictionNotice, decisionMaker, options, constraints, stakeholders, hostQuestion, sources }) {
  return { fictionNotice, decisionMaker, options, constraints, stakeholders, hostQuestion, sources };
}

function checkSeed(seed) {
  const { id, topic, fictionNotice, decisionMaker, options, constraints, stakeholders, hostQuestion, sources, guests } = seed;
  if (!isText(id) || !id.startsWith('demo-') || ![topic, fictionNotice, decisionMaker, hostQuestion].every(isText)
      || !isTextList(options, 2) || !isTextList(constraints, 1) || !isTextList(stakeholders, 1)) {
    throw new Error(`Invalid scenario: ${id}`);
  }
  if (!Array.isArray(sources) || !sources.every(({ claim, title, url }) =>
    [claim, title, url].every(isText) && URL.canParse(url) && ['https:', 'http:'].includes(new URL(url).protocol))) {
    throw new Error(`Invalid sources: ${id}`);
  }
  if (!Array.isArray(guests) || guests.length < 3 || guests.length > 7
      || guests.filter(g => g.role === 'host').length !== 1
      || guests.some(g => !['host', 'expert'].includes(g.role) || !/^#[0-9a-f]{6}$/i.test(g.color)
        || ![g.id, g.name, g.title, g.occupation, g.stance, g.changeCondition].every(isText))
      || new Set(guests.map(g => g.color.toLowerCase())).size !== guests.length
      || new Set(guests.map(g => g.id)).size !== guests.length) {
    throw new Error(`Invalid roster: ${id}`);
  }
}

function insertSeed(db, seed, brief) {
  const { id, topic, guests } = seed;
  const ownerHash = createHash('sha256').update(randomBytes(32)).digest('hex');
  db.prepare(`INSERT INTO rooms(id, topic, expert_count, status, owner_token_hash)
              VALUES (?, ?, ?, 'awaiting_confirmation', ?)`).run(id, topic, guests.length - 1, ownerHash);
  db.prepare('INSERT INTO seed_scenarios(room_id, brief_json) VALUES (?, ?)').run(id, JSON.stringify(brief));
  const member = db.prepare('INSERT INTO guests(room_id, id, role, name, occupation, title, stance, color) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  const profile = db.prepare(`INSERT INTO seed_guest_profiles(room_id, guest_id, position, occupation, change_condition)
                              VALUES (?, ?, ?, ?, ?)`);
  const publicGuests = guests.map(({ id: guestId, role, name, title, stance, color, occupation, changeCondition }, index) => {
    member.run(id, guestId, role, name, occupation, title, stance, color);
    profile.run(id, guestId, index + 1, occupation, changeCondition);
    return { guestId, role, name, occupation, title, stance, color, state: 'idle', focus: null };
  });
  const event = db.prepare('INSERT INTO events(room_id, seq, type, payload_json) VALUES (?, ?, ?, ?)');
  event.run(id, 1, 'room.state', JSON.stringify({ roomId: id, state: 'draft' }));
  event.run(id, 2, 'room.state', JSON.stringify({ roomId: id, state: 'generating' }));
  event.run(id, 3, 'roster.ready', JSON.stringify({ roomId: id, guests: publicGuests }));
}

function importSeeds(db, seeds) {
  if (!Array.isArray(seeds) || !seeds.length || new Set(seeds.map(s => s.id)).size !== seeds.length) {
    throw new Error('Expected an array of scenarios with distinct IDs');
  }
  seeds.forEach(checkSeed);
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(readFileSync(new URL('./seed-schema.sql', import.meta.url), 'utf8'));
    const findRoom = db.prepare(`SELECT r.topic, r.expert_count, s.brief_json FROM rooms r
                                 LEFT JOIN seed_scenarios s ON s.room_id = r.id WHERE r.id = ?`);
    const findGuests = db.prepare(`SELECT g.id, g.role, g.name, g.title, g.stance, g.color, p.occupation,
        p.change_condition AS changeCondition FROM guests g
        LEFT JOIN seed_guest_profiles p ON p.room_id = g.room_id AND p.guest_id = g.id
        WHERE g.room_id = ? ORDER BY p.position`);
    let added = 0;
    for (const seed of seeds) {
      const brief = scenarioBrief(seed);
      const row = findRoom.get(seed.id);
      if (!row) {
        insertSeed(db, seed, brief);
        added++;
        continue;
      }
      // Compare authored content only. Owner credentials and live progress belong to this database.
      if (!row.brief_json || row.topic !== seed.topic || row.expert_count !== seed.guests.length - 1
          || !isDeepStrictEqual(JSON.parse(row.brief_json), brief)
          || !isDeepStrictEqual(findGuests.all(seed.id).map(g => ({ ...g })), seed.guests)) {
        throw new Error(`Seed conflict for ${seed.id}; no scenarios imported`);
      }
    }
    db.exec('COMMIT');
    return added;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

const [filename, ...extra] = process.argv.slice(2);
if (!filename || extra.length) {
  console.error('Usage: node db/seed.mjs <database-file>');
  process.exitCode = 1;
} else {
  const seeds = JSON.parse(readFileSync(new URL('../content/seeds/rooms.json', import.meta.url), 'utf8'));
  const db = openDatabase(filename);
  try {
    initializeSchema(db);
    const added = importSeeds(db, seeds);
    console.log(`Imported ${added} scenarios; ${seeds.length - added} already present.`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  } finally {
    db.close();
  }
}
