import { once } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import type { ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { initializeSchema, openDatabase } from '../../db/connection.mjs'
import { createEngine } from '../../backend/engine.mjs'
import { createRoomServer } from '../../backend/http.mjs'
import { observeEventSource, prepareRoom } from '../integration/browser-room'
import { apiPort, uiOrigin } from '../playwright.occupation.config'

const doctorSpeech = '我反对随到随走。我主张整点发车，夜班交接的人才能估算等多久。'
const finding = '两位嘉宾对是否随到随走有分歧。'
type CardFrame = { at: number; state: string; driverState: string; name: string; focus: string; speech: boolean; insight: boolean; summary: boolean; anchor: string }
declare global {
  interface Window { cardFrames: CardFrame[] }
}

function recordCards({ doctorSpeech, finding }: { doctorSpeech: string; finding: string }) {
  window.cardFrames = []
  // A card below the fold or behind a mobile tab does not count. Hit-test the actual text.
  function visibleText(element: Element | null | undefined) {
    if (!element) return ''
    const range = document.createRange()
    range.selectNodeContents(element)
    const rects = [...range.getClientRects()].filter(rect => rect.width && rect.height)
    if (!rects.length || rects.some(rect =>
      !element.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)),
    )) return ''
    return element.textContent || ''
  }
  function sample(at: number) {
    const card = document.querySelector('[data-testid="guest-doctor"]')
    window.cardFrames.push({
      at,
      driverState: visibleText(document.querySelector('[data-testid="guest-driver"] [data-testid="guest-state"]')),
      state: visibleText(card?.querySelector('[data-testid="guest-state"]')),
      name: visibleText(card?.querySelector('.studio-identity strong')),
      focus: visibleText(card?.querySelector('[data-testid="guest-focus"]')),
      speech: [...document.querySelectorAll('[data-testid="speech-body"]')].some(el => visibleText(el) === doctorSpeech),
      insight: [...document.querySelectorAll('.studio-insight > p')].some(el => visibleText(el) === finding),
      summary: Boolean(visibleText(document.querySelector('.studio-summary p'))),
      anchor: document.activeElement?.id || '',
    })
    requestAnimationFrame(sample)
  }
  requestAnimationFrame(sample)
}

function measure(frames: CardFrame[], state: string, focus = '关注补充已有发言') {
  let first = 0, previous = 0, longestMs = 0, total = 0
  for (const frame of frames) {
    if (frame.name !== '夏盈' || frame.state !== state || frame.focus !== focus) {
      previous = 0
      continue
    }
    if (!previous || frame.at - previous > 100) first = frame.at
    previous = frame.at
    total++
    longestMs = Math.max(longestMs, frame.at - first)
  }
  return { frames: total, continuousMs: Math.round(longestMs) }
}

test('真实建场的可读状态、职业与实录在刷新、切房和原生重连后对齐', async ({ page, browser }, info) => {
  const topic = '深夜社区接驳车应当整点发车还是随到随走？'
  const directory = mkdtempSync(join(tmpdir(), 'roundtable-occupation-'))
  const filename = join(directory, 'room.sqlite')
  const db = openDatabase(filename)
  initializeSchema(db)
  const offers = Array.from({ length: 6 }, () => Promise.withResolvers<void>())
  const lines = [
    '我支持随到随走，末班车也可以看乘客上车情况发车。', doctorSpeech, '如果末班只等三分钟，交班的人常常赶不上。', '可以先从十一点那班的记录查起。',
    '车队能每天记下最后一名乘客的上车时间。', '我想比较延迟发车后还剩几位值班人员没上车。',
  ]
  const finish = Promise.withResolvers<void>()
  const calls = { roster: 0, opening: 0, discussion: 0, summary: 0 }
  const model = {
    async generateRoster() {
      calls.roster++
      return [
        { id: 'host', role: 'host', name: '范禾', occupation: '记者', title: '栏目主持', stance: '追问等车时间。', color: '#3B5065' },
        { id: 'doctor', role: 'expert', name: '夏盈', occupation: '急诊医生', title: '夜班负责人', stance: '支持按整点发车。', color: '#326A52' },
        { id: 'driver', role: 'expert', name: '文舒', occupation: '公交司机', title: '车队领班', stance: '支持随到随走。', color: '#805230' },
      ]
    },
    async open() {
      calls.opening++
      return { id: 'opening', speakerId: 'host', text: '深夜这一班车该怎样安排？' }
    },
    async discuss({ transcript }) {
      const step = ++calls.discussion
      if (step !== 1 && step !== 3) await offers[step - 1].promise
      return {
        candidates: [{
          id: 'd' + step, speakerId: step % 2 ? 'driver' : 'doctor',
          intent: ['jump_in', 'supplement', 'rebut', 'jump_in', 'supplement', 'rebut'][step - 1],
          replyTo: transcript.at(-1).speechId, text: lines[step - 1],
        }],
        hostFollowUp: null,
        insights: step === 3 ? [{
          kind: 'disagreement', text: finding, sourceIds: transcript.slice(-2).map(speech => speech.speechId),
        }] : [],
      }
    },
    async summarize() {
      calls.summary++
      await finish.promise
      return '本场分歧：' + finding
    },
  }
  const engine = createEngine({ db, model, log() {} })
  const server = createRoomServer({ db, engine, origins: [uiOrigin] })
  server.listen(apiPort, '127.0.0.1')
  await once(server, 'listening')
  const wire = await observeEventSource(page)
  const streams = new Set<ServerResponse>()
  const resumed: string[] = []
  server.on('request', (req, res) => {
    if (!req.url?.includes('/events?')) return
    streams.add(res)
    res.once('close', () => streams.delete(res))
    if (req.headers['last-event-id']) resumed.push(String(req.headers['last-event-id']))
  })
  const releaseReplay = Promise.withResolvers<void>()
  server.prependListener('request', (req, res) => {
    if (!req.headers['last-event-id']) return
    // Split the real persisted replay at the first ready event. Later bytes and EOF
    // leave this socket only once Chromium has displayed the fresh HTTP snapshot.
    const write = res.write.bind(res)
    const end = res.end.bind(res)
    let first = true
    res.write = (chunk: string) => {
      if (first) {
        first = false
        return write(chunk)
      }
      void releaseReplay.promise.then(() => write(chunk))
      return true
    }
    res.end = () => {
      void releaseReplay.promise.then(() => end())
      return res
    }
  })
  function doctorEvents() {
    return wire.filter(frame => frame.event === 'guest.state')
      .map(frame => JSON.parse(frame.data))
      .filter(data => data.guestId === 'doctor')
      .map(({ state, focus }) => ({ state, focus }))
  }
  async function capture(stage: string) {
    const path = process.env.OCCUPATION_EVIDENCE_DIR
    if (path) {
      mkdirSync(path, { recursive: true })
      await page.screenshot({ path: join(path, 'occupation-' + stage + '.png') })
    }
  }
  const viewer = await browser.newPage({ viewport: page.viewportSize()! })
  try {
    await page.addInitScript(recordCards, { doctorSpeech, finding })
    const { roomId } = await prepareRoom(page, topic, 2)
    const lineup = page.getByRole('list', { name: '嘉宾阵容' })
    const doctor = lineup.getByRole('listitem').filter({ hasText: '夏盈' })
    await expect(doctor).toContainText('夜班负责人')
    expect.soft(await doctor.innerText()).toContain('急诊医生')
    await expect(lineup.getByText('公交司机 · 车队领班', { exact: true })).toBeVisible()
    await expect(lineup.getByText('记者 · 栏目主持', { exact: true })).toBeVisible()
    await capture('confirmation')

    await page.getByRole('button', { name: '确认开播' }).click()
    await expect(page.getByText('深夜这一班车该怎样安排？', { exact: true })).toBeVisible()
    await expect(page.getByText(lines[0], { exact: true })).toBeVisible()
    await page.reload()
    const card = page.getByTestId('guest-doctor')
    const opening = page.locator('.studio-speech').first()
    await opening.focus()
    const anchor = await opening.getAttribute('id')
    await page.evaluate(() => { window.cardFrames = [] })
    await page.waitForFunction(() => window.cardFrames.some(frame => frame.state === '待机'))
    offers[1].resolve()
    await expect.poll(() => doctorEvents().map(row => row.state)).toEqual(['ready', 'speaking', 'finished'])
    await page.waitForFunction(() => {
      const tail = window.cardFrames.slice(-3)
      return tail.length === 3 && tail.every(frame => frame.state === '已发言' && frame.insight && frame.speech)
    })
    const frames = await page.evaluate(() => window.cardFrames)
    const ready = measure(frames, '准备发言')
    const speaking = measure(frames, '发言中')
    const withSpeech = frames.find(frame => frame.speech)
    const withInsight = frames.find(frame => frame.insight)
    const observation = {
      received: doctorEvents(), ready, speaking, firstSpeechFrameState: withSpeech?.state,
      firstInsightFrameState: withInsight?.state, retainedKeyboardFocus: frames.every(frame => frame.anchor === anchor),
    }
    const body = JSON.stringify(observation, null, 2) + '\n'
    await info.attach('guest-state-observation.json', { body, contentType: 'application/json' })
    if (process.env.VISIBILITY_EVIDENCE) writeFileSync(process.env.VISIBILITY_EVIDENCE, body)
    console.log('GUEST_STATE_OBSERVATION', JSON.stringify(observation))
    expect.soft(ready.continuousMs).toBeGreaterThanOrEqual(1200)
    expect.soft(speaking.continuousMs).toBeGreaterThanOrEqual(1200)
    expect.soft(withSpeech?.state).toBe('准备发言')
    expect.soft(withInsight?.state).toBe('准备发言')
    expect(observation.retainedKeyboardFocus).toBe(true)
    const firstReady = frames.find(frame => frame.state === '准备发言')
    const firstSpeaking = frames.find(frame => frame.state === '发言中')
    expect(firstReady).toBeDefined()
    expect(firstSpeaking).toBeDefined()
    expect(firstReady!.at).toBeLessThan(firstSpeaking!.at)
    expect(withSpeech!.at - firstReady!.at).toBeLessThan(300)
    expect(withInsight!.at - firstReady!.at).toBeLessThan(300)
    expect.soft(await card.innerText()).toContain('上次发言关注补充已有发言')
    await capture('live')

    // Refresh in the middle of a cue for an already committed speech.
    await expect(page.getByTestId('guest-driver')).toHaveAttribute('data-state', 'ready')
    await expect(page.getByText(lines[2], { exact: true })).toBeVisible()
    await page.reload()
    const refreshed = page.getByTestId('guest-doctor')
    await expect(refreshed).toContainText('夜班负责人')
    await expect(refreshed).toContainText('上次发言关注补充已有发言')
    expect.soft(await refreshed.innerText()).toContain('急诊医生')
    await expect(page.getByTestId('guest-driver')).toContainText('车队领班')
    await expect(page.getByRole('article').filter({ hasText: doctorSpeech })).toContainText('急诊医生')
    await page.waitForFunction(() => window.cardFrames.some(frame => frame.name === '夏盈'))
    const afterRefresh = await page.evaluate(() => window.cardFrames.find(frame => frame.name === '夏盈')!.driverState)
    expect(afterRefresh).toBe('已发言')
    await capture('refresh')

    // Switch while the fourth turn is still on screen, then rejoin the live room from the lobby.
    offers[3].resolve()
    await expect(card).toHaveAttribute('data-state', 'ready')
    await page.getByRole('link', { name: '讨论大厅' }).click()
    await page.getByRole('link', { name: '进入演播厅' }).click()
    await expect(page.getByRole('heading', { name: '六人客服团队能否取消周末人工一线' })).toBeVisible()
    await expect(card).toHaveCount(0)
    await page.getByRole('link', { name: '讨论大厅' }).click()
    await page.evaluate(() => { window.cardFrames = [] })
    await page.getByRole('link').filter({ hasText: topic }).click()
    await expect(card).toContainText('上次发言关注回答现场问题')
    await page.waitForFunction(() => window.cardFrames.some(frame => frame.name === '夏盈'))
    const afterSwitch = await page.evaluate(() => window.cardFrames.find(frame => frame.name === '夏盈')!.state)
    expect(afterSwitch).toBe('已发言')

    // Drop only the SSE socket with a visible cue. The server commits another turn in the gap.
    const driver = page.getByTestId('guest-driver')
    offers[4].resolve()
    await expect(driver).toHaveAttribute('data-state', 'ready')
    const cut = engine.snapshot(roomId).cursor
    await expect.poll(() => Number(wire.at(-1)?.id)).toBe(cut)
    const gapStart = wire.length
    await page.evaluate(() => { window.cardFrames = [] })
    await opening.focus()
    expect(streams.size).toBe(1)
    const [ownerStream] = streams
    await viewer.addInitScript(recordCards, { doctorSpeech: lines[5], finding })
    const subscribed = viewer.waitForResponse(response => response.url().includes('/events?after='))
    await viewer.goto(page.url())
    await expect(viewer.getByText(lines[4], { exact: true })).toBeVisible()
    await subscribed
    await expect(driver.getByTestId('guest-state')).toHaveText('准备发言')
    ownerStream.destroy()
    offers[5].resolve()
    finish.resolve()
    await expect(driver).toHaveAttribute('data-state', 'finished', { timeout: 1000 })
    await expect.poll(() => resumed, { timeout: 12000 }).toEqual([String(cut)])
    await expect.poll(() => wire.length - gapStart).toBe(1)
    expect(JSON.parse(wire.at(-1)!.data).state).toBe('ready')
    await expect(page.getByText(lines[5], { exact: true })).toBeVisible({ timeout: 1500 })
    await expect(page.locator('.studio-summary p')).toHaveText('本场分歧：' + finding)
    releaseReplay.resolve()
    await expect.poll(() => wire.length - gapStart).toBe(5)
    await expect(card).toContainText('上次发言关注回应不同意见')
    await expect(opening).toBeFocused()
    const gap = wire.slice(gapStart).map(frame => Number(frame.id))
    expect(gap).toEqual([cut + 1, cut + 2, cut + 3, cut + 4, cut + 5])
    await page.waitForFunction(() => window.cardFrames.some(frame => frame.focus === '上次发言关注回应不同意见'))
    const afterReconnect = await page.evaluate(() => [...new Set(window.cardFrames.map(frame => frame.state))])
    expect(afterReconnect).toEqual(['已发言'])
    const order = await page.getByTestId('speech-body').allTextContents()
    expect(order).toEqual(['深夜这一班车该怎样安排？', ...lines.filter(Boolean)])
    expect(order).toEqual(engine.snapshot(roomId).speeches.map(speech => speech.text))
    // The other viewer stays online: terminal and speech arrive together. Even the last
    // speaker gets two readable states, while the transcript and closing summary are current.
    await viewer.waitForFunction(() => {
      const tail = window.cardFrames.slice(-3)
      return tail.length === 3 && tail.every(frame => frame.state === '已发言' && frame.speech && frame.summary)
    })
    const finalFrames = await viewer.evaluate(() => window.cardFrames)
    const finalTurn = {
      ready: measure(finalFrames, '准备发言', '关注回应不同意见'),
      speaking: measure(finalFrames, '发言中', '关注回应不同意见'),
      firstSummaryFrameState: finalFrames.find(frame => frame.summary)?.state,
    }
    expect.soft(finalTurn.ready.continuousMs).toBeGreaterThanOrEqual(1200)
    expect.soft(finalTurn.speaking.continuousMs).toBeGreaterThanOrEqual(1200)
    expect.soft(finalTurn.firstSummaryFrameState).toBe('准备发言')
    await expect(page.locator('.studio-summary p')).toHaveText('本场分歧：' + finding)
    expect(calls).toEqual({ roster: 1, opening: 1, discussion: 6, summary: 1 })
    const charged = Object.fromEntries(db.prepare(
      'SELECT phase, COUNT(*) AS n FROM model_attempts WHERE room_id = ? GROUP BY phase',
    ).all(roomId).map(row => [row.phase, row.n]))
    expect(charged).toEqual(calls)
    const result = { ...observation, finalTurn, afterRefresh, afterSwitch, afterReconnect, reconnectCursor: cut,
      replayed: gap, orderedTranscript: order, modelCalls: calls }
    const report = JSON.stringify({
      ...result,
      speechAfterReadyMs: Math.round(withSpeech!.at - firstReady!.at),
      insightAfterReadyMs: Math.round(withInsight!.at - firstReady!.at),
    }, null, 2) + '\n'
    await info.attach('guest-state-recovery.json', { body: report, contentType: 'application/json' })
    if (process.env.VISIBILITY_EVIDENCE) writeFileSync(process.env.VISIBILITY_EVIDENCE, report)
  } finally {
    releaseReplay.resolve()
    for (const offer of offers) offer.resolve()
    finish.resolve()
    await engine.shutdown()
    await viewer.close()
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    db.close()
    rmSync(directory, { recursive: true, force: true })
  }
})
