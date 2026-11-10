import { useEffect, useState } from 'react'
import { applyEvent, isNarrative, validSources, type RoomEvent, type Snapshot } from './discussion'
import { Confirmation, roomPath, type RoomCard } from './lobby'
import Studio from './Studio'
import { useGuestPresentation } from './guestPresentation'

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
  const { active: guestCue, present, clear } = useGuestPresentation()
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    let active = true
    let stream: EventSource | undefined
    let repairs = 0
    document.addEventListener('visibilitychange', clear)
    async function readSnapshot() {
      const room = await request<Snapshot>(apiRoom(id) + '/snapshot')
      if (room.roomId !== id) throw new Error('快照与所选房间不符，请重试。')
      if (
        !room.insights.every(insight => validSources(room, insight)) ||
        (room.summary !== null && !isNarrative(room.summary))
      ) {
        throw new Error('本场快照的引用或总结未通过校验，请重新连接。')
      }
      return room
    }
    async function connect() {
      stream?.close()
      clear()
      try {
        let current = await readSnapshot()
        if (!active) return
        setSnapshot(current)
        setError('')
        if (current.state === 'ended') return
        const source = new EventSource(apiBase + apiRoom(id) + '/events?after=' + current.cursor)
        stream = source
        let presentAfter = current.cursor
        let connection = 0
        let turn = current.cursor
        // During native reconnect, display the fresh snapshot while the reducer catches up
        // via Last-Event-ID. Only subsequent live guest events enter the card's timer.
        source.onopen = async () => {
          if (!connection || source !== stream) return
          const generation = connection
          try {
            const head = await readSnapshot()
            if (!active || source !== stream || connection !== generation) return
            presentAfter = head.cursor
            setSnapshot(current.cursor >= head.cursor ? current : head)
          } catch {
            if (active && source === stream && connection === generation) repair()
          }
        }
        function repair() {
          if (!active || source !== stream) return
          source.close()
          stream = undefined
          clear()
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
              if (seq >= presentAfter || next.state === 'ended') setSnapshot(next)
              repairs = 0
              if (view === 'studio' && frame.event === 'guest.state' && seq > presentAfter && !document.hidden) {
                const { guestId, state, focus } = frame.data
                if (state === 'ready') turn = seq
                if (state === 'ready' || state === 'speaking') present({ guestId, state, focus, turn })
              }
              if (frame.event === 'room.failed') clear()
              if (next.state === 'ended') {
                source.close()
                stream = undefined
              }
            } catch {
              repair()
            }
          })
        source.onerror = () => {
          if (!active || source !== stream) return
          connection++
          presentAfter = Infinity
          clear()
          if (source.readyState === EventSource.CLOSED) repair()
        }
      } catch (e) {
        if (active) setError(e instanceof Error ? e.message : '无法读取房间。')
      }
    }
    void connect()
    return () => {
      active = false
      document.removeEventListener('visibilitychange', clear)
      stream?.close()
    }
  }, [id, view, attempt, clear, present])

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
      guestCue={guestCue}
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
