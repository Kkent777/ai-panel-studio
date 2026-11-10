import { useCallback, useEffect, useMemo, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Pause, Play, RotateCcw, StepForward } from 'lucide-react'
import { applyEvent } from './discussion'
import { makeReplay, joinedReplay, sampleRooms, type SampleRoom } from './samples'
import { Composer, Confirmation, Header, Lobby, roomPath, type RoomCard } from './lobby'
import { apiBase, apiRoom, ownerPost, RemoteRoom, request } from './remote'
import Studio from './Studio'
import { guestStateDwellMs } from './guestPresentation'
import './base.css'

const STORE = 'roundtable:rooms:v1'
const lobbyPollMs = 2000
type ListedRoom = { roomId: string; topic: string; state: RoomCard['state'] }
const defaults: RoomCard[] = sampleRooms.map((s, i) => ({
  id: s.id,
  sampleId: s.id,
  topic: s.topic,
  expertCount: s.expertCount,
  state: i < 2 ? 'live' : 'awaiting_confirmation',
}))
function readSaved(): RoomCard[] {
  try {
    return JSON.parse(sessionStorage.getItem(STORE) || '[]')
  } catch {
    return []
  }
}
const isSampleEnded = (id: string) => sessionStorage.getItem('roundtable:ended:' + id) === '1'
const newId = () => 'local-' + crypto.randomUUID()
function useRoute() {
  const [hash, setHash] = useState(location.hash)
  useEffect(() => {
    const onHash = () => {
      setHash(location.hash)
      window.scrollTo(0, 0)
    }
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [])
  const [, view = '', raw = ''] = hash.replace(/^#/, '').split('/')
  let id = ''
  try {
    id = decodeURIComponent(raw)
  } catch {
    /* handled by missing-room view */
  }
  return { view, id }
}

function SampleStudio({ sample, id, joined }: { sample: SampleRoom; id: string; joined: boolean }) {
  const script = useMemo(
    () => (joined ? joinedReplay(sample, id) : makeReplay(sample, id)),
    [sample, id, joined],
  )
  const key = 'roundtable:playhead:' + id
  const [position, setPosition] = useState(() =>
    Math.max(0, Math.min(Number(sessionStorage.getItem(key)) || 0, script.events.length)),
  )
  const [playing, setPlaying] = useState(false)
  const snapshot = useMemo(
    () => script.events.slice(0, position).reduce(applyEvent, script.initial),
    [script, position],
  )
  const done = position >= script.events.length
  const next = useCallback(() => setPosition((p) => Math.min(script.events.length, p + 1)), [script])
  useEffect(() => {
    sessionStorage.setItem(key, String(position))
    sessionStorage.setItem('roundtable:ended:' + id, done ? '1' : '0')
    if (done) setPlaying(false)
  }, [key, id, position, done])
  useEffect(() => {
    if (!playing || done) return
    const timer = window.setInterval(next, guestStateDwellMs)
    return () => clearInterval(timer)
  }, [playing, done, next])
  useEffect(() => {
    window.addEventListener('roundtable:next-event', next)
    return () => window.removeEventListener('roundtable:next-event', next)
  }, [next])
  const controls = (
    <div className="sample-transport">
      <span className="sample-label" title={sample.notice}>
        {sample.notice.split('。')[0]}
      </span>
      {done ? (
        <button
          className="transport-play"
          onClick={() => {
            setPosition(0)
            setPlaying(false)
          }}
        >
          <RotateCcw size={15} />
          重新演示
        </button>
      ) : (
        <>
          <button className="transport-play" onClick={() => setPlaying((p) => !p)}>
            {playing ? <Pause size={15} /> : <Play size={15} />} {playing ? '暂停样例' : '播放样例'}
          </button>
          <button className="transport-step" aria-label="下一事件" title="下一事件" onClick={next}>
            <StepForward size={17} />
          </button>
        </>
      )}
    </div>
  )
  return <Studio snapshot={snapshot} controls={controls} />
}

function App() {
  const { view, id } = useRoute()
  const [saved, setSaved] = useState<RoomCard[]>(readSaved)
  const [remoteList, setRemoteList] = useState<RoomCard[]>([])
  const [listUnavailable, setListUnavailable] = useState(false)
  const [dialog, setDialog] = useState<{ initial?: RoomCard } | null>(null)
  const [message, setMessage] = useState('')
  const home = !view
  function save(card: RoomCard, replaceId?: string) {
    setSaved((old) => {
      const rows = [card, ...old.filter((r) => r.id !== card.id && r.id !== replaceId)]
      sessionStorage.setItem(STORE, JSON.stringify(rows))
      return rows
    })
  }
  useEffect(() => {
    if (!apiBase || !home) return
    const controller = new AbortController()
    let timer: number | undefined
    async function refreshRooms() {
      try {
        const { rooms } = await request<{ rooms: ListedRoom[] }>('/rooms', {
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
          cache: 'no-store',
        })
        if (controller.signal.aborted) return
        setRemoteList(rooms.map(({ roomId, topic, state }) => ({ id: roomId, topic, state })))
        setListUnavailable(false)
      } catch {
        if (!controller.signal.aborted) setListUnavailable(true)
      }
      if (!controller.signal.aborted) timer = window.setTimeout(refreshRooms, lobbyPollMs)
    }
    void refreshRooms()
    return () => {
      controller.abort()
      window.clearTimeout(timer)
    }
  }, [home])
  const owned = saved.map((r) =>
    r.ownerToken ? { ...r, ...remoteList.find((remote) => remote.id === r.id) } : r,
  )
  const publicRooms = remoteList.filter(
    (r) => !owned.some((s) => s.id === r.id) && (r.state === 'live' || r.state === 'ended'),
  )
  const all = [
    ...owned,
    ...publicRooms,
    ...defaults.filter((d) => !owned.some((r) => r.id === d.id) && !publicRooms.some((r) => r.id === d.id)),
  ].map((r) => (r.sampleId && isSampleEnded(r.id) ? { ...r, state: 'ended' as const } : r))
  const card = all.find((r) => r.id === id)
  const sample = useMemo(() => {
    const s = sampleRooms.find((s) => s.id === card?.sampleId)
    if (!s || !card) return undefined
    const count = card.expertCount ?? s.expertCount
    return { ...s, expertCount: count, guests: s.guests.slice(0, count + 1) }
  }, [card?.sampleId, card?.expertCount])
  useEffect(() => {
    document.title = (home ? '讨论大厅' : view === 'confirm' ? '确认嘉宾阵容' : '演播厅') + ' · 圆桌现场'
    setMessage('')
  }, [view, id, home])
  async function create(topic: string, expertCount: number, template?: SampleRoom) {
    const existing = dialog?.initial
    if (template) {
      const roomId = existing?.id ?? newId()
      save({ id: roomId, sampleId: template.id, topic, expertCount, state: 'awaiting_confirmation' })
      setDialog(null)
      location.hash = roomPath('confirm', roomId)
      return
    }
    if (!apiBase) {
      save({ id: existing?.id ?? newId(), topic, expertCount, state: 'draft' })
      setDialog(null)
      location.hash = '#/'
      setMessage('自拟议题已保存为草稿，可从讨论列表继续编辑。')
      return
    }
    const { roomId, ownerToken } = await request<{ roomId: string; ownerToken: string }>('/rooms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ topic, expertCount }),
    })
    const created: RoomCard = { id: roomId, topic, expertCount, ownerToken, state: 'draft' }
    save(created, existing?.id)
    try {
      await request(apiRoom(roomId) + '/roster', ownerPost(ownerToken))
      save({ ...created, state: 'generating' })
    } finally {
      setDialog(null)
      location.hash = roomPath('confirm', roomId)
    }
  }
  function startSample() {
    if (!card || !sample) return
    if (card.id.startsWith('local-') && (card.state === 'live' || card.state === 'ended')) {
      location.hash = roomPath('studio', id)
      return
    }
    const roomId = card.id.startsWith('local-') ? card.id : newId()
    save({ ...card, id: roomId, state: 'live' })
    location.hash = roomPath('studio', roomId)
  }
  return (
    <>
      <Header atHome={home} open={() => setDialog({})} />
      {home && (message || listUnavailable) && (
        <p className="lobby-notice" role="status">
          {message || '未连上讨论后端，仍可体验样例。'}
        </p>
      )}
      {home ? (
        <Lobby
          hasApi={!!apiBase}
          rooms={all}
          open={() => setDialog({})}
          edit={(initial) => setDialog({ initial })}
        />
      ) : (view === 'confirm' || (view === 'studio' && card?.state === 'awaiting_confirmation')) &&
        sample &&
        card ? (
        <Confirmation
          topic={card.topic}
          guests={sample.guests}
          notice="虚构样例阵容"
          state={card.id === sample.id ? 'awaiting_confirmation' : card.state}
          busy={false}
          error=""
          onStart={startSample}
          onRetry={startSample}
        />
      ) : view === 'studio' && sample && card ? (
        <SampleStudio key={id} sample={sample} id={id} joined={id === sample.id} />
      ) : (view === 'studio' || view === 'confirm') && apiBase && id ? (
        <RemoteRoom key={id + '/' + view} id={id} view={view} card={card} />
      ) : (
        <main className="route-message">
          <p>找不到这个讨论房间。</p>
          <a href="#/" className="button primary">
            返回大厅
          </a>
        </main>
      )}
      {dialog && (
        <Composer initial={dialog.initial} close={() => setDialog(null)} submit={create} hasApi={!!apiBase} />
      )}
    </>
  )
}
createRoot(document.getElementById('root')!).render(<App />)
