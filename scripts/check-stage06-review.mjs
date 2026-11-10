// Offline integrity check. The editor judges meaning; this checks the public evidence behind each verdict.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const directory = process.argv[2] || fileURLToPath(new URL('../docs/stage-06/', import.meta.url));
const load = name => JSON.parse(readFileSync(join(directory, name), 'utf8'));
const room = load('gemini-room.json');
const review = load('gemini-review.json');
const hasText = value => typeof value === 'string' && Boolean(value.trim());
assert.ok(hasText(room.roomId) && room.roomId === review.roomId, 'Review must use the same room');
assert.ok(Array.isArray(review.findings), 'Expected an array of findings');

const guests = new Set(room.guests.map(guest => guest.guestId));
const speeches = new Map();
const versions = new Set();
let previousSeq = 0;
for (const speech of room.speeches) {
  assert.ok(hasText(speech.speechId) && !speeches.has(speech.speechId) && guests.has(speech.guestId));
  assert.ok(Number.isSafeInteger(speech.seq) && speech.seq > previousSeq && hasText(speech.text), 'Invalid transcript order or text');
  assert.ok(speech.roomId === undefined || speech.roomId === room.roomId, 'Cross-room speech');
  speeches.set(speech.speechId, speech);
  versions.add(speech.seq);
  previousSeq = speech.seq;
}

const targets = new Map();
const versioned = Object.hasOwn(room, 'insightHistory');
const publications = versioned ? room.insightHistory : room.insights;
assert.ok(Array.isArray(publications), 'Expected published insights in event order');
const latest = new Map();
let lastPublication = 0;
for (const insight of publications) {
  assert.ok(hasText(insight.insightId) && insight.insightId !== 'room.ended');
  const key = versioned ? `${insight.insightId}@${insight.seq}` : insight.insightId;
  assert.ok(!targets.has(key) && insight.seq > lastPublication, 'Duplicate or out-of-order insight publication');
  lastPublication = insight.seq;
  latest.set(insight.insightId, insight);
  assert.ok(insight.roomId === undefined || insight.roomId === room.roomId, 'Cross-room insight');
  assert.ok(Number.isSafeInteger(insight.seq) && insight.seq > 0 && !versions.has(insight.seq) && hasText(insight.text));
  versions.add(insight.seq);
  const ids = insight.citations.map(citation => citation.speechId);
  const authors = new Set();
  assert.equal(new Set(ids).size, ids.length, 'Duplicate published citation');
  for (const id of ids) {
    const speech = speeches.get(id);
    assert.ok(speech && speech.seq < insight.seq, 'Published insight cites missing or future words');
    authors.add(speech.guestId);
  }
  assert.ok(authors.size >= 2, 'Published insight needs two distinct speakers');
  targets.set(key, { text: insight.text, seq: insight.seq, sources: new Set(ids) });
}
if (versioned) {
  const snapshot = new Map(room.insights.map(insight => [insight.insightId, insight]));
  assert.equal(snapshot.size, room.insights.length, 'Duplicate insight ID in latest snapshot');
  assert.deepEqual(latest, snapshot, 'Final published version per insight must equal the public snapshot');
}
if (room.state === 'ended') {
  assert.ok(hasText(room.summary), 'Ended room has no public summary');
  targets.set('room.ended', { text: room.summary, seq: Infinity });
} else {
  assert.equal(room.summary, null, 'Unfinished room contains a summary');
}

const covered = new Set();
for (const finding of review.findings) {
  const target = targets.get(finding.target);
  assert.ok(target && hasText(finding.originalProposition) && target.text.includes(finding.originalProposition),
    'Original proposition must occur verbatim in its published target');
  assert.ok(['保留', '改写', '待澄清'].includes(finding.decision));
  assert.ok(['共识', '分歧', '待澄清'].includes(finding.label));
  assert.ok(hasText(finding.proposition) && hasText(finding.rationale));
  assert.ok(Array.isArray(finding.sourceIds) && Array.isArray(finding.quotes));
  assert.equal(finding.sourceIds.length, finding.quotes.length, 'Each source needs its own quotation');
  // When nobody proposed an action in the summary, there is no quotation to attach.
  if (!finding.sourceIds.length) {
    assert.equal(finding.label, '待澄清');
    assert.equal(finding.decision, '待澄清');
  }
  let lastSource = 0;
  const authors = new Set();
  for (const [index, id] of finding.sourceIds.entries()) {
    const speech = speeches.get(id);
    const quote = finding.quotes[index];
    if (finding.decision === '保留' && target.sources) {
      assert.ok(target.sources.has(id), 'Retained insight must be verified against its published citations');
    }
    assert.ok(speech && speech.seq > lastSource && speech.seq < target.seq, 'Sources must precede their target in transcript order');
    assert.ok(hasText(quote) && speech.text.includes(quote), 'Quotation differs from the cited speech: ' + id);
    lastSource = speech.seq;
    authors.add(speech.guestId);
  }
  if (finding.label !== '待澄清') assert.ok(authors.size >= 2, 'A consensus or disagreement needs two distinct speakers');
  covered.add(finding.target);
}
assert.deepEqual(covered, new Set(targets.keys()), 'Review must cover every published insight and the public summary');
console.log(room.state === 'ended' ? 'PASS' : 'INCOMPLETE', '公开材料核对', {
  state: room.state, speeches: speeches.size, insights: room.insights.length, publications: publications.length,
  summary: room.state === 'ended', findings: review.findings.length,
});
