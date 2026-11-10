import { publishInsights } from './insights.mjs';
import { readSnapshot } from './store.mjs';

export async function runDiscussionRound(db, model, roomId) {
  const snapshot = readSnapshot(db, roomId);
  if (snapshot.state !== 'live') {
    throw new Error(`Room ${roomId} cannot run a discussion step in state ${snapshot.state}`);
  }

  const proposals = await model.discuss({
    roomId,
    topic: snapshot.topic,
    guests: snapshot.guests,
    transcript: snapshot.speeches,
    insights: snapshot.insights,
  });
  // Candidate text stays private until the scheduler selects and publishes one speech.
  publishInsights(db, roomId, proposals.insights);
}
