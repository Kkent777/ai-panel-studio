import { describe, expect, it } from 'vitest';
import { applyEvent } from '../../frontend/src/discussion.ts';
import { openDatabase } from '../../db/connection.mjs';
import { runDiscussionRound } from '../round.mjs';
import * as store from '../store.mjs';
import { useEngineFixture } from './support.mjs';

const consensus = { kind: 'consensus', text: '周末先接听报失。', sourceIds: ['T1', 'T2'] };
const rebut = { id: 'model-choice', speakerId: 'merchant', intent: 'rebut', replyTo: 'T1', text: '我周末开店，需要马上接听。' };

function debate(f) {
  const roomId = f.room();
  f.addSpeech(roomId, { id: 'T1', speakerId: 'manager', text: '我主张周末先接听报失。' });
  f.addSpeech(roomId, { id: 'T2', speakerId: 'engineer', text: '我赞成周末先接听报失。' });
  return roomId;
}

describe('已播发言的私有来源与版本', () => {
  const get = useEngineFixture();

  it('观众的 speechId 和事件序号可定位获播候选，未选候选不进入公开事件', async () => {
    const f = get();
    const roomId = debate(f);
    const after = store.cursor(f.db, roomId);
    const invalid = { ...rebut, id: 'foreign-target', speakerId: 'manager', replyTo: 'other-room-only', text: '这句不应公开。' };
    f.model.proposals.candidates = [invalid, rebut];
    await runDiscussionRound(f.db, f.model, roomId);

    const frames = store.replayEvents(f.db, roomId, after);
    const voiced = frames.find(frame => frame.event === 'speech.published');
    expect(voiced).toBeDefined();
    const row = f.db.prepare(`SELECT s.seq, s.guest_id, s.text, c.candidate_id, c.decision, c.request_cursor
      FROM published_speeches s JOIN model_candidates c ON c.room_id = s.room_id AND c.speech_id = s.id
      WHERE s.room_id = ? AND s.id = ?`).get(roomId, voiced.data.speech.speechId);
    expect(row).toEqual({ seq: voiced.id, guest_id: rebut.speakerId, text: rebut.text,
      candidate_id: rebut.id, decision: 'selected', request_cursor: after });
    expect(JSON.stringify(frames)).not.toContain(invalid.text);
    expect(f.db.prepare('SELECT decision FROM model_candidates WHERE room_id = ? AND candidate_id = ?')
      .get(roomId, invalid.id).decision).toBe('invalid');
  });

  it('修订复用洞察 ID；实时归约与刷新一致，上一版事件仍可回放', async () => {
    const f = get();
    const roomId = debate(f);
    f.model.proposals.insights = [consensus];
    await runDiscussionRound(f.db, f.model, roomId);
    const before = store.readSnapshot(f.db, roomId);
    const [original] = before.insights;
    f.addSpeech(roomId, { id: 'T3', speakerId: 'manager', text: '我主张周末先接听报失。谁来负责冻结？' });
    f.model.proposals.insights = [{ ...consensus, revisesId: original.insightId,
      text: '双方主张周末先接听报失。', sourceIds: ['T3', 'T2'] }];
    await runDiscussionRound(f.db, f.model, roomId);
    const revisions = store.replayEvents(f.db, roomId, before.cursor);
    const onScreen = revisions.reduce(applyEvent, before);
    const refreshed = store.readSnapshot(f.db, roomId);
    expect(onScreen.insights).toEqual(refreshed.insights);
    expect(refreshed.insights).toEqual([{
      ...original, text: '双方主张周末先接听报失。', seq: refreshed.cursor,
      citations: [{ speechId: 'T3' }, { speechId: 'T2' }],
    }]);
    expect(store.replayEvents(f.db, roomId, 0).find(frame => frame.id === original.seq).data.insight).toEqual(original);
    await runDiscussionRound(f.db, f.model, roomId);
    expect(store.cursor(f.db, roomId)).toBe(refreshed.cursor);
  });

  it('并发讨论步只提交一次，被延迟的候选不可重复播出', async () => {
    const f = get();
    const roomId = debate(f);
    const cursor = store.cursor(f.db, roomId);
    f.model.proposals.candidates = [rebut];
    await Promise.all([runDiscussionRound(f.db, f.model, roomId), runDiscussionRound(f.db, f.model, roomId)]);
    expect(store.replayEvents(f.db, roomId, cursor).filter(frame => frame.event === 'speech.published')).toHaveLength(1);
    expect(f.db.prepare("SELECT json_extract(checkpoint_json,'$.round') AS n FROM rooms WHERE id = ?").get(roomId).n).toBe(1);
  });

  it('提交后订阅者能从独立连接读到事件，回滚不会唤醒订阅者', () => {
    const f = get();
    const roomId = debate(f);
    const before = store.cursor(f.db, roomId);
    const reader = openDatabase(f.filename, { readOnly: true });
    const wakes = [];
    const stop = store.onCommit(f.db, id => wakes.push([id, store.cursor(reader, id)]));
    try {
      expect(() => store.transaction(f.db, () => {
        store.emit(f.db, roomId, 'guest.state', { guestId: 'host', state: 'ready', focus: null });
        throw new Error('cancel');
      })).toThrow('cancel');
      expect(wakes).toEqual([]);
      f.addSpeech(roomId, { id: 'T3', speakerId: 'host', text: '如何排班？' });
      expect(wakes).toEqual([[roomId, before + 1]]);
    } finally {
      stop();
      reader.close();
    }
  });

  it('已发布洞察的正文和来源不能绕过新事件单独改写', async () => {
    const f = get();
    const roomId = debate(f);
    f.addSpeech(roomId, { id: 'T3', speakerId: 'engineer', text: '有人周六值班。' });
    f.model.proposals.insights = [consensus];
    await runDiscussionRound(f.db, f.model, roomId);
    const [original] = store.readSnapshot(f.db, roomId).insights;
    expect.soft(() => f.db.prepare('INSERT INTO citations(room_id, insight_id, speech_id, position) VALUES(?, ?, ?, ?)')
      .run(roomId, original.insightId, 'T3', 3)).toThrow();
    expect.soft(() => f.db.prepare('UPDATE insights SET text = ? WHERE room_id = ? AND id = ?')
      .run('有人改了正文。', roomId, original.insightId)).toThrow();
    expect(store.readSnapshot(f.db, roomId).insights).toEqual([original]);
  });

  it('撤回版本必须保留原命题，并指向同房来源嘉宾后来的已播发言', async () => {
    const f = get();
    const roomId = debate(f);
    f.model.proposals.insights = [consensus];
    await runDiscussionRound(f.db, f.model, roomId);
    f.addSpeech(roomId, { id: 'new-host', speakerId: 'host', text: '周六由谁接听？' });
    f.addSpeech(roomId, { id: 'updated', speakerId: 'manager', text: '我收回对周末先接听报失的支持。' });
    const before = store.readSnapshot(f.db, roomId);
    const [original] = before.insights;
    const seq = before.cursor + 1;
    for (const [withdrawnBy, text] of [['T1', original.text], ['new-host', original.text], ['updated', '另一个命题']]) {
      expect(() => store.transaction(f.db, () => {
        f.db.prepare('UPDATE insights SET seq = ?, text = ? WHERE room_id = ? AND id = ?')
          .run(seq, text, roomId, original.insightId);
        store.emit(f.db, roomId, 'insight.published', { insight: { ...original, seq, text, withdrawnBy } });
      })).toThrow(/withdrawal/);
    }
    expect(store.readSnapshot(f.db, roomId)).toEqual(before);
    expect(store.replayEvents(f.db, roomId, before.cursor)).toEqual([]);
  });

  it('讨论模型只收到当前房间最近 12 条已播实录', async () => {
    const f = get();
    const roomId = debate(f);
    for (let n = 3; n <= 14; n++) {
      f.addSpeech(roomId, { id: 'T' + n, speakerId: n === 3 ? 'engineer' : 'manager', text: '排班条件 ' + n });
    }
    f.model.proposals.insights = [{ ...consensus, sourceIds: ['T3', 'T4'] }];
    await runDiscussionRound(f.db, f.model, roomId);
    expect(f.model.calls.discussion[0].transcript.map(row => row.speechId))
      .toEqual(Array.from({ length: 12 }, (_, i) => 'T' + (i + 3)));
  });
});
