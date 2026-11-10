// The checker compares labels and references. An editor still reads the proposition and rationale.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const readJson = path => JSON.parse(readFileSync(path, 'utf8'));
const load = file => readJson(new URL('../' + file, import.meta.url));
const short = load('content/fixtures/weekend-short.json');
const long = load('content/fixtures/weekend-long.json');
const log = load('content/reviews/weekend.json');
const cases = {
  short,
  long,
  challenge: { ...short, candidateSummary: log.candidateSummary, expected: log.expectedChallenge },
};

function reviewInput(name) {
  const { roomId, notice, turns, candidateSummary } = cases[name];
  return { roomId, notice, turns, ...(candidateSummary && { candidateSummary }) };
}

function checkReview(actual, fixture) {
  assert.equal(actual.roomId, fixture.roomId);
  for (const row of actual.findings) {
    assert.ok(row.proposition.trim() && row.rationale.trim(), 'Empty editorial finding');
    assert.ok(row.sourceIds.length && row.sourceIds.length === row.quotes.length);
    for (const [index, id] of row.sourceIds.entries()) {
      const turn = fixture.turns.find(turn => turn.id === id);
      const quote = row.quotes[index];
      assert.ok(turn && quote.trim() && turn.text.includes(quote), 'Untraceable quotation at ' + id);
    }
  }
  const signatures = rows => rows.map(row => [row.label, ...row.sourceIds].join('/')).sort();
  assert.deepEqual(signatures(actual.findings), signatures(fixture.expected),
    'Finding count, label or source IDs differ from the answer key');
}

const [mode, name, file, ...extra] = process.argv.slice(2);
if (mode === '--input' && Object.hasOwn(cases, name) && !file) {
  console.log(JSON.stringify(reviewInput(name), null, 2));
} else if (mode === '--check-output' && Object.hasOwn(cases, name) && file && !extra.length) {
  checkReview(readJson(file), cases[name]);
  console.log('PASS  标签、来源和引文。命题含义及理由请与金标逐行对读。');
} else if (mode) {
  console.error('Usage: node scripts/check-editor.mjs [--input CASE | --check-output CASE FILE]');
  process.exitCode = 1;
} else {
  const skill = readFileSync(new URL('../.agents/skills/roundtable-editor/SKILL.md', import.meta.url));
  assert.equal(createHash('sha256').update(skill).digest('hex'), log.skillSha256,
    'Skill changed since the recorded trials. Run fresh blind reviews.');
  assert.deepEqual(short.turns.map(t => t.id), ['T12', 'T13']);
  assert.deepEqual(long.turns.map(t => t.id), ['T12', 'T13', 'T14', 'T15']);
  assert.deepEqual(long.turns.slice(0, short.turns.length), short.turns);
  assert.deepEqual(long.expected[0], short.expected[0]);
  const roster = load('content/seeds/rooms.json').find(room => room.id === long.roomId).guests;
  for (const turn of long.turns) {
    assert.ok(roster.some(guest => guest.id === turn.speakerId), 'Unknown speaker ' + turn.speakerId);
  }
  for (const [key, fixture] of Object.entries(cases)) {
    checkReview(log.final[key], fixture);
    console.log('PASS  ' + key + ' 标签、来源 ID 与逐字引文');
  }
}
