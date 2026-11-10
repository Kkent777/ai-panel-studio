import { randomUUID } from 'node:crypto';
import { callModel } from './gateway.mjs';
import { invalidInsightSource, updateRoomInsights } from './insights.mjs';
import { supersedingSpeech } from './stance-evidence.mjs';
import { cursor, emit, publishSpeech, readSnapshot, transaction } from './store.mjs';

const focusByIntent = {
  opening: '引出本场议题', follow_up: '追问尚未说明的条件',
  jump_in: '回答现场问题', supplement: '补充已有发言', rebut: '回应不同意见',
};

function classifyCandidate(candidate, guests, transcript, topic) {
  const guest = guests.find(item => item.guestId === candidate.speakerId);
  if (guest?.role !== 'expert') return 'invalid';
  if (candidate.intent === 'silent') return 'silent';
  if (!candidate.replyTo && candidate.intent !== 'jump_in') return 'invalid';
  if (candidate.replyTo && !transcript.some(s => s.speechId === candidate.replyTo)) return 'invalid';
  const lastIdentical = transcript.findLast(s => s.guestId === candidate.speakerId && s.text === candidate.text);
  if (lastIdentical && !supersedingSpeech(null, [lastIdentical], transcript, topic)) return 'invalid';
  return 'not_selected';
}

// Prefer a response to a visible turn, then the person who has waited longest.
// Candidate order from the model never breaks a tie.
function selectSpeaker(candidates, transcript) {
  const lastTurn = new Map(transcript.map((speech, index) => [speech.guestId, index]));
  const eligible = candidates.filter(c => c.decision === 'not_selected');
  eligible.sort((a, b) => Number(Boolean(b.replyTo)) - Number(Boolean(a.replyTo))
    || (lastTurn.get(a.speakerId) ?? -1) - (lastTurn.get(b.speakerId) ?? -1)
    || a.speakerId.localeCompare(b.speakerId));
  return eligible[0];
}

// Pure decision. No database writes or event delivery occur while comparing offers.
function adjudicateCandidates(proposals, guests, transcript, topic) {
  const candidates = proposals.candidates.map(c => ({
    ...c, decision: classifyCandidate(c, guests, transcript, topic),
  }));
  let selected = selectSpeaker(candidates, transcript);
  if (proposals.hostFollowUp) {
    const host = guests.find(g => g.role === 'host');
    const valid = host?.guestId === proposals.hostFollowUp.speakerId;
    const followUp = { ...proposals.hostFollowUp, intent: 'follow_up', decision: valid ? 'not_selected' : 'invalid' };
    candidates.push(followUp);
    if (!selected && valid) selected = followUp;
  }
  if (!selected && !proposals.insights.length) throw new Error('缺少本房可播回应或主持人追问。');
  return { candidates, selected };
}

function setGuestState(db, roomId, guestId, state, focus) {
  db.prepare('UPDATE guests SET state = ?, focus = ? WHERE room_id = ? AND id = ?').run(state, focus, roomId, guestId);
  emit(db, roomId, 'guest.state', { guestId, state, focus });
}

// The public speech ID is server-assigned. The model's candidate ID stays in SQLite.
function publishSelected(db, roomId, choice) {
  const speechId = randomUUID();
  const focus = focusByIntent[choice.intent];
  setGuestState(db, roomId, choice.speakerId, 'ready', focus);
  setGuestState(db, roomId, choice.speakerId, 'speaking', focus);
  publishSpeech(db, roomId, { id: speechId, speakerId: choice.speakerId, text: choice.text });
  setGuestState(db, roomId, choice.speakerId, 'finished', focus);
  return speechId;
}

function publishSelection(db, roomId, requestCursor, stepNo, candidates, selected) {
  const speechId = selected ? publishSelected(db, roomId, selected) : null;
  const insert = db.prepare(`INSERT INTO model_candidates
    (room_id, request_cursor, step_no, candidate_id, speaker_id, intent, reply_to, text, decision, speech_id)
    VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const c of candidates) {
    insert.run(roomId, requestCursor, stepNo, c.id, c.speakerId, c.intent, c.replyTo ?? null, c.text,
      c === selected ? 'selected' : c.decision, c === selected ? speechId : null);
  }
  return speechId;
}

export function publishHostOpening(db, roomId, proposal) {
  const host = db.prepare("SELECT id FROM guests WHERE room_id = ? AND role = 'host'").get(roomId);
  if (!host || proposal.speakerId !== host.id) throw new Error('开场提案必须来自本房主持人。');
  const opening = { ...proposal, intent: 'opening', decision: 'selected' };
  return publishSelection(db, roomId, cursor(db, roomId), 0, [opening], opening);
}

export async function runDiscussionRound(db, model, roomId, options = {}) {
  const snapshot = readSnapshot(db, roomId);
  if (snapshot.state !== 'live') {
    throw new Error(`Room ${roomId} cannot run a discussion step in state ${snapshot.state}`);
  }
  const { step } = db.prepare("SELECT COALESCE(json_extract(checkpoint_json, '$.round'), 0) AS step FROM rooms WHERE id = ?")
    .get(roomId);
  if (step >= snapshot.stepLimit) return;
  const transcript = snapshot.speeches.slice(-12);
  const activeInsights = snapshot.insights.filter(insight => !insight.withdrawnBy);
  const proposals = await callModel({ ...options, db, model }, 'discussion', {
    roomId, topic: snapshot.topic, guests: snapshot.guests, transcript, insights: activeInsights,
  });
  options.signal?.throwIfAborted();

  // Include sources already visible in a previous insight even if the speech just left the window.
  const visibleIds = new Set(transcript.map(s => s.speechId));
  for (const insight of activeInsights) {
    for (const citation of insight.citations) visibleIds.add(citation.speechId);
  }
  if (proposals.insights.some(i => i.sourceIds.some(id => !visibleIds.has(id)))) throw invalidInsightSource();

  const { candidates, selected } = adjudicateCandidates(proposals, snapshot.guests, transcript, snapshot.topic);

  return transaction(db, () => {
    if (cursor(db, roomId) !== snapshot.cursor) return;
    const claim = db.prepare(`UPDATE rooms SET checkpoint_json = json_set(checkpoint_json, '$.round', ?)
      WHERE id = ? AND status = 'live' AND COALESCE(json_extract(checkpoint_json, '$.round'), 0) = ?`)
      .run(step + 1, roomId, step);
    if (!claim.changes) return;
    publishSelection(db, roomId, snapshot.cursor, step + 1, candidates, selected);
    updateRoomInsights(db, roomId, snapshot.insights, proposals.insights);
  });
}
