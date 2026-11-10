import { describe, expect, it } from 'vitest';
import { openDatabase } from '../../db/connection.mjs';
import { runDiscussionRound } from '../round.mjs';
import { useEngineFixture } from './support.mjs';

const opening = {
  id: 'Q1', speakerId: 'host', text: '周六晚上有人报盗号，谁有权限冻结账户？',
};
const claim = {
  id: 'T1', speakerId: 'manager', text: '我建议周一上班时再冻结。',
};
const rebuttal = '我反对等到周一。被盗的账户周末还能被用来改收款信息。';

// Read what another viewer can see after the turn commits.
function speeches(filename, roomId, after = 0) {
  const reader = openDatabase(filename, { readOnly: true });
  try {
    return reader.prepare(`SELECT id, guest_id AS speakerId, text, seq
      FROM published_speeches WHERE room_id = ? AND seq > ? ORDER BY seq`).all(roomId, after);
  } finally {
    reader.close();
  }
}

function weekendDebate(fixture) {
  const roomId = fixture.room({ roomId: 'weekend-A', status: 'live' });
  fixture.addSpeech(roomId, opening);
  fixture.addSpeech(roomId, claim);
  return roomId;
}

function silentExperts(guests, turn) {
  return guests.filter(guest => guest.role === 'expert').map(({ id }) => ({
    id: `candidate-${turn}-${id}`, speakerId: id, intent: 'silent', replyTo: null, text: '',
  }));
}

describe('服务端推进一个讨论步', () => {
  const getFixture = useEngineFixture();

  it('阵容待确认时，讨论步不能开播或消费模型调用', async () => {
    const f = getFixture();
    const roomId = f.room({ roomId: 'weekend-A', status: 'awaiting_confirmation' });
    const observed = () => ({
      state: f.db.prepare('SELECT status FROM rooms WHERE id = ?').get(roomId).status,
      events: f.db.prepare('SELECT COUNT(*) AS n FROM events WHERE room_id = ?').get(roomId).n,
      speeches: speeches(f.filename, roomId),
      openings: f.model.calls.opening.length,
      discussions: f.model.calls.discussion.length,
    });
    const before = observed();
    await expect(runDiscussionRound(f.db, f.model, roomId)).rejects.toThrow();
    expect(observed()).toEqual(before);
  });

  // Separate temporary databases start with the same room ID, roster, speech IDs and text.
  it.each([
    ['乙（工程师）', 'engineer'],
    ['丙（商户）', 'merchant'],
  ])('同一实录中，只有%s提出有效反驳时播出该嘉宾的原话', async (_label, willingSpeaker) => {
    const f = getFixture();
    const roomId = weekendDebate(f);
    const before = speeches(f.filename, roomId);
    expect(before.map(row => row.id)).toEqual(['Q1', 'T1']);

    f.model.proposals.candidates = silentExperts(f.guests, 1).map(proposal =>
      proposal.speakerId === willingSpeaker
        ? { ...proposal, intent: 'rebut', replyTo: claim.id, text: rebuttal }
        : proposal
    );
    await runDiscussionRound(f.db, f.model, roomId);

    expect(f.model.calls.discussion).toHaveLength(1);
    const [input] = f.model.calls.discussion;
    expect(input.roomId).toBe(roomId);
    expect(input.guests.map(guest => guest.guestId).sort()).toEqual(f.guests.map(guest => guest.id).sort());
    expect(input.transcript.map(({ speechId, guestId, text }) => ({ id: speechId, speakerId: guestId, text })))
      .toEqual([opening, claim]);
    const published = speeches(f.filename, roomId, before.at(-1).seq);
    expect(published.map(({ speakerId, text }) => ({ speakerId, text }))).toEqual([
      { speakerId: willingSpeaker, text: rebuttal },
    ]);
  });

  it('专家全员沉默时，实录新增主持人针对当前议题的追问', async () => {
    const f = getFixture();
    const roomId = weekendDebate(f);
    const before = speeches(f.filename, roomId).at(-1).seq;
    f.model.proposals.candidates = silentExperts(f.guests, 1);
    const question = '如果周六不能等到周一，谁能先把账户冻结？';
    f.model.proposals.hostFollowUp = { id: 'host-Q2', speakerId: 'host', text: question };

    await runDiscussionRound(f.db, f.model, roomId);

    expect(f.model.calls.discussion).toHaveLength(1);
    const published = speeches(f.filename, roomId, before);
    expect(published.map(({ speakerId, text }) => ({ speakerId, text }))).toEqual([
      { speakerId: 'host', text: question },
    ]);
  });

  it('主管连续发言又两次抢答时，持续提供有效回应的工程师在两步内获播', async () => {
    const f = getFixture();
    const roomId = weekendDebate(f);
    f.addSpeech(roomId, { id: 'T2', speakerId: 'manager', text: '我的方案只安排周一回拨。' });
    const before = speeches(f.filename, roomId).at(-1).seq;

    const turns = [];
    let after = before;
    for (const turn of [1, 2]) {
      const candidates = silentExperts(f.guests, turn);
      // Both contenders want the same floor and respond to the same host question.
      // Their second answers add new material, so repetition filtering alone cannot create a turn.
      const managerText = turn === 1 ? '让周一早班的组长处理。' : '组长拿到周末积压单后会先筛一次。';
      const engineerText = turn === 1 ? '我周六值班，当晚就能冻结。' : '我可以把备用冻结权限交给值班同事。';
      Object.assign(candidates.find(item => item.speakerId === 'manager'), {
        intent: 'jump_in', replyTo: opening.id, text: managerText,
      });
      Object.assign(candidates.find(item => item.speakerId === 'engineer'), {
        intent: 'jump_in', replyTo: opening.id, text: engineerText,
      });
      f.model.proposals.candidates = candidates;
      await runDiscussionRound(f.db, f.model, roomId);
      const published = speeches(f.filename, roomId, after);
      turns.push(published.map(row => row.speakerId));
      after = published.at(-1)?.seq ?? after;
    }

    expect(f.model.calls.discussion).toHaveLength(2);
    expect.soft(turns.map(speakers => speakers.length)).toEqual([1, 1]);
    expect(turns.flat()).toContain('engineer');
  });
});
