import { once } from 'node:events'
import type { ServerResponse } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { openDatabase, initializeSchema } from '../../db/connection.mjs'
import { createEngine } from '../../backend/engine.mjs'
import { createRoomServer } from '../../backend/http.mjs'
import { apiPort, uiOrigin } from '../playwright.live.config'

const topic = '社区雨伞应该当晚归还，还是允许借到次日？'
const immediate = '我主张当晚归还，让明早的借用人有伞可取。'
const tomorrow = '我主张次日归还，晚班居民今晚还需要用伞。'
const finding = '双方对雨伞最迟应在当晚还是次日归还有分歧。'
const summary = '值班员先登记两种归还时间，两周后根据次日缺伞次数再排班。'

test('自拟题经真实 HTTP 和 SSE 从阵容走到收尾，并从浏览器原话反查已选候选', async ({ page, browser }, info) => {
  const dir = mkdtempSync(join(tmpdir(), 'roundtable-browser-'))
  const db = openDatabase(join(dir, 'rooms.sqlite'))
  initializeSchema(db)
  const firstTurn = Promise.withResolvers<void>()
  const secondTurn = Promise.withResolvers<void>()
  const lastTurn = Promise.withResolvers<void>()
  const calls = { roster: 0, opening: 0, discussion: 0, summary: 0 }
  const model = {
    async generateRoster(input) {
      expect(input.topic).toBe(topic)
      calls.roster++
      return [
        ['host', 'host', '邵禾', '社区记者', '核实两种归还方案。', '#516878'],
        ['keeper', 'expert', '丁明', '借伞站值班员', '当晚收伞。', '#26705A'],
        ['rider', 'expert', '方晴', '晚班公交司机', '次日交还。', '#A95D42'],
      ].map(([id, role, name, title, stance, color]) => ({ id, role, name, title, stance, color }))
    },
    async open() {
      calls.opening++
      return { id: 'intro', speakerId: 'host', text: '晚班居民遇雨时，社区雨伞该借多久？' }
    },
    async discuss({ transcript }) {
      const turn = ++calls.discussion
      if (turn === 1) await firstTurn.promise
      if (turn === 2) await secondTurn.promise
      const replyTo = transcript.at(-1).speechId
      const candidates = turn <= 2 ? [{
        id: 'offer-' + turn, speakerId: turn === 1 ? 'keeper' : 'rider',
        intent: turn === 1 ? 'supplement' : 'rebut', replyTo, text: turn === 1 ? immediate : tomorrow,
      }] : []
      const insights = turn === 3 ? [{
        kind: 'disagreement', text: finding,
        sourceIds: [immediate, tomorrow].map(text => transcript.find(s => s.text === text).speechId),
      }] : []
      return { candidates, insights, hostFollowUp: {
        id: 'follow-' + turn, speakerId: 'host', text: ['要记下谁的还伞时间？','次日缺伞由谁补？','遇到暴雨怎样延期？','先在哪个站试行？'][Math.max(0,turn-3)],
      } }
    },
    async summarize() { calls.summary++; await lastTurn.promise; return summary },
  }
  const engine = createEngine({ db, model })
  const server = createRoomServer({ db, engine, origins: [uiOrigin] })
  const streams = new Set<ServerResponse>()
  const resumed: string[] = []
  server.on('request', (req, res) => {
    if (!req.url?.includes('/events?')) return
    streams.add(res)
    res.once('close', () => streams.delete(res))
    if (req.headers['last-event-id']) resumed.push(String(req.headers['last-event-id']))
  })
  const wire: { id: string; event: string; data: string }[] = []
  const network = await page.context().newCDPSession(page)
  await network.send('Network.enable')
  network.on('Network.eventSourceMessageReceived', e => wire.push({ id: e.eventId, event: e.eventName, data: e.data }))
  server.listen(apiPort, '127.0.0.1')
  await once(server, 'listening')
  try {
    await page.goto('/')
    await page.getByRole('button', { name: '新建讨论', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('textbox', { name: '讨论议题' }).fill(topic)
    await dialog.getByRole('spinbutton', { name: '专家人数' }).fill('2')
    await dialog.getByRole('button', { name: '生成嘉宾阵容' }).click()
    await expect(page.getByRole('list', { name: '嘉宾阵容' }).getByRole('listitem')).toHaveCount(3)
    await page.getByRole('button', { name: '确认开播' }).click()
    await expect(page).toHaveURL(/#\/studio\//)
    await expect(page.getByText('晚班居民遇雨时，社区雨伞该借多久？', { exact: true })).toBeVisible()
    // The opening may arrive via the first snapshot. Following turns must arrive on the real EventSource.
    firstTurn.resolve()
    await expect(page.getByText(immediate, { exact: true })).toBeVisible()
    // Break only the stream. Chromium will reconnect itself while the room continues to advance.
    const beforeDrop = engine.snapshot(page.url().split('/').at(-1)!).cursor
    await expect.poll(() => wire.some(frame => frame.id === String(beforeDrop))).toBe(true)
    for (const stream of streams) stream.destroy()
    secondTurn.resolve()
    await expect.poll(() => resumed, { timeout: 10000 }).toContain(String(beforeDrop))
    await expect(page.getByText(immediate, { exact: true })).toHaveCount(1)
    await expect(page.getByText(finding, { exact: true })).toBeVisible()
    await page.getByRole('button', { name: '查看乙方原话' }).press('Enter')
    const speech = page.locator('article:focus')
    await expect(speech.getByTestId('speech-body')).toHaveText(tomorrow)
    const speechId = (await speech.getAttribute('id'))!.slice('speech-'.length)
    const roomId = page.url().split('/').at(-1)!
    const row = db.prepare(`SELECT s.room_id AS roomId, s.id AS speechId, s.seq, s.text, s.guest_id AS guestId,
      c.request_cursor AS requestCursor, c.candidate_id AS candidateId, c.intent, c.decision, c.text AS candidateText
      FROM published_speeches s JOIN model_candidates c ON c.room_id=s.room_id AND c.speech_id=s.id
      WHERE s.room_id=? AND s.id=?`).get(roomId, speechId)
    expect(row).toMatchObject({ roomId, speechId, text: tomorrow, guestId: 'rider', candidateId: 'offer-2',
      candidateText: tomorrow, intent: 'rebut', decision: 'selected' })
    const stored = db.prepare('SELECT payload_json FROM events WHERE room_id=? AND seq=?').get(roomId, row.seq)
    const frame = wire.find(e => e.event === 'speech.published' && e.id === String(row.seq))
    expect(JSON.parse(frame!.data)).toEqual(JSON.parse(stored.payload_json))
    expect(JSON.parse(frame!.data).speech).toMatchObject({ speechId, text: tomorrow })
    expect(frame!.data).not.toContain('candidateId')
    expect(engine.snapshot(roomId).state).toBe('live')

    lastTurn.resolve()
    await expect(page.getByText(summary, { exact: true })).toBeVisible()
    await page.reload()
    await expect(page.getByText(summary, { exact: true })).toBeVisible()
    const viewer = await browser.newPage()
    try {
      await viewer.goto(page.url())
      await expect(viewer.getByText(summary, { exact: true })).toBeVisible()
    } finally { await viewer.close() }
    expect(calls).toEqual({ roster: 1, opening: 1, discussion: 6, summary: 1 })
    const evidence = { ...row, frame: JSON.parse(frame!.data), calls, reconnectCursor: resumed.at(-1), refreshedSummary: summary }
    await info.attach('room-to-candidate.json', { body: JSON.stringify(evidence, null, 2), contentType: 'application/json' })
    console.log('ROOM_TRACE', JSON.stringify(evidence))
  } finally {
    firstTurn.resolve()
    secondTurn.resolve()
    lastTurn.resolve()
    await engine.shutdown()
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
