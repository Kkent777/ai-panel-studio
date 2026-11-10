import { useCallback, useEffect, useState } from 'react'
import type { Guest } from './discussion'

export const guestStateDwellMs = 1500
export type GuestCue = Pick<Guest, 'guestId' | 'focus'> & { state: 'ready' | 'speaking'; turn: number }

export function useGuestPresentation() {
  const [queue, setQueue] = useState<GuestCue[]>([])
  const active = queue[0]

  useEffect(() => {
    if (!active) return
    let timer: number
    const paint = requestAnimationFrame(() => {
      timer = window.setTimeout(() => {
        setQueue(pending => pending[0] === active ? pending.slice(1) : pending)
      }, guestStateDwellMs)
    })
    return () => {
      cancelAnimationFrame(paint)
      clearTimeout(timer)
    }
  }, [active])

  const present = useCallback((cue: GuestCue) => {
    setQueue(pending => {
      // Preserve the turn being read and the most recent one when several arrive together.
      const keep = cue.state === 'ready' ? pending.filter(item => item.turn === pending[0]?.turn) : pending
      return [...keep, cue]
    })
  }, [])
  const clear = useCallback(() => setQueue(pending => pending.length ? [] : pending), [])
  return { active, present, clear }
}
