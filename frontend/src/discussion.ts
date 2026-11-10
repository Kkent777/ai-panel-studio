export type RoomState = 'draft' | 'generating' | 'awaiting_confirmation' | 'live' | 'ended' | 'failed'
export type GuestState = 'idle' | 'ready' | 'speaking' | 'finished'

export interface Guest {
  guestId: string
  role: 'host' | 'expert'
  name: string
  occupation?: string
  title: string
  stance: string
  color: string
  state: GuestState
  focus: string | null
}

export interface Speech {
  speechId: string
  guestId: string
  text: string
  seq: number
}

export interface Citation {
  speechId: string
}

export interface Insight {
  insightId: string
  kind: 'disagreement' | 'consensus'
  text: string
  citations: Citation[]
  withdrawnBy?: string
  seq: number
}

export interface Failure {
  stage: 'generation' | 'live'
  message: string
}

export interface Snapshot {
  roomId: string
  topic: string
  expertCount: number
  stepLimit: number
  state: RoomState
  startSeq: number | null
  failure: Failure | null
  summary: string | null
  guests: Guest[]
  speeches: Speech[]
  insights: Insight[]
  cursor: number
}

type EventFrame<Name extends string, Payload> = {
  id: number
  event: Name
  data: { roomId: string } & Payload
}

export type RoomEvent =
  | EventFrame<'room.state', { state: 'draft' | 'generating' | 'live' }>
  | EventFrame<'roster.ready', { guests: Guest[] }>
  | EventFrame<'room.started', { startSeq: number }>
  | EventFrame<'guest.state', { guestId: string; state: GuestState; focus: string | null }>
  | EventFrame<'speech.published', { speech: Speech }>
  | EventFrame<'insight.published', { insight: Insight }>
  | EventFrame<'room.ended', { summary: string }>
  | EventFrame<'room.failed', { failure: Failure }>

// A local seed also contains editorial fields. Only the wire-format roster is public.
export function publicGuest({ guestId, role, name, occupation, title, stance, color, state, focus }: Guest): Guest {
  return { guestId, role, name, ...(occupation ? { occupation } : {}), title, stance, color, state, focus }
}

export function validSources(room: Snapshot, insight: Insight): boolean {
  const sources = new Set<string>()
  const firstSourceBySpeaker = new Map<string, number>()
  for (const citation of insight.citations) {
    if (Object.keys(citation).some((key) => key !== 'speechId') || sources.has(citation.speechId))
      return false
    const speech = room.speeches.find((entry) => entry.speechId === citation.speechId)
    if (!speech || speech.seq >= insight.seq) return false
    sources.add(speech.speechId)
    firstSourceBySpeaker.set(speech.guestId, Math.min(firstSourceBySpeaker.get(speech.guestId) ?? Infinity, speech.seq))
  }
  if (insight.withdrawnBy !== undefined) {
    const revision = room.speeches.find(speech => speech.speechId === insight.withdrawnBy)
    if (!revision || revision.seq >= insight.seq) return false
    const citedSeq = firstSourceBySpeaker.get(revision.guestId)
    if (citedSeq === undefined || revision.seq <= citedSeq) return false
  }
  return sources.size >= 2 && firstSourceBySpeaker.size >= 2
}

// A model can accidentally put its whole response object inside the summary string.
export function isNarrative(value: unknown): value is string {
  if (typeof value !== 'string' || !value.trim()) return false
  const text = value.trim()
  if (!text.startsWith('{') && !text.startsWith('[')) return true
  try {
    JSON.parse(text)
    return false
  } catch {
    return true
  }
}

// An unchanged cursor lets the transport retry a rejected frame or fetch a fresh snapshot.
export function applyEvent(room: Snapshot, frame: RoomEvent): Snapshot {
  const cursor = frame.id
  if (frame.data.roomId !== room.roomId || !Number.isSafeInteger(cursor) || cursor !== room.cursor + 1)
    return room
  if (room.state === 'ended') return room

  switch (frame.event) {
    case 'room.state': {
      const { state } = frame.data
      if (state === 'live' && room.startSeq === null) return room
      if (state !== 'live' && (room.guests.length || room.startSeq !== null)) return room
      return { ...room, cursor, state, failure: null }
    }
    case 'roster.ready': {
      const { guests } = frame.data
      if (room.state !== 'generating' || guests.length !== room.expertCount + 1) return room
      if (
        guests.filter((g) => g.role === 'host').length !== 1 ||
        new Set(guests.map((g) => g.guestId)).size !== guests.length
      )
        return room
      return { ...room, cursor, state: 'awaiting_confirmation', guests: guests.map(publicGuest) }
    }
    case 'room.started': {
      if (room.state !== 'awaiting_confirmation' || room.startSeq !== null || frame.data.startSeq !== cursor)
        return room
      return { ...room, cursor, startSeq: cursor, state: 'live' }
    }
    case 'guest.state': {
      const { guestId, state, focus } = frame.data
      if (room.state !== 'live' || !room.guests.some((g) => g.guestId === guestId)) return room
      return {
        ...room,
        cursor,
        guests: room.guests.map((g) => (g.guestId === guestId ? { ...g, state, focus } : g)),
      }
    }
    case 'speech.published': {
      const { speechId, guestId, text, seq } = frame.data.speech
      if (room.state !== 'live' || seq !== cursor || !room.guests.some((g) => g.guestId === guestId))
        return room
      if (!text.trim() || room.speeches.some((s) => s.speechId === speechId)) return room
      return { ...room, cursor, speeches: [...room.speeches, { speechId, guestId, text, seq }] }
    }
    case 'insight.published': {
      const { insight } = frame.data
      const { insightId, kind, text, seq, withdrawnBy } = insight
      if (
        room.state !== 'live' ||
        seq !== cursor ||
        !text.trim()
      )
        return room
      if (!validSources(room, insight)) return room
      if (withdrawnBy !== undefined) {
        const original = room.insights.find(item => item.insightId === insightId)
        if (!original || original.withdrawnBy !== undefined || original.kind !== kind || original.text !== text ||
          original.citations.length !== insight.citations.length ||
          !original.citations.every((source, i) => source.speechId === insight.citations[i].speechId)) return room
      }
      const citations = insight.citations.map(({ speechId }) => ({ speechId }))
      const previous = room.insights.filter((item) => item.insightId !== insightId)
      const published = { insightId, kind, text, citations, seq, ...(withdrawnBy === undefined ? {} : { withdrawnBy }) }
      return { ...room, cursor, insights: [...previous, published] }
    }
    case 'room.ended': {
      const { summary } = frame.data
      if (room.state !== 'live' || !isNarrative(summary)) return room
      return { ...room, cursor, state: 'ended', summary }
    }
    case 'room.failed': {
      const { stage, message } = frame.data.failure
      if (
        (stage === 'generation' && room.state !== 'generating') ||
        (stage === 'live' && room.state !== 'live')
      )
        return room
      return { ...room, cursor, state: 'failed', failure: { stage, message } }
    }
  }
}
