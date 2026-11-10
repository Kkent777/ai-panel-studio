import assert from 'node:assert/strict'
import { test } from 'node:test'
import { applyEvent } from '../src/discussion.ts'

const room = {
  roomId: 'A',
  topic: '周末疑似盗号何时冻结账户',
  state: 'live',
  expertCount: 2,
  stepLimit: 6,
  startSeq: 4,
  failure: null,
  summary: null,
  cursor: 11,
  insights: [],
  guests: [
    {
      guestId: 'host',
      name: '许遥',
      role: 'host',
      title: '主持人',
      color: '#514579',
      stance: '追问时限',
      state: 'idle',
      focus: null,
    },
    {
      guestId: 'manager',
      name: '林岚',
      role: 'expert',
      title: '客服主管',
      color: '#17695C',
      stance: '可以延后',
      state: 'finished',
      focus: null,
    },
    {
      guestId: 'engineer',
      name: '程砚',
      role: 'expert',
      title: '安全工程师',
      color: '#9A4234',
      stance: '马上冻结',
      state: 'finished',
      focus: null,
    },
  ],
  speeches: [
    { speechId: 'T13', guestId: 'engineer', seq: 7, text: 'AI 接首问可以。疑似盗号必须有人马上冻结' },
    { speechId: 'T15', guestId: 'manager', seq: 11, text: '冻结可以等到周一' },
  ],
}

function finding(speechIds) {
  return {
    id: 12,
    event: 'insight.published',
    data: {
      roomId: 'A',
      insight: {
        insightId: 'deadline',
        kind: 'disagreement',
        text: '两人对冻结时限有分歧。',
        seq: 12,
        citations: speechIds.map((speechId) => ({ speechId })),
      },
    },
  }
}

test('洞察只采纳同房两位嘉宾已经播出的原话，重复帧保持同一快照', () => {
  const frame = finding(['T13', 'T15'])
  const next = applyEvent(room, frame)
  assert.equal(next.insights.length, 1)
  assert.equal(applyEvent(next, frame), next)
  assert.equal(applyEvent(room, { ...frame, id: 14 }), room)
  assert.equal(applyEvent(room, { ...frame, data: { ...frame.data, roomId: 'B' } }), room)
  assert.equal(applyEvent(room, finding(['T13', 'T99'])), room)
  assert.equal(applyEvent(room, finding(['T13', 'T13'])), room)
  const solo = { ...room, speeches: room.speeches.map((s) => ({ ...s, guestId: 'engineer' })) }
  assert.equal(applyEvent(solo, frame), solo)
})

test('只接收自然语言收尾，模型序列化的原始 JSON 不进入可见状态', () => {
  const ended = (summary) => ({ id: 12, event: 'room.ended', data: { roomId: 'A', summary } })
  assert.equal(applyEvent(room, ended('{"thought":"内部草案"}')), room)
  assert.equal(applyEvent(room, ended('["草案"]')), room)
  const text = '两人同意 AI 接首问，对冻结时限仍有分歧。'
  assert.equal(applyEvent(room, ended(text)).summary, text)
})

test('撤回版本须对应已发布洞察，撤回人能跳回自己的后续原话', () => {
  const first = applyEvent(room, finding(['T13', 'T15']))
  const text = '我收回之前的意见。冻结不用等到周一。'
  const change = { speechId: 'T16', guestId: 'manager', seq: 13, text }
  const live = applyEvent(first, { id: 13, event: 'speech.published', data: { roomId: 'A', speech: change } })
  const revision = { ...first.insights[0], seq: 14, withdrawnBy: 'T16' }
  const update = (current, insight) => applyEvent(current, { id: 14, event: 'insight.published', data: { roomId: 'A', insight } })
  assert.deepEqual(update(live, revision).insights, [revision])
  assert.equal(update(live, { ...revision, withdrawnBy: 'T15' }), live)
  assert.equal(update(live, { ...revision, withdrawnBy: '别的房间' }), live)
  assert.equal(update(live, { ...revision, insightId: '从未发布' }), live)
  const unrelated = { ...live, speeches: [...room.speeches, { ...change, guestId: 'host' }] }
  assert.equal(update(unrelated, revision), unrelated)
  // An older room could have cited the second speaker after the first had already withdrawn.
  const priorRetraction = { ...change, seq: 9, guestId: 'engineer' }
  const legacy = { ...live, speeches: [room.speeches[0], priorRetraction, room.speeches[1]] }
  assert.deepEqual(update(legacy, revision).insights, [revision])
})
