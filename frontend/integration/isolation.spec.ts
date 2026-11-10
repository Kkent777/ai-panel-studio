import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import type { ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { initializeSchema, openDatabase } from '../../db/connection.mjs'
import { createEngine } from '../../backend/engine.mjs'
import { createRoomServer } from '../../backend/http.mjs'
import { apiPort, uiOrigin } from '../playwright.live.config'
import { expectPersistedFrame, observeEventSource, prepareRoom, publicFrame } from './browser-room'

const topic = '周末客服应该保留常规人工席，还是只提供紧急回拨？'
const names = ['松桥站', '河湾站']
function script(station: string) {
  const opening = `${station}的周末服务该留下哪种人工接待？`
  const first = `我建议${station}周六保留一个常规人工席，让普通来电也有人接。`
  const second = `我反对${station}周六保留一个常规人工席。我建议周六只提供紧急回拨，普通来电留到周一。`
  const finding = `双方对是否${station}周六保留一个常规人工席意见不同。`
  const summary = '本场分歧：' + finding
  const followUps = ['谁判断紧急来电？', '普通来电如何登记？', '谁复核错分的工单？', '何时复盘值班安排？']
    .map(question => station + '，' + question)
  return { opening, first, second, finding, summary, followUps }
}

function twoRoomModel() {
  const first = Promise.withResolvers<void>()
  const drop = Promise.withResolvers<void>()
  const fourth = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  const rooms = new Map<string, string>()
  const calls = new Map<string, { roster: number; opening: number; discussion: number; summary: number }>()
  return {
    first, drop, fourth, finish, calls,
    model: {
      async generateRoster({ roomId, topic: input, expertCount }) {
        expect(input).toBe(topic)
        expect(expertCount).toBe(2)
        const station = names[rooms.size]
        rooms.set(roomId, station)
        calls.set(roomId, { roster: 1, opening: 0, discussion: 0, summary: 0 })
        return [
          ['host', 'host', '许遥', '主持人', '追问席位分配。', '#445588'],
          ['manager', 'expert', '林岚', '客服主管', '保留人工席。', '#20675A'],
          ['operator', 'expert', '程砚', '值班组长', '只接紧急回拨。', '#9A533F'],
        ].map(([id, role, name, title, stance, color]) => ({ id, role, name, occupation: title, title, stance, color }))
      },
      async open({ roomId }) {
        calls.get(roomId)!.opening++
        return { id: 'opening', speakerId: 'host', text: script(rooms.get(roomId)!).opening }
      },
      async discuss({ roomId, transcript }) {
        const station = rooms.get(roomId)!
        const turn = ++calls.get(roomId)!.discussion
        if (station === names[0] && turn === 1) await first.promise
        if (station === names[0] && turn === 2) await drop.promise
        if (turn === 4) await fourth.promise
        const texts = script(station)
        const candidates = turn <= 2 ? [{
          id: 'offer-' + turn, speakerId: turn === 1 ? 'manager' : 'operator',
          intent: turn === 1 ? 'supplement' : 'rebut', replyTo: transcript.at(-1).speechId,
          text: turn === 1 ? texts.first : texts.second,
        }] : []
        const insights = turn === 3 ? [{
          kind: 'disagreement', text: texts.finding,
          sourceIds: [texts.first, texts.second].map(text => transcript.find(s => s.text === text).speechId),
        }] : []
        return { candidates, insights, hostFollowUp: turn < 3 ? null : {
          id: 'follow-' + turn, speakerId: 'host', text: texts.followUps[turn - 3],
        } }
      },
      async summarize({ roomId }) {
        calls.get(roomId)!.summary++
        await finish.promise
        return script(rooms.get(roomId)!).summary
      },
    },
  }
}

async function confirm(page: Page) {
  await page.getByRole('button', { name: '确认开播', exact: true }).click()
  await expect(page).toHaveURL(/#\/studio\//)
}
async function source(page: Page, side: string, expected) {
  const button = page.getByRole('button', { name: '查看' + side + '原话' })
  await button.focus()
  await button.press('Enter')
  const anchor = page.getByTestId('speech-' + expected.speechId)
  await expect(anchor).toBeFocused()
  await expect(anchor).toBeInViewport()
  await expect(anchor.getByTestId('speech-body')).toHaveText(expected.text)
  return { side, speechId: expected.speechId, text: expected.text }
}

test('同题双房并播，仅 A 断线重放与刷新溯源，B 持续推进', async ({ browser }, info) => {
  test.setTimeout(75_000)
  const directory = mkdtempSync(join(tmpdir(), 'roundtable-two-rooms-'))
  const filename = join(directory, 'live.sqlite')
  const db = openDatabase(filename)
  initializeSchema(db)
  const reader = openDatabase(filename, { readOnly: true })
  const control = twoRoomModel()
  const engine = createEngine({ db, model: control.model })
  const server = createRoomServer({ db, engine, origins: [uiOrigin] })
  const streams = new Map<string, Set<ServerResponse>>()
  const highWater = reader.prepare('SELECT room_id AS roomId, MAX(seq) AS seq FROM events GROUP BY room_id')
  const requests: { roomId: string; header: string | null; cursors: Record<string, number> }[] = []
  server.on('request', (req, res) => {
    const match = /^\/rooms\/([^/]+)\/events\?/.exec(req.url ?? '')
    if (!match) return
    const roomId = match[1]
    const connections = streams.get(roomId) ?? new Set()
    streams.set(roomId, connections)
    connections.add(res)
    res.once('close', () => connections.delete(res))
    const cursors = Object.fromEntries(highWater.all().map(row => [row.roomId, row.seq]))
    requests.push({ roomId, header: req.headers['last-event-id']?.toString() ?? null, cursors })
  })
  const contexts = await Promise.all(Array.from({ length: 3 }, () => browser.newContext({ baseURL: uiOrigin })))
  const [aPage, bPage, viewer] = await Promise.all(contexts.map(context => context.newPage()))
  const [aWire, bWire] = await Promise.all([observeEventSource(aPage), observeEventSource(bPage)])
  server.listen(apiPort, '127.0.0.1')
  await once(server, 'listening')
  const readEvents = reader.prepare('SELECT seq, type AS event, payload_json FROM events WHERE room_id=? AND seq>? AND seq<=? ORDER BY seq')
  const readAttempts = reader.prepare('SELECT phase, COUNT(*) AS n FROM model_attempts WHERE room_id=? GROUP BY phase')
  function persisted(roomId: string, after: number, until: number) {
    return readEvents.all(roomId, after, until).map(r => ({ seq: r.seq, event: r.event, data: JSON.parse(r.payload_json) }))
  }
  try {
    // Each owner visits the normal form in its own browser storage. Both rooms are ready before either starts.
    const a = await prepareRoom(aPage, topic, 2)
    const b = await prepareRoom(bPage, topic, 2)
    expect(a.roomId).not.toBe(b.roomId)
    const aText = script(names[0]), bText = script(names[1])
    await confirm(aPage)
    await confirm(bPage)
    expect([engine.snapshot(a.roomId).state, engine.snapshot(b.roomId).state]).toEqual(['live', 'live'])
    control.first.resolve()
    await expect(aPage.getByText(aText.first, { exact: true })).toBeVisible()
    await expect(bPage.getByText(bText.opening, { exact: true })).toBeVisible()
    const committed = engine.snapshot(a.roomId).cursor
    await expect.poll(() => Number(aWire.at(-1)?.id)).toBe(committed)
    // Read Chromium's last received ID, not the server cursor, to predict its reconnect header.
    const cut = Number(aWire.at(-1)!.id)
    const receivedBeforeDrop = aWire.length
    const bBeforeDrop = engine.snapshot(b.roomId).cursor
    expect(streams.get(a.roomId)?.size).toBe(1)
    expect(streams.get(b.roomId)?.size).toBe(1)
    for (const stream of streams.get(a.roomId)!) stream.destroy()
    control.drop.resolve()
    await expect.poll(() => [...control.calls.values()].some(calls => calls.discussion === 4)).toBe(true)
    await expect(bPage.getByText(bText.first, { exact: true })).toBeVisible()
    await expect.poll(() => requests.filter(r => r.roomId === a.roomId && r.header !== null), { timeout: 15_000 })
      .toHaveLength(1)
    const reconnect = requests.find(r => r.roomId === a.roomId && r.header !== null)!
    expect(reconnect.header).toBe(String(cut))
    const bDuringGap = reconnect.cursors[b.roomId]
    expect(bDuringGap).toBeGreaterThan(bBeforeDrop)
    const gap = persisted(a.roomId, cut, reconnect.cursors[a.roomId])
    expect(gap.map(f => f.event)).toContain('insight.published')
    await expect.poll(() => aWire.length - receivedBeforeDrop).toBe(gap.length)
    expect(aWire.slice(receivedBeforeDrop).map(publicFrame)).toEqual(gap)
    expect(gap.map(f => f.seq)).toEqual(gap.map((_, i) => cut + i + 1))
    expect(requests.filter(r => r.roomId === b.roomId && r.header !== null)).toEqual([])

    // No model call advances during these reads or repeated confirmation requests.
    const beforeReads = [...control.calls.values()].map(c => ({ ...c }))
    for (const [page, owner] of [[aPage, a], [bPage, b]] as const) {
      const receipt = await page.evaluate(async ({ url, token }) => {
        const res = await fetch(url, { method: 'POST', headers: { Authorization: 'Bearer ' + token } })
        return { status: res.status, body: await res.json() }
      }, { url: 'http://127.0.0.1:' + apiPort + '/rooms/' + owner.roomId + '/start', token: owner.ownerToken })
      expect(receipt).toEqual({ status: 200, body: {
        roomId: owner.roomId, state: 'live', startSeq: engine.snapshot(owner.roomId).startSeq, replayed: true,
      } })
    }
    await viewer.goto(aPage.url())
    await expect(viewer.getByText(aText.finding, { exact: true })).toBeVisible()
    const refresh = aPage.waitForResponse(r => new URL(r.url()).pathname === '/rooms/' + a.roomId + '/snapshot')
    await aPage.reload()
    const fresh = await (await refresh).json()
    expect(fresh.state).toBe('live')
    expect(fresh.insights.map(i => i.text)).toEqual([aText.finding])
    await expect(aPage.getByText(aText.finding, { exact: true })).toBeVisible()
    const ids = fresh.insights[0].citations.map(c => c.speechId)
    const sources = ids.map(id => fresh.speeches.find(s => s.speechId === id))
    expect(sources.map(s => [s.guestId, s.text])).toEqual([['manager', aText.first], ['operator', aText.second]])
    const anchors = [await source(aPage, '甲方', sources[0]), await source(aPage, '乙方', sources[1])]
    expect([...control.calls.values()]).toEqual(beforeReads)

    control.fourth.resolve()
    await expect(bPage.getByText(bText.followUps[1], { exact: true })).toBeVisible()
    const bAfterRefresh = Number(bWire.at(-1)!.id)
    expect(bAfterRefresh).toBeGreaterThan(bDuringGap)
    expect([engine.snapshot(a.roomId).state, engine.snapshot(b.roomId).state]).toEqual(['live', 'live'])
    await expect(aPage.getByTestId('speech-' + sources[1].speechId)).toBeFocused()
    control.finish.resolve()
    await expect(aPage.getByText(aText.summary, { exact: true })).toBeVisible()
    await expect(bPage.getByText(bText.summary, { exact: true })).toBeVisible()
    await expect(viewer.getByText(aText.summary, { exact: true })).toBeVisible()
    await engine.drain()

    const roomResults = []
    for (const [page, roomId, text, other, wire] of [
      [aPage, a.roomId, aText, bText, aWire], [bPage, b.roomId, bText, aText, bWire],
    ] as const) {
      const snapshot = engine.snapshot(roomId)
      const all = persisted(roomId, 0, snapshot.cursor)
      expect(snapshot.speeches.map(s => s.text)).toEqual([text.opening, text.first, text.second, ...text.followUps])
      expect(snapshot.insights.map(i => i.text)).toEqual([text.finding])
      expect(snapshot.insights[0].citations.map(c => snapshot.speeches.find(s => s.speechId === c.speechId)?.text))
        .toEqual([text.first, text.second])
      expect([snapshot.state, snapshot.summary]).toEqual(['ended', text.summary])
      expect(all.map(r => r.seq)).toEqual(all.map((_, i) => i + 1))
      expect(all.filter(r => r.event === 'room.started')).toHaveLength(1)
      expect(all.filter(r => r.event === 'room.ended')).toHaveLength(1)
      expect(all.filter(r => r.event === 'speech.published').map(f => f.data.speech)).toEqual(snapshot.speeches)
      expect(all.filter(r => r.event === 'insight.published').map(f => f.data.insight)).toEqual(snapshot.insights)
      expect(wire.length).toBeGreaterThan(0)
      for (const frame of wire) expectPersistedFrame(frame, all[Number(frame.id) - 1])
      await expect(page.getByText(other.first, { exact: true })).toHaveCount(0)
      await expect(page.getByText(other.finding, { exact: true })).toHaveCount(0)
      await expect(page.getByText(other.summary, { exact: true })).toHaveCount(0)
      const attempts = Object.fromEntries(readAttempts.all(roomId).map(r => [r.phase, r.n]))
      expect(attempts).toEqual({ roster: 1, opening: 1, discussion: 6, summary: 1 })
      expect(control.calls.get(roomId)).toEqual(attempts)
      roomResults.push({ roomId, startedSeq: snapshot.startSeq, endedSeq: snapshot.cursor, publishedSpeeches: snapshot.speeches.length, finding: text.finding,
        citations: snapshot.insights[0].citations, summary: text.summary, cursor: snapshot.cursor, attempts })
    }
    const bReconnects = requests.filter(r => r.roomId === b.roomId && r.header !== null).length
    expect(bReconnects).toBe(0)
    const report = { topic, roomResults, a: { lastReceived: cut, lastEventId: reconnect.header,
      atReconnect: reconnect.cursors[a.roomId], replayComparedToSQLite: gap.map(({ seq, event }) => ({ seq, event })),
      refreshedCursor: fresh.cursor, keyboardFocus: anchors },
      b: { beforeDisconnect: bBeforeDrop, whileADisconnected: bDuringGap, afterARefresh: bAfterRefresh, nativeReconnects: bReconnects } }
    const body = JSON.stringify(report, null, 2) + '\n'
    await info.attach('two-live-rooms.json', { body, contentType: 'application/json' })
    if (process.env.ROUNDTABLE_ISOLATION_EVIDENCE) writeFileSync(process.env.ROUNDTABLE_ISOLATION_EVIDENCE, body)
  } finally {
    control.first.resolve(); control.drop.resolve(); control.fourth.resolve(); control.finish.resolve()
    await engine.shutdown()
    await Promise.all(contexts.map(context => context.close()))
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    reader.close()
    db.close()
    rmSync(directory, { recursive: true, force: true })
  }
})
