import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { openDatabase } from '../../db/connection.mjs';
import { applyEvent } from '../../frontend/src/discussion.ts';
import { runDiscussionRound } from '../round.mjs';
import { cursor, emit, readSnapshot, replayEvents, transaction } from '../store.mjs';
import { useEngineFixture } from './support.mjs';

function golden(version) {
  const path = new URL(`../../content/fixtures/weekend-${version}.json`, import.meta.url);
  return JSON.parse(readFileSync(path, 'utf8'));
}

const short = golden('short');
const long = golden('long');

// Scripted Gemini proposals are authored independently of the fixture's expected answers.
const agreement = { kind: 'consensus', text: '同意 AI 接首问', sourceIds: ['T12', 'T13'] };
const deadline = {
  kind: 'disagreement',
  text: '周末疑似盗号时，工程师要求马上冻结，主管认为可以等到周一',
  sourceIds: ['T13', 'T15'],
};

function readFresh(filename, read) {
  const reader = openDatabase(filename, { readOnly: true });
  try {
    return read(reader);
  } finally {
    reader.close();
  }
}

function publicAnswers(insights) {
  return insights.map(({ kind, text, citations }) => ({
    label: kind === 'consensus' ? '共识' : '分歧',
    proposition: text,
    sourceIds: citations.map(({ speechId }) => speechId),
  }));
}

// Count each projection separately; an invisible orphan can escape an inner join.
function publicationCounts(filename, roomId) {
  return readFresh(filename, db => db.prepare(`
    SELECT (SELECT COUNT(*) FROM insights WHERE room_id = ?) AS insights,
           (SELECT COUNT(*) FROM citations WHERE room_id = ?) AS citations,
           (SELECT COUNT(*) FROM events WHERE room_id = ?) AS events
  `).get(roomId, roomId, roomId));
}

describe('直播洞察的可见性与提交边界', () => {
  const get = useEngineFixture();

  it.each([
    ['短版在讨论中只出现首问共识', short],
    ['长版在总结前出现引用 T13、T15 的时限分歧', long],
  ])('%s', async (_, example) => {
    const { db, filename, model, room, addSpeech } = get();
    const roomId = room({ roomId: example.roomId });
    let screen = readSnapshot(db, roomId);
    for (const turn of example.turns) {
      addSpeech(roomId, turn);
      // The model proposes a claim only after the participant has spoken.
      if (turn.id === 'T13' || turn.id === 'T15') {
        model.proposals.insights = [turn.id === 'T13' ? agreement : deadline];
        await runDiscussionRound(db, model, roomId);
      }
      const frames = readFresh(filename, reader => replayEvents(reader, roomId, screen.cursor));
      screen = frames.reduce(applyEvent, screen);
      if (turn.id === 'T12') expect(screen.insights).toEqual([]);
      if (turn.id === 'T13' || turn.id === 'T14') expect(publicAnswers(screen.insights)).toEqual(short.expected);
    }
    const refreshed = readFresh(filename, reader => readSnapshot(reader, roomId));
    expect(publicAnswers(screen.insights)).toEqual(example.expected);
    expect(publicAnswers(refreshed.insights)).toEqual(example.expected);
    expect(screen.state).toBe('live');
    expect(refreshed.summary).toBeNull();
    expect(model.calls.summary).toHaveLength(0);
  });

  it.each([
    ['异房已播原话', 'disagreement', 'B-only'],
    ['本房未播候选', 'disagreement', 'candidate-only'],
    ['同一嘉宾的两条原话作为共识', 'consensus', 'T15'],
    ['同一嘉宾的两条原话作为分歧', 'disagreement', 'T15'],
  ])('拒绝%s，洞察、引用和公开事件均无部分写入', async (_, kind, secondSource) => {
    const { db, filename, model, room, addSpeech } = get();
    const roomId = room({ roomId: 'A' });
    for (const turn of long.turns) addSpeech(roomId, turn);
    if (secondSource === 'B-only') {
      const otherRoom = room({ roomId: 'B' });
      addSpeech(otherRoom, { id: 'B-only', speakerId: 'engineer', text: '值班工程师可以马上冻结。' });
    }
    if (secondSource === 'candidate-only') {
      model.proposals.candidates = [{
        id: 'candidate-only', speakerId: 'engineer', intent: 'rebut', replyTo: 'unpublished-target',
        text: '我可以马上冻结。',
      }];
    }
    model.proposals.insights = [{ kind, text: '两位嘉宾谈到周末冻结账户的时限。', sourceIds: ['T12', secondSource] }];
    const before = publicationCounts(filename, roomId);
    // A valid first citation forces a partial write if the second one fails outside a transaction.
    const error = await runDiscussionRound(db, model, roomId).then(() => null, reason => reason);
    // The database can reject the citation FK; the publisher can reject its sources.
    const rejectedSource = error?.errcode === 787 || error?.code === 'INVALID_INSIGHT_SOURCE';
    expect({ rejectedSource, counts: publicationCounts(filename, roomId) }).toEqual({
      rejectedSource: true, counts: before,
    });
  });

  it('合法发布一次后，持久化 SSE 与重读快照的同房同序号洞察及来源顺序一致', async () => {
    const { db, filename, model, room, addSpeech } = get();
    const roomId = room({ roomId: 'A' });
    for (const turn of long.turns) addSpeech(roomId, turn);
    const checkpoint = cursor(db, roomId);
    // The other room has the same topic, local turn IDs and cursor, but a different insight.
    const otherRoom = room({ roomId: 'B' });
    for (const turn of long.turns) addSpeech(otherRoom, turn);
    expect(cursor(db, otherRoom)).toBe(checkpoint);
    model.proposals.insights = [agreement];
    await runDiscussionRound(db, model, otherRoom);
    // Reverse the chronological order to detect accidental ORDER BY speech_id or speech.seq.
    model.proposals.insights = [{ ...deadline, sourceIds: ['T15', 'T13'] }];
    await runDiscussionRound(db, model, roomId);

    const publications = readFresh(filename, reader => replayEvents(reader, roomId, checkpoint))
      .filter(frame => frame.event === 'insight.published');
    expect(publications).toHaveLength(1);
    const [frame] = publications;
    const snapshot = readFresh(filename, reader => readSnapshot(reader, roomId));
    expect(frame.data.roomId).toBe(snapshot.roomId);
    expect(frame.data.insight).toEqual({
      insightId: expect.any(String), kind: 'disagreement', text: deadline.text,
      citations: [{ speechId: 'T15' }, { speechId: 'T13' }], seq: frame.id,
    });
    expect(snapshot.insights.filter(insight => insight.seq === frame.id)).toEqual([frame.data.insight]);
  });

  it('缺少对应洞察记录时，提交孤立的公开事件应失败并回滚', () => {
    const { db, filename, room, addSpeech } = get();
    const roomId = room({ roomId: 'A' });
    for (const turn of short.turns) addSpeech(roomId, turn);
    const before = publicationCounts(filename, roomId);
    // Fault at the publisher boundary: both cited speeches really exist; omit only the insight.
    const appendOrphan = () => transaction(db, () => emit(db, roomId, 'insight.published', {
      insight: {
        insightId: 'missing-record', kind: agreement.kind, text: agreement.text,
        citations: agreement.sourceIds.map(speechId => ({ speechId })), seq: cursor(db, roomId) + 1,
      },
    }));
    expect.soft(appendOrphan).toThrow();
    expect(publicationCounts(filename, roomId)).toEqual(before);
  });
});
