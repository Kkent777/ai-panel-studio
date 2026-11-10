import { useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import {
  AlignLeft,
  ArrowDown,
  ArrowUpRight,
  AudioLines,
  Bookmark,
  CheckCheck,
  ChevronDown,
  GitFork,
  Headphones,
  History,
  MessageSquareText,
  Radio,
  UsersRound,
} from 'lucide-react'
import type { Insight, Snapshot } from './discussion'
import type { GuestCue } from './guestPresentation'
import './studio.css'

type StudioProps = {
  snapshot: Snapshot
  guestCue?: GuestCue
  controls: ReactNode
}
type Guest = Snapshot['guests'][number]
type Pane = 'roster' | 'transcript' | 'insights'
type Review = { baseline: number; source: string | null }
type Jump = { id: string; latest: boolean }

const paneNames = { roster: '嘉宾席', transcript: '现场实录', insights: '共识与分歧' }
const paneIcons = { roster: UsersRound, transcript: AudioLines, insights: GitFork }
const guestStates = { idle: '待机', ready: '准备发言', speaking: '发言中', finished: '已发言' }
const roomStates = {
  draft: '草稿',
  generating: '正在筹备',
  awaiting_confirmation: '候播',
  live: '直播中',
  ended: '已结束',
  failed: '播出中断',
}

function guestColor(guest: Guest): CSSProperties {
  return { '--guest-color': guest.color } as CSSProperties
}

function Avatar({ guest }: { guest: Guest }) {
  return (
    <span className="studio-avatar" aria-hidden="true" style={guestColor(guest)}>
      {Array.from(guest.name)[0]}
    </span>
  )
}

function GuestCard({ guest }: { guest: Guest }) {
  const { occupation } = guest
  return (
    <article
      className="studio-guest"
      style={guestColor(guest)}
      data-state={guest.state}
      data-testid={`guest-${guest.guestId}`}
    >
      <div className="studio-guest-intro">
        <Avatar guest={guest} />
        <div className="studio-identity">
          <strong>{guest.name}</strong>
          <span>{occupation || guest.title}</span>
        </div>
        <span className="studio-guest-state" data-testid="guest-state">
          {guest.state === 'speaking' ? <AudioLines size={13} aria-hidden="true" /> : <i />}
          {guestStates[guest.state]}
        </span>
      </div>
      {occupation && occupation !== guest.title && <p className="studio-guest-title">{guest.title}</p>}
      <p className="studio-stance">{guest.stance}</p>
      {guest.focus && (
        <p className="studio-guest-focus" data-testid="guest-focus">
          <strong>{guest.state === 'finished' ? '上次发言关注' : '关注'}</strong>
          {guest.focus}
        </p>
      )}
    </article>
  )
}

function PanelHeading({ pane, count }: { pane: Pane; count: number }) {
  const Icon = paneIcons[pane]
  return (
    <header className="studio-panel-head">
      <Icon size={18} strokeWidth={1.8} aria-hidden="true" />
      <h2 id={`studio-${pane}-title`}>{paneNames[pane]}</h2>
      <span className="studio-panel-count">{count}</span>
    </header>
  )
}

function insightSources(insight: Insight) {
  const links = insight.citations.map(({ speechId }, index) => ({
    speechId, label: index === 0 ? '甲方' : index === 1 ? '乙方' : `第 ${index + 1} 条`,
  }))
  if (insight.withdrawnBy) links.unshift({ speechId: insight.withdrawnBy, label: '撤回' })
  return links
}

function StudioRoom({ snapshot, controls, guestCue }: StudioProps) {
  const [pane, setPane] = useState<Pane>('transcript')
  const [review, setReview] = useState<Review | null>(null)
  const [jump, setJump] = useState<Jump | null>(null)
  const transcript = useRef<HTMLDivElement>(null)
  const lastCursor = useRef(snapshot.cursor)
  const following = useRef(true)
  const { speeches, guests, insights } = snapshot
  const guestById = new Map(guests.map((guest) => [guest.guestId, guest]))
  const speechById = new Map(speeches.map((speech) => [speech.speechId, speech]))
  const unseen = review ? Math.max(0, speeches.length - review.baseline) : 0
  const isLive = snapshot.state === 'live'

  function readSource(id: string) {
    following.current = false
    setReview((previous) => ({ baseline: previous?.baseline ?? speeches.length, source: id }))
    setPane('transcript')
    setJump({ id, latest: false })
  }

  function readEarlier() {
    const list = transcript.current
    if (!following.current || !list || list.scrollHeight - list.clientHeight - list.scrollTop <= 2) return
    following.current = false
    setReview({ baseline: speeches.length, source: null })
  }

  function returnToLive() {
    following.current = true
    setReview(null)
    const latest = speeches.at(-1)
    if (latest) setJump({ id: latest.speechId, latest: true })
  }

  useLayoutEffect(() => {
    if (snapshot.cursor < lastCursor.current) {
      following.current = true
      setReview(null)
      setJump(null)
      const list = transcript.current
      if (list) list.scrollTop = list.scrollHeight
    }
    lastCursor.current = snapshot.cursor
  }, [snapshot.cursor])

  useLayoutEffect(() => {
    const list = transcript.current
    if (!list) return
    const keepLatestVisible = () => {
      if (following.current) list.scrollTop = list.scrollHeight
    }
    keepLatestVisible()
    const observer = new ResizeObserver(keepLatestVisible)
    observer.observe(list)
    return () => observer.disconnect()
  }, [speeches.length])

  useLayoutEffect(() => {
    const list = transcript.current
    if (!jump || !list) return
    const article = document.getElementById(`speech-${jump.id}`)
    if (!article || !list.contains(article)) return
    if (jump.latest) {
      list.scrollTop = list.scrollHeight
    } else {
      const rect = article.getBoundingClientRect()
      const margin = Math.max(12, (list.clientHeight - rect.height) / 2)
      list.scrollTop += rect.top - list.getBoundingClientRect().top - margin
    }
    article.focus({ preventScroll: true })
  }, [jump])

  return (
    <section className="studio-room" aria-labelledby="studio-topic">
      <header className="studio-mast">
        <div className="studio-topic">
          <div className="studio-antenna">
            <span className="studio-air" data-live={isLive}>
              <Radio size={13} aria-hidden="true" />
              {roomStates[snapshot.state]}
            </span>
            <span className="studio-guest-total">{guests.length} 位嘉宾</span>
          </div>
          <h1 id="studio-topic">{snapshot.topic}</h1>
        </div>
        <div
          className="studio-controls"
          onMouseDownCapture={(event) => {
            // Pointer playback controls should leave a reader's keyboard focus on the quoted speech.
            if (
              event.button === 0 &&
              review &&
              transcript.current?.contains(document.activeElement) &&
              event.target instanceof Element &&
              event.target.closest('button')
            )
              event.preventDefault()
          }}
        >
          {controls}
        </div>
      </header>
      {snapshot.failure && (
        <p className="studio-failure" role="alert">
          {snapshot.failure.message}
        </p>
      )}
      <nav className="studio-view-picker" aria-label="演播厅分栏">
        {(Object.keys(paneNames) as Pane[]).map((key) => {
          const Icon = paneIcons[key]
          return (
            <button
              key={key}
              type="button"
              aria-pressed={pane === key}
              aria-controls={`studio-${key}`}
              onClick={() => setPane(key)}
            >
              <Icon size={16} aria-hidden="true" />
              {paneNames[key]}
            </button>
          )
        })}
      </nav>
      <div className="studio-desk" data-pane={pane}>
        <section
          id="studio-roster"
          className="studio-panel studio-roster"
          aria-labelledby="studio-roster-title"
        >
          <PanelHeading pane="roster" count={guests.length} />
          <div
            className="studio-scroll studio-roster-list"
            data-testid="roster-scroll"
            tabIndex={0}
            aria-label="嘉宾资料"
          >
            {guests.map((guest) => (
              <GuestCard
                key={guest.guestId}
                guest={guestCue?.guestId === guest.guestId
                  ? { ...guest, state: guestCue.state, focus: guestCue.focus }
                  : guest}
              />
            ))}
            {!guests.length && <p className="studio-empty">嘉宾阵容正在准备。</p>}
          </div>
        </section>
        <section
          id="studio-transcript"
          className="studio-panel studio-transcript"
          aria-labelledby="studio-transcript-title"
        >
          <PanelHeading pane="transcript" count={speeches.length} />
          <div
            ref={transcript}
            data-testid="transcript-scroll"
            className="studio-scroll studio-transcript-list"
            tabIndex={0}
            aria-label="已播发言"
            onScroll={readEarlier}
          >
            {speeches.map((speech, index) => {
              const guest = guestById.get(speech.guestId)
              if (!guest) return null
              const selected = review?.source === speech.speechId
              const anchor = `speech-${speech.speechId}`
              return (
                <article
                  key={speech.speechId}
                  id={anchor}
                  tabIndex={-1}
                  aria-labelledby={`${anchor}-name ${anchor}-job`}
                  aria-describedby={`${anchor}-body`}
                  data-testid={anchor}
                  data-selected={selected}
                  className="studio-speech"
                  style={guestColor(guest)}
                >
                  <div className="studio-speech-line">
                    <Avatar guest={guest} />
                    <strong id={`${anchor}-name`}>{guest.name}</strong>
                    <span className="studio-speech-job" id={`${anchor}-job`}>
                      {guest.occupation || guest.title}
                    </span>
                    <span className="studio-speech-id">
                      {selected && <Bookmark size={13} aria-label="当前引用" />}
                      {/^T\d+$/.test(speech.speechId) ? speech.speechId : `第 ${index + 1} 段`}
                    </span>
                  </div>
                  <p id={`${anchor}-body`} data-testid="speech-body">
                    {speech.text}
                  </p>
                </article>
              )
            })}
            {!speeches.length && (
              <div className="studio-empty">
                <Headphones size={26} aria-hidden="true" />
                <p>等待第一位嘉宾发言。</p>
              </div>
            )}
          </div>
          <footer className="studio-follow" data-unread={unseen} data-review={Boolean(review)}>
            <span className="studio-follow-label" data-testid="follow-mode">
              {review ? <Bookmark size={14} /> : isLive ? <AudioLines size={15} /> : <CheckCheck size={15} />}
              {review ? '正在回看' : isLive ? '跟随直播' : '最新发言'}
            </span>
            {review && (
              <button type="button" className="studio-back-live" onClick={returnToLive}>
                <ArrowDown size={14} aria-hidden="true" />
                回到直播
                <span data-testid="unseen-count" aria-live="polite" aria-label={`${unseen} 条新发言`}>
                  {unseen}
                </span>
              </button>
            )}
            {!review && <ChevronDown size={15} aria-hidden="true" />}
          </footer>
        </section>
        <section
          id="studio-insights"
          className="studio-panel studio-insights"
          aria-labelledby="studio-insights-title"
        >
          <PanelHeading pane="insights" count={insights.filter(insight => !insight.withdrawnBy).length} />
          <div
            className="studio-scroll studio-insights-list"
            data-testid="insights-scroll"
            tabIndex={0}
            aria-label="本场洞察"
          >
            {snapshot.summary && (
              <section className="studio-summary">
                <h3>
                  <AlignLeft size={16} aria-hidden="true" />
                  本场小结
                </h3>
                <p>{snapshot.summary}</p>
              </section>
            )}
            {insights.map((insight) => (
              <article key={insight.insightId} className="studio-insight" data-kind={insight.withdrawnBy ? 'withdrawn' : insight.kind}>
                <h3 className="studio-kind" aria-live="polite">
                  {insight.withdrawnBy ? <History size={15} /> : insight.kind === 'consensus' ? <CheckCheck size={15} /> : <GitFork size={14} />}
                  {insight.kind === 'consensus' ? '共识' : '分歧'}{insight.withdrawnBy && '已撤回'}
                </h3>
                <p>{insight.withdrawnBy ? `原记录：“${insight.text}”` : insight.text}</p>
                <div className="studio-sources">
                  {insightSources(insight).map(({ speechId, label }) => {
                    const cited = speechById.get(speechId)
                    const guest = cited && guestById.get(cited.guestId)
                    if (!guest) return null
                    const speakerLabel = `source-${insight.insightId}-${speechId}-${label}-guest`
                    return (
                      <button
                        type="button"
                        key={speakerLabel}
                        aria-label={`查看${label}原话`}
                        aria-controls={`speech-${speechId}`}
                        aria-describedby={speakerLabel}
                        onClick={() => readSource(speechId)}
                        style={guestColor(guest)}
                      >
                        <span className="studio-source-speaker" id={speakerLabel}>
                          <i />
                          {guest.name}
                        </span>
                        <span className="studio-source-open">
                          查看{label}原话 <ArrowUpRight size={13} aria-hidden="true" />
                        </span>
                      </button>
                    )
                  })}
                </div>
              </article>
            ))}
            {!insights.length && (
              <div className="studio-empty">
                <MessageSquareText size={25} aria-hidden="true" />
                <p>嘉宾发表观点后，共识与分歧会在这里更新。</p>
              </div>
            )}
          </div>
        </section>
      </div>
    </section>
  )
}

export default function Studio(props: StudioProps) {
  return <StudioRoom key={props.snapshot.roomId} {...props} />
}
