import { useEffect, useState } from 'react'
import { applyEvent, isNarrative, validSources, type RoomEvent, type Snapshot } from './discussion'
import { Confirmation, roomPath, type RoomCard } from './lobby'
import Studio from './Studio'

export const apiBase = (import.meta.env.VITE_API_BASE_URL as string | undefined)?.replace(/\/$/, '')
export async function request<T>(path: string, options?: RequestInit): Promise<T> {
  if (!apiBase) throw new Error('当前未连接讨论后端。')
  let response: Response
  try {
    response = await fetch(apiBase + path, options)
  } catch {
    throw new Error('无法连接讨论后端，请检查服务后重试。')
  }
  if (!response.ok) {
    const error = await response.json().catch(() => null)
    throw new Error(error?.message || `请求未完成（${response.status}）。`)
  }
  return response.json() as Promise<T>
}
export const apiRoom = (id: string) => '/rooms/' + encodeURIComponent(id)
export const ownerPost = (token?: string): RequestInit => ({
  method: 'POST',
  headers: { Authorization: 'Bearer ' + token },
})
const names: RoomEvent['event'][] = [
  'room.state',
  'roster.ready',
  'room.started',
  'guest.state',
  'speech.published',
  'insight.published',
  'room.ended',
  'room.failed',
]

export function RemoteRoom({ id, view, card }: { id: string; view: 'studio' | 'confirm'; card?: RoomCard }) {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null)
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    let active = true
    let stream: EventSource | undefined
    let repairs = 0
    async function connect() {
      stream?.close()
      try {
        let current = await request<Snapshot>(apiRoom(id) + '/snapshot')
        if (!active) return
        if (current.roomId !== id) throw new Error('快照与所选房间不符，请重试。')
        if (
          !current.insights.every((i) => validSources(current, i)) ||
          (current.summary !== null && !isNarrative(current.summary))
        ) {
          throw new Error('本场快照的引用或总结未通过校验，请重新连接。')
        }
        setSnapshot(current)
        setError('')
        if (current.state === 'ended') return
        const source = new EventSource(apiBase + apiRoom(id) + '/events?after=' + current.cursor)
        stream = source
        function repair() {
          if (!active || source !== stream) return
          source.close()
          stream = undefined
          if (++repairs <= 2) void connect()
          else setError('直播连接中断，请重新连接。')
        }
        for (const name of names)
          source.addEventListener(name, (message: MessageEvent<string>) => {
            if (!active || source !== stream) return
            try {
              const data = JSON.parse(message.data)
              const seq = Number(message.lastEventId)
              if (
                data?.roomId !== id ||
                !/^[1-9][0-9]*$/.test(message.lastEventId) ||
                !Number.isSafeInteger(seq)
              ) {
                repair()
                return
              }
              if (seq <= current.cursor) return
              const frame = { id: seq, event: name, data } as RoomEvent
              const next = applyEvent(current, frame)
              if (next.cursor !== seq) {
                repair()
                return
              }
              current = next
              setSnapshot(next)
              repairs = 0
              if (next.state === 'ended') {
                source.close()
                stream = undefined
              }
            } catch {
              repair()
            }
          })
        source.onerror = () => {
          if (source.readyState === EventSource.CLOSED) repair()
        }
      } catch (e) {
        if (active) setError(e instanceof Error ? e.message : '无法读取房间。')
      }
    }
    void connect()
    return () => {
      active = false
      stream?.close()
    }
  }, [id, attempt])

  async function command(kind: 'start' | 'roster') {
    if (busy) return
    if (kind === 'start' && snapshot?.startSeq != null) {
      location.hash = roomPath('studio', id)
      return
    }
    if (!card?.ownerToken) {
      setError('只有本场创建者可以操作。')
      return
    }
    setBusy(true)
    try {
      await request(apiRoom(id) + '/' + kind, ownerPost(card.ownerToken))
      setError('')
      if (kind === 'start') location.hash = roomPath('studio', id)
      else setAttempt((a) => a + 1)
    } catch (e) {
      setError(e instanceof Error ? e.message : '操作失败，请重试。')
    } finally {
      setBusy(false)
    }
  }
  if (!snapshot)
    return (
      <main className="route-message">
        <p role="status">{error || '正在读取讨论…'}</p>
        {error && (
          <button className="button plain" onClick={() => setAttempt((a) => a + 1)}>
            重新连接
          </button>
        )}{' '}
        <a href="#/" className="button plain">
          返回大厅
        </a>
      </main>
    )
  if (view === 'confirm')
    return (
      <Confirmation
        topic={snapshot.topic}
        guests={snapshot.guests}
        occupations={{}}
        notice=""
        state={snapshot.failure?.stage === 'live' ? 'live' : snapshot.state}
        busy={busy}
        error={error || snapshot.failure?.message || ''}
        onStart={() => void command('start')}
        onRetry={() => void command('roster')}
      />
    )
  return (
    <Studio
      snapshot={snapshot}
      occupations={{}}
      controls={
        error ? (
          <button className="button plain" onClick={() => setAttempt((a) => a + 1)}>
            {error} 重新连接
          </button>
        ) : null
      }
    />
  )
}
