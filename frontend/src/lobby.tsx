import { useEffect, useRef, useState } from 'react'
import {
  ArrowRight,
  ArrowUpRight,
  AudioLines,
  BookOpen,
  Check,
  ChevronRight,
  CircleParking,
  Headphones,
  Hammer,
  Mic2,
  MonitorPlay,
  PenTool,
  Plus,
  Radio,
  Users,
  X,
} from 'lucide-react'
import { sampleRooms, type SampleRoom } from './samples'
import type { Guest } from './discussion'

export interface RoomCard {
  id: string
  topic: string
  expertCount?: number
  sampleId?: string
  state: 'draft' | 'generating' | 'awaiting_confirmation' | 'live' | 'ended' | 'failed'
  ownerToken?: string
}
export const roomPath = (part: 'studio' | 'confirm', id: string) => `#/${part}/${encodeURIComponent(id)}`
export const topicMeta = [
  { name: '服务运营', icon: Headphones, tone: 'lavender' },
  { name: '公共服务', icon: BookOpen, tone: 'jade' },
  { name: '教育实践', icon: Hammer, tone: 'sand' },
  { name: '社区治理', icon: CircleParking, tone: 'blue' },
  { name: '人才招聘', icon: PenTool, tone: 'rose' },
]
const stateNames = {
  draft: '草稿',
  generating: '生成中',
  awaiting_confirmation: '待开播',
  live: '进行中',
  ended: '已结束',
  failed: '需重试',
}
function metaFor(id?: string) {
  const pos = sampleRooms.findIndex((room) => room.id === id)
  return pos >= 0 ? topicMeta[pos] : { name: '自拟议题', icon: Mic2, tone: 'lavender' }
}
export function Brand() {
  return (
    <span className="brand">
      <span className="brand-mark">
        <AudioLines size={23} strokeWidth={2.6} />
      </span>
      圆桌现场
    </span>
  )
}
export function Header({ atHome, open }: { atHome: boolean; open: () => void }) {
  return (
    <header className="app-header">
      <div className="header-inner">
        <a href="#/" aria-label="圆桌现场首页" className="brand-link">
          <Brand />
        </a>
        <nav aria-label="主导航">
          <a href="#/" aria-current={atHome ? 'page' : undefined}>
            讨论大厅
          </a>
        </nav>
        <button className="button primary header-create" onClick={open}>
          <Plus size={16} />
          新建讨论
        </button>
      </div>
    </header>
  )
}
export function Lobby({
  rooms,
  open,
  edit,
  hasApi,
}: {
  hasApi: boolean
  rooms: RoomCard[]
  open: () => void
  edit: (r: RoomCard) => void
}) {
  const [filter, setFilter] = useState('all')
  const feature = sampleRooms[0]
  const visible = rooms.filter((r) => filter === 'all' || r.state === filter)
  return (
    <main className="lobby page-wrap">
      <div className="lobby-heading">
        <h1>讨论大厅</h1>
        <span className="channel-label">
          <span className="signal-dot" />
          {hasApi ? '本地演播厅' : '样例频道'}
        </span>
      </div>
      <section className="hero" aria-label="本期直播样例">
        <div className="hero-image" aria-hidden="true" />
        <div className="hero-content">
          <div className="hero-meta">
            <span className="onair">
              <Radio size={14} />
              直播样例
            </span>
            <span>{topicMeta[0].name}</span>
          </div>
          <h2>{feature.topic.replace('能否', '能否\n')}？</h2>
          <p className="hero-question">疑似盗号的工单来了，谁来接手，最晚何时冻结账户？</p>
          <div className="hero-people">
            <div className="avatar-stack" aria-hidden="true">
              {feature.guests.map((g) => (
                <span key={g.guestId} style={{ background: g.color }}>
                  {g.name[0]}
                </span>
              ))}
            </div>
            <span>
              {feature.guests[0].name} 主持
              <span className="inline-divider" />
              {feature.expertCount} 位专家
            </span>
          </div>
          <div className="hero-buttons">
            <a className="button flame" href={roomPath('studio', feature.id)}>
              <Headphones size={16} />
              进入演播厅
              <ArrowRight size={16} />
            </a>
            <a href={roomPath('confirm', feature.id)} className="hero-roster">
              查看阵容
              <ChevronRight size={15} />
            </a>
          </div>
        </div>
      </section>
      <section className="room-list" aria-label="讨论列表">
        <div className="list-heading">
          <h2>
            全部讨论 <span>{rooms.length}</span>
          </h2>
          <div className="filters" aria-label="筛选讨论">
            {[
              ['all', '全部'],
              ['live', '进行中'],
              ['awaiting_confirmation', '待开播'],
            ].map(([v, label]) => (
              <button key={v} aria-pressed={filter === v} onClick={() => setFilter(v)}>
                {label}
              </button>
            ))}
          </div>
        </div>
        <div className="room-grid" role="region" aria-label="讨论房间" tabIndex={0}>
          {visible.map((room) => {
            const { name, icon: Icon, tone } = metaFor(room.sampleId)
            const live = room.state === 'live'
            const sample = sampleRooms.find((s) => s.id === room.sampleId)
            const contents = (
              <>
                <div className="room-card-top">
                  <span className={'topic-icon ' + tone}>
                    <Icon size={21} />
                  </span>
                  <span className={'room-status ' + (live ? 'live' : '')}>
                    <i />
                    {stateNames[room.state]}
                  </span>
                </div>
                <span className="topic-category">{name}</span>
                <h3>{room.topic}</h3>
                <div className="card-footer">
                  <span>
                    <Users size={14} />
                    {room.expertCount === undefined ? '公开讨论' : room.expertCount + ' 位专家'}
                    {sample ? ' · 样例' : ''}
                  </span>
                  <ArrowUpRight size={17} />
                </div>
              </>
            )
            return room.state === 'draft' && !room.ownerToken ? (
              <button key={room.id} className="room-card" onClick={() => edit(room)}>
                {contents}
              </button>
            ) : (
              <a
                className="room-card"
                key={room.id}
                href={roomPath(live || room.state === 'ended' ? 'studio' : 'confirm', room.id)}
              >
                {contents}
              </a>
            )
          })}
        </div>
        {visible.length === 0 && (
          <div className="empty-list">
            当前没有符合条件的讨论。
            <button className="link-button" onClick={open}>
              新建讨论
            </button>
          </div>
        )}
      </section>
    </main>
  )
}
export function Composer({
  initial,
  close,
  submit,
  hasApi,
}: {
  initial?: RoomCard
  close: () => void
  hasApi: boolean
  submit: (topic: string, count: number, template?: SampleRoom) => Promise<void>
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [topic, setTopic] = useState(initial?.topic ?? sampleRooms[0].topic)
  const [templateId, setTemplateId] = useState(initial ? (initial.sampleId ?? '') : sampleRooms[0].id)
  const [count, setCount] = useState(initial?.expertCount ?? 4)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const template = sampleRooms.find((s) => s.id === templateId && count <= s.expertCount)
  const length = [...topic.trim()].length
  const valid =
    length > 0 &&
    length <= 300 &&
    !topic.includes('\0') &&
    Number.isInteger(count) &&
    count >= 2 &&
    count <= 6
  useEffect(() => {
    const el = dialog.current!
    if (!el.open) el.showModal()
    const before = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      el.close()
      document.body.style.overflow = before
    }
  }, [])
  return (
    <dialog
      ref={dialog}
      className="composer"
      aria-labelledby="compose-title"
      onCancel={(e) => {
        e.preventDefault()
        if (!busy) close()
      }}
      onClick={(e) => {
        if (e.target === dialog.current && !busy) close()
      }}
    >
      <form
        onSubmit={async (e) => {
          e.preventDefault()
          if (!valid || busy) return
          setBusy(true)
          setError('')
          try {
            await submit(topic.trim(), count, template)
          } catch (e) {
            setError(e instanceof Error ? e.message : '暂时无法生成，请重试。')
          } finally {
            setBusy(false)
          }
        }}
      >
        <div className="modal-title">
          <h2 id="compose-title">新建讨论</h2>
          <button type="button" aria-label="关闭" className="icon-button" onClick={close} disabled={busy}>
            <X size={20} />
          </button>
        </div>
        <label htmlFor="template">选用样例议题</label>
        <select
          id="template"
          value={templateId}
          onChange={(e) => {
            setTemplateId(e.target.value)
            setTopic(sampleRooms.find((s) => s.id === e.target.value)?.topic ?? '')
          }}
        >
          <option value="">自拟议题</option>
          {sampleRooms.map((s) => (
            <option key={s.id} value={s.id}>
              {s.topic}
            </option>
          ))}
        </select>
        <label htmlFor="topic">讨论议题</label>
        <textarea
          id="topic"
          rows={3}
          value={topic}
          onChange={(e) => {
            setTemplateId('')
            setTopic(e.target.value)
          }}
          required
        />
        <div className="field-note">{length} / 300 字</div>
        <label htmlFor="count">专家人数</label>
        <input
          id="count"
          type="number"
          min="2"
          max="6"
          required
          value={count || ''}
          onChange={(e) => setCount(e.target.valueAsNumber || 0)}
        />
        <p className="form-hint">
          {template
            ? '另设 1 位主持人。此阵容和回放均为虚构样例。'
            : hasApi
              ? '后端将依据议题和人数生成嘉宾阵容。'
              : '当前为本地样例模式。自拟议题或超出样例的人数可先保存为草稿。'}
        </p>
        {error && (
          <p role="alert" className="error-note">
            {error}
          </p>
        )}
        <div className="dialog-footer">
          <button type="button" className="button plain" onClick={close} disabled={busy}>
            取消
          </button>
          <button className="button primary" disabled={!valid || busy}>
            {busy ? '正在创建…' : template ? '生成样例阵容' : hasApi ? '生成嘉宾阵容' : '保存草稿'}
            <ArrowRight size={16} />
          </button>
        </div>
      </form>
    </dialog>
  )
}
export function Confirmation({
  topic,
  guests,
  notice,
  state,
  busy,
  error,
  onStart,
  onRetry,
}: {
  topic: string
  guests: Guest[]
  notice: string
  state: RoomCard['state']
  busy: boolean
  error: string
  onStart: () => void
  onRetry: () => void
}) {
  const hosts = guests.filter((g) => g.role === 'host').length
  const experts = guests.length - hosts
  return (
    <main className="confirm page-wrap">
      <a className="back-link" href="#/">
        讨论大厅
        <ChevronRight size={14} />
      </a>
      <div className="confirm-head">
        <div>
          <div className="page-marker">
            <Users size={15} />
            {notice || '嘉宾阵容'}
          </div>
          <h1>确认嘉宾阵容</h1>
          <p role="region" aria-label="讨论议题全文" tabIndex={0}>{topic}</p>
        </div>
      </div>
      {guests.length > 0 && (
        <>
          <div className="roster-heading">
            <h2>本场席位</h2>
            <span>
              {hosts} 位主持人
              <span className="inline-divider" />
              {experts} 位专家
            </span>
          </div>
          <ul aria-label="嘉宾阵容" className="confirm-list" tabIndex={0}>
            {guests.map((g) => (
              <li key={g.guestId} style={{ '--guest-color': g.color } as React.CSSProperties}>
                <div className="guest-avatar">{g.name[0]}</div>
                <div className="roster-person">
                  <div>
                    <strong>{g.name}</strong>{' '}
                    <span className="role-tag">{g.role === 'host' ? '主持人' : '专家'}</span>
                  </div>
                  <p>
                    {g.occupation && g.occupation !== g.title
                      ? g.occupation + ' · '
                      : ''}
                    {g.title}
                  </p>
                </div>
                <p className="roster-stance">{g.stance}</p>
              </li>
            ))}
          </ul>
        </>
      )}
      {state === 'generating' && <p role="status">嘉宾阵容正在生成…</p>}
      {error && (
        <p role="alert" className="error-note">
          {error}
        </p>
      )}
      <div className="confirm-actions">
        <a className="button plain" href="#/">
          返回大厅
        </a>
        {state === 'failed' || state === 'draft' ? (
          <button disabled={busy} className="button primary" onClick={onRetry}>
            重新生成阵容
          </button>
        ) : (
          <button
            disabled={busy || !guests.length || state === 'generating'}
            className="button primary"
            onClick={onStart}
          >
            {state === 'live' || state === 'ended' ? <MonitorPlay size={17} /> : <Check size={17} />}{' '}
            {state === 'live' || state === 'ended' ? '进入演播厅' : '确认开播'}
          </button>
        )}
      </div>
    </main>
  )
}
