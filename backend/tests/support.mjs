import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach } from 'vitest';
import { initializeSchema, openDatabase } from '../../db/connection.mjs';
import { cursor, emit, insertGuest, publishSpeech, transaction } from '../store.mjs';

const scenarios = JSON.parse(readFileSync(new URL('../../content/seeds/rooms.json', import.meta.url), 'utf8'));
const weekend = scenarios.find(scenario => scenario.id === 'demo-weekend-support');

// The model produces proposals only. The application owns all decisions and SQLite writes.
function scriptedGemini(guests) {
  const proposals = {
    roster: guests,
    opening: { id: 'opening', speakerId: 'host', text: '周末的第一条求助由谁接？' },
    candidates: [],
    insights: [],
    hostFollowUp: null,
    summary: '双方同意先回复求助，处理时限仍待确认。',
  };
  const calls = { roster: [], opening: [], discussion: [], summary: [] };
  async function answer(phase, input, proposal) {
    calls[phase].push(structuredClone(input));
    return typeof proposal === 'function' ? proposal(input) : structuredClone(proposal);
  }
  return {
    proposals,
    calls,
    generateRoster: input => answer('roster', input, proposals.roster),
    open: input => answer('opening', input, proposals.opening),
    discuss: input => answer('discussion', input, {
      candidates: proposals.candidates, insights: proposals.insights, hostFollowUp: proposals.hostFollowUp,
    }),
    summarize: input => answer('summary', input, proposals.summary),
  };
}

export function useEngineFixture() {
  let fixture;
  let directory;
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'roundtable-red-'));
    const filename = join(directory, 'room.sqlite');
    const db = openDatabase(filename);
    const guests = structuredClone(weekend.guests);
    fixture = { db, filename, guests, model: scriptedGemini(guests) };
    initializeSchema(db);

    // Direct arrangement permits incomplete persisted rosters that generation should have rejected.
    fixture.room = ({
      roomId = 'A', status = 'live', expertCount = 4, topic = weekend.topic,
      guests: members = ['draft', 'generating'].includes(status) ? [] : guests,
    } = {}) => transaction(db, () => {
      db.prepare('INSERT INTO rooms(id, topic, expert_count, owner_token_hash, status) VALUES(?, ?, ?, ?, ?)')
        .run(roomId, topic, expertCount, '0'.repeat(64), status);
      emit(db, roomId, 'room.state', { state: 'draft' });
      if (status !== 'draft') emit(db, roomId, 'room.state', { state: 'generating' });
      const roster = members.map(member => insertGuest(db, roomId, member));
      if (status === 'awaiting_confirmation' || status === 'live') emit(db, roomId, 'roster.ready', { guests: roster });
      if (status === 'live') emit(db, roomId, 'room.started', { startSeq: cursor(db, roomId) + 1 });
      return roomId;
    });
    fixture.addSpeech = (roomId, turn) => transaction(db, () => publishSpeech(db, roomId, turn));
  });
  afterEach(() => {
    try {
      fixture?.db.close();
    } finally {
      if (directory) rmSync(directory, { recursive: true, force: true });
      fixture = undefined;
      directory = undefined;
    }
  });
  return () => fixture;
}
