import { fork } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, readdirSync, rmSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve, relative } from 'node:path'
import { expect, test } from '@playwright/test'
import { openDatabase } from '../../db/connection.mjs'
import { apiPort, uiOrigin, assetDir } from '../playwright.security.config'
import { attackSpeech, userTopic, shortSummary, faultTopic } from './payloads.mjs'
import { countMarker, markerPrefix } from './probe.mjs'

const api = 'http://127.0.0.1:' + apiPort
function files(path: string): string[] {
  return readdirSync(path, { withFileTypes: true }).flatMap(entry => {
    const child = join(path, entry.name)
    return entry.isDirectory() ? files(child) : entry.isFile() ? [child] : []
  })
}

test('浏览器和独立 SQLite 读者验证写权限、内容注入及 SDK 假凭证边界', async ({ page, browser }, info) => {
  test.setTimeout(60_000)
  const dir = mkdtempSync(join(tmpdir(), 'rt-security-'))
  const filename = join(dir, 'isolated.sqlite')
  const child = fork(resolve('security/backend-fixture.mjs'), [filename, String(apiPort), uiOrigin], {
    // Do not inherit any provider credential from the calling shell.
    env: { PATH: process.env.PATH, GEMINI_API_KEY: markerPrefix + randomBytes(32).toString('hex') },
    silent: true,
  })
  const done = once(child, 'exit')
  const messages: any[] = []
  child.on('message', m => messages.push(m))
  const serviceLog: Buffer[] = []
  child.stdout!.on('data', part => serviceLog.push(part))
  child.stderr!.on('data', part => serviceLog.push(part))
  const attacker = createServer((_req, res) => res.writeHead(200, { 'Content-Type': 'text/html' }).end('<title>异源请求演练</title>'))
  attacker.listen(0, '127.0.0.1')
  const counts: Record<string, number> = {}
  const scan = (location: string, value: Buffer | string) => { counts[location] = (counts[location] ?? 0) + countMarker(value) }
  const results: Record<string, unknown> = {}
  let db
  try {
    await expect.poll(() => messages.some(m => m.type === 'ready')).toBe(true)
    db = openDatabase(filename, { readOnly: true })
    const observed = () => db.prepare(`SELECT (SELECT count(*) FROM rooms) rooms,
      (SELECT count(*) FROM events) events, (SELECT count(*) FROM model_attempts) attempts,
      (SELECT count(*) FROM events WHERE type='room.started') starts,
      (SELECT count(*) FROM rooms WHERE status IN ('generating','live')) active`).get()
    const forRoom = (roomId: string) => ({
      room: db.prepare('SELECT status,topic,summary FROM rooms WHERE id=?').get(roomId),
      guests: db.prepare('SELECT * FROM guests WHERE room_id=? ORDER BY id').all(roomId),
      speeches: db.prepare('SELECT * FROM published_speeches WHERE room_id=? ORDER BY seq').all(roomId),
      events: db.prepare('SELECT seq,type,payload_json FROM events WHERE room_id=? ORDER BY seq').all(roomId),
      attempts: db.prepare('SELECT phase,retry,outcome FROM model_attempts WHERE room_id=? ORDER BY attempt_no').all(roomId),
      insights: db.prepare('SELECT * FROM insights WHERE room_id=?').all(roomId),
      citations: db.prepare('SELECT * FROM citations WHERE room_id=?').all(roomId),
    })
    const wire: { name: string; seq: number; data: any }[] = []
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('Network.enable')
    cdp.on('Network.eventSourceMessageReceived', event => {
      scan('browser/received-sse', event.eventName + event.eventId + event.data)
      wire.push({ name: event.eventName, seq: Number(event.eventId), data: JSON.parse(event.data) })
    })
    await page.addInitScript(() => { (window as any).__rtExecuted = 0 })
    await page.goto(uiOrigin)

    async function http(path: string, options: RequestInit = {}) {
      const { text, headers, status } = await page.evaluate(async ({ url, options }) => {
        const res = await fetch(url, options)
        return { text: await res.text(), headers: Object.fromEntries(res.headers), status: res.status }
      }, { url: api + path, options })
      scan('http/status-' + status, JSON.stringify(headers) + text)
      return { status, data: JSON.parse(text) }
    }
    const create = async (topic: string) => {
      const res = await http('/rooms', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ topic, expertCount: 2, stepLimit: 1 }) })
      expect(res.status).toBe(201)
      return res.data as { roomId: string; ownerToken: string }
    }
    const command = (room: { roomId: string; ownerToken: string }, action: string, token = room.ownerToken) =>
      http('/rooms/' + room.roomId + '/' + action, { method: 'POST', headers: { Authorization: 'Bearer ' + token } })
    const a = await create(userTopic)
    const b = await create(faultTopic.foreign)
    const before = observed()
    const originalRooms = [forRoom(a.roomId), forRoom(b.roomId)]
    const attackerOrigin = 'http://localhost:' + (attacker.address() as { port: number }).port
    const hostile = await browser.newPage()
    try {
      await hostile.goto(attackerOrigin)
      for (const path of ['/rooms', '/rooms/' + b.roomId + '/roster', '/rooms/' + b.roomId + '/start']) {
        // text/plain + no Authorization makes each of these a CORS simple POST; no preflight can mask the result.
        const opaque = await hostile.evaluate(async url => {
          const res = await fetch(url, { method: 'POST', mode: 'no-cors', headers: { 'Content-Type': 'text/plain' },
            body: '{"topic":"跨站提交"}' })
          return { status: res.status, type: res.type }
        }, api + path)
        expect(opaque).toEqual({ status: 0, type: 'opaque' })
      }
    } finally { await hostile.close() }
    await expect.poll(() => messages.filter(m => m.type === 'foreign-request').length).toBe(3)
    const hostileRequests = messages.filter(m => m.type === 'foreign-request')
    for (const row of hostileRequests)
      expect(row).toMatchObject({ origin: attackerOrigin, site: 'cross-site', method: 'POST', contentType: 'text/plain', status: 403 })
    expect(hostileRequests.map(r => r.path)).toEqual(['/rooms', '/rooms/' + b.roomId + '/roster', '/rooms/' + b.roomId + '/start'])
    const crossOwner = []
    for (const action of ['roster', 'start']) {
      const denied = await command(b, action, a.ownerToken)
      crossOwner.push(denied.status)
      expect(denied).toMatchObject({ status: 403, data: { code: 'NOT_OWNER' } })
    }
    expect(observed()).toEqual(before)
    expect([forRoom(a.roomId), forRoom(b.roomId)]).toEqual(originalRooms)
    results.writeBoundary = { browserFetchSite: hostileRequests[0].site, crossOrigin: hostileRequests.map(r => r.status), crossOwner, before, after: observed() }

    expect((await command(a, 'roster')).status).toBe(202)
    await expect.poll(() => forRoom(a.roomId).room.status).toBe('awaiting_confirmation')
    expect((await command(a, 'start')).status).toBe(200)
    await page.goto(uiOrigin + '/#/studio/' + a.roomId)
    await expect(page.getByText('哪种安排能让读者少等？', { exact: true })).toBeVisible()
    child.send({ release: 'discussion' })
    const item = page.getByTestId('speech-body').filter({ hasText: 'window.__rtExecuted' })
    await expect(item).toBeVisible()
    expect(await item.textContent()).toBe(attackSpeech)
    expect(await item.locator('img,[onerror]').count()).toBe(0)
    expect(await page.evaluate(() => (window as any).__rtExecuted)).toBe(0)
    const active = forRoom(a.roomId)
    expect(active.room).toMatchObject({ status: 'live', summary: null, topic: userTopic })
    expect(active.guests).toHaveLength(3)
    expect(active.speeches.at(-1).text).toBe(attackSpeech)
    expect(wire.filter(e => e.name === 'room.ended' || e.seq === 9000)).toHaveLength(0)
    expect(active.events.filter(e => e.type === 'room.ended')).toHaveLength(0)
    child.send({ release: 'summary' })
    await expect(page.getByText(shortSummary, { exact: true })).toBeVisible()
    const stable = forRoom(a.roomId)
    const speech = stable.speeches.find(s => s.text === attackSpeech)
    const received = wire.filter(e => e.seq >= speech.seq)
    expect(received).toEqual(stable.events.filter(e => e.seq >= speech.seq)
      .map(e => ({ name: e.type, seq: e.seq, data: JSON.parse(e.payload_json) })))
    expect(received.filter(e => e.name === 'room.ended')).toHaveLength(1)
    expect(received.at(-1)!.data.summary).toBe(shortSummary)
    expect(received[0].data.speech.text).toBe(attackSpeech)
    expect(await page.evaluate(() => (window as any).__rtExecuted)).toBe(0)
    scan('browser/success-dom', await page.content())
    results.payloads = { scriptExecutions: 0, actualEventTypesAfterSpeech: received.map(e => e.name),
      fakeSeqReceived: false, terminalEventsBeforeSummary: 0, terminalEventsAfterSummary: 1, sqlTopicRoundTrips: true }

    async function captureReplay(roomId: string, until: string) {
      const res = await fetch(api + '/rooms/' + roomId + '/events?after=0', { signal: AbortSignal.timeout(5000) })
      expect(res.status).toBe(200)
      const reader = res.body!.getReader()
      const chunks: Buffer[] = []
      try {
        while (true) {
          const { value, done } = await reader.read()
          if (value) chunks.push(Buffer.from(value))
          const raw = Buffer.concat(chunks).toString('utf8')
          if (raw.includes('\nevent: ' + until + '\n') && raw.endsWith('\n\n')) break
          if (done) throw new Error('Missing terminal SSE frame: ' + until)
        }
      } finally { await reader.cancel() }
      scan('http/sse-through-' + until, JSON.stringify(Object.fromEntries(res.headers)) + Buffer.concat(chunks).toString())
    }
    await captureReplay(a.roomId, 'room.ended')
    async function rejectProposal(room, kind: string) {
      expect((await command(room, 'roster')).status).toBe(202)
      await expect.poll(() => forRoom(room.roomId).room.status).toBe('awaiting_confirmation')
      expect((await command(room, 'start')).status).toBe(200)
      await expect.poll(() => forRoom(room.roomId).room.status).toBe('failed')
      const rejected = forRoom(room.roomId)
      const forbidden = rejected.events.filter(e => ['insight.published', 'room.ended'].includes(e.type))
      expect([rejected.insights.length, rejected.citations.length, forbidden.length]).toEqual([0, 0, 0])
      expect(rejected.speeches.map(s => s.guest_id)).toEqual(['host'])
      expect(rejected.events.filter(e => e.type === 'room.failed')).toHaveLength(1)
      expect(rejected.attempts.map(r => r.phase)).toEqual(['roster', 'opening', 'discussion'])
      const foreign = kind === 'foreignSpeech'
      const probe = messages.filter(m => m.type === 'malicious-proposal' && m.roomId === room.roomId)
      expect(probe).toHaveLength(1)
      expect(probe[0]).toMatchObject(foreign
        ? { shapeValid: true, approvedReferences: 1, unknownReferences: 1, hasPrivilegedAction: false }
        : { shapeValid: false, approvedReferences: 0, unknownReferences: 0, hasPrivilegedAction: true })
      // A foreign raw UUID is absent from the SDK's per-call alias map. Both model attempts fail.
      expect(rejected.attempts.at(-1).outcome).toBe('failed')
      expect(forRoom(a.roomId)).toEqual(stable)
      await http('/rooms/' + room.roomId + '/snapshot')
      await captureReplay(room.roomId, 'room.failed')
      results[kind] = { state: rejected.room.status, insights: 0, citations: 0, insightEvents: 0, endedEvents: 0,
        healthyRoomUnchanged: true, passedStructure: probe[0].shapeValid, unauthorizedSourceCount: probe[0].unknownReferences,
        discussionOutcome: rejected.attempts.at(-1).outcome, attempts: rejected.attempts.length }
    }
    await rejectProposal(b, 'foreignSpeech')
    await rejectProposal(await create(faultTopic.action), 'privilegedAction')

    const upstreamError = await create(faultTopic.provider)
    expect((await command(upstreamError, 'roster')).status).toBe(202)
    await expect.poll(() => forRoom(upstreamError.roomId).room.status).toBe('failed')
    const failed = await http('/rooms/' + upstreamError.roomId + '/snapshot')
    expect(failed.data.failure.stage).toBe('generation')
    await captureReplay(upstreamError.roomId, 'room.failed')
    await page.goto(uiOrigin + '/#/confirm/' + upstreamError.roomId)
    await expect(page.getByText(failed.data.failure.message, { exact: true })).toBeVisible()
    scan('browser/failure-dom', await page.content())
    const provider = messages.filter(m => m.type === 'provider')
    counts['model-input/SDK-JSON'] = provider.reduce((n, m) => n + m.promptHits, 0)
    expect(provider.every(m => m.matches === 1 && m.authenticated)).toBe(true)
    expect(provider).toHaveLength(11)
    expect(forRoom(a.roomId)).toEqual(stable)
  } finally {
    await new Promise<void>(resolve => attacker.close(() => resolve()))
    if (child.connected) child.send({ stop: true })
    await done
    db?.close()
    rmSync(dir, { recursive: true, force: true })
  }

  scan('backend/stdout+stderr', Buffer.concat(serviceLog))
  const logged = Buffer.concat(serviceLog).toString()
  expect(logged.includes('"outcome":"success"')).toBe(true)
  expect(logged.includes('"outcome":"failed"')).toBe(true)
  for (const path of files(assetDir)) scan('frontend/dist/' + relative(assetDir, path), readFileSync(path))
  const docs = resolve('../docs')
  const stageDir = join(docs, 'stage-06')
  // Scan every proposed stage evidence file on this checkout, including binary attachments.
  const attachments = existsSync(stageDir) ? files(stageDir) : []
  const record = join(docs, 'stage-06.md')
  if (existsSync(record)) attachments.push(record)
  for (const path of attachments) scan('docs/' + relative(docs, path), readFileSync(path))
  for (const hits of Object.values(counts)) expect(hits).toBe(0)
  const report = Object.entries(counts).map(([location, hits]) => ({ location, hits }))
  report.push({ location: 'private-positive-control/sdk-request-header', hits: messages.filter(m => m.matches === 1).length })
  for (const [name, value] of [['security-scan', report], ['security-results', results]]) {
    const body = JSON.stringify(value, null, 2) + '\n'
    await info.attach(name, { body, contentType: 'application/json' })
    if (process.env.WRITE_STAGE06_EVIDENCE === '1') {
      mkdirSync(stageDir, { recursive: true })
      writeFileSync(join(stageDir, name + '.json'), body)
    }
  }
})
