import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, expect } from '@playwright/test'
import { openDatabase, initializeSchema } from '../../db/connection.mjs'
import { createEngine } from '../../backend/engine.mjs'
import { createRoomServer } from '../../backend/http.mjs'
import { readSnapshot } from '../../backend/store.mjs'
import { apiPort, uiOrigin } from '../playwright.live.config'
import { observeEventSource, prepareRoom, publicFrame } from './browser-room'

const opening = '场馆的门应该提前开吗？'
const agreed = '双方一致主张提前开门'
const disputed = '双方对是否提前开门存在分歧'
const reviews = [
  { name: '相反立场只发布有据分歧', topic: opening,
    left: '我支持场馆提前开门。', right: '我反对场馆提前开门。',
    proposed: agreed, supportedDispute: disputed, agree: false },
  { name: '同一决定可形成共识', topic: opening,
    left: '我支持场馆提前开门。', right: '我也赞成场馆提前开门。', proposed: agreed, agree: true },
  { name: '不能省略不同的适用条件', topic: opening,
    left: '若有人值班，我赞同场馆提前开门。', right: '仅在双休日我才主张场馆提前开门。',
    proposed: agreed, agree: false },
  { name: '新议题也不能把异议写成同意', topic: '报告何时提交？',
    left: '我建议推迟提交报告。', right: '我不赞成推迟提交报告。',
    proposed: '双方都主张推迟提交报告', agree: false },
]
const laterTurns = ['这条补充意见也应该播出。', '请把理由写进记录。', '下次还可以再核对一次。', '记录里会保留两位的原话。']

for (const review of reviews) {
  test(review.name, async ({ page }) => {
    const dir = mkdtempSync(join(tmpdir(), 'stance-viewer-'))
    const filename = join(dir, 'room.sqlite')
    const db = openDatabase(filename)
    initializeSchema(db)
    const subscribed = Promise.withResolvers<void>()
    const turns = [review.left, review.right, ...laterTurns]
    const model = {
      async generateRoster() {
        return ['主持人', '排班主管', '现场协调员'].map((name, i) => ({
          id: String(i), name, role: i ? 'expert' : 'host', title: name, occupation: name,
          stance: '核对本场的决定。', color: ['#516878', '#26705A', '#A95D42'][i],
        }))
      },
      async open() { return { id: 'opening', speakerId: '0', text: review.topic } },
      async discuss({ transcript }) {
        await subscribed.promise
        const step = transcript.length
        const sourceIds = transcript.slice(1, 3).map(speech => speech.speechId)
        const insights = []
        if (step === 3) insights.push({ kind: 'consensus', text: review.proposed, sourceIds })
        if (step === 4 && review.supportedDispute) insights.push({ kind: 'disagreement', text: review.supportedDispute, sourceIds })
        return { candidates: [{ id: 'offer-' + step, speakerId: step % 2 ? '1' : '2', intent: 'rebut',
          replyTo: transcript.at(-1).speechId, text: turns[step - 1] }], hostFollowUp: null, insights }
      },
      async summarize() { return '本场共识：' + review.proposed + '。' },
    }
    const engine = createEngine({ db, model, log() {} })
    const server = createRoomServer({ db, engine, origins: [uiOrigin] })
    try {
      server.listen(apiPort, '127.0.0.1')
      await once(server, 'listening')
      const frames = await observeEventSource(page)
      const { roomId } = await prepareRoom(page, review.topic, 2)
      const stream = page.waitForResponse(response => response.url().includes('/events?after='))
      await page.getByRole('button', { name: '确认开播' }).click()
      await expect(page.getByTestId('speech-body').first()).toHaveText(review.topic)
      await stream
      subscribed.resolve()
      await expect.poll(() => frames.some(frame => frame.event === 'room.ended')).toBe(true)
      const reader = openDatabase(filename, { readOnly: true })
      let snapshot
      try { snapshot = readSnapshot(reader, roomId) } finally { reader.close() }

      const insights = frames.filter(e => e.event === 'insight.published').map(e => publicFrame(e).data.insight)
      expect(insights).toEqual(snapshot.insights)
      expect(snapshot.speeches.map(s => s.text)).toEqual([review.topic, ...turns])
      const expectedTexts = review.agree ? [review.proposed] : review.supportedDispute ? [review.supportedDispute] : []
      expect.soft(insights.map(i => i.text), 'Chromium 收到的洞察').toEqual(expectedTexts)
      for (const insight of insights) expect(insight.citations.map(c => c.speechId)).toEqual(snapshot.speeches.slice(1, 3).map(s => s.speechId))
      const summary = publicFrame(frames.find(e => e.event === 'room.ended')!).data.summary
      expect(summary).toEqual(snapshot.summary)
      expect.soft(summary.includes(review.proposed), '主持人收尾').toBe(review.agree)
      if (review.supportedDispute) expect.soft(summary).toContain(review.supportedDispute)

      for (const refresh of [false, true]) {
        if (refresh) await page.reload()
        await expect(page.locator('.studio-summary p')).toHaveText(summary)
        await expect(page.getByTestId('speech-body')).toHaveText([review.topic, ...turns])
        await expect.soft(page.locator('.studio-insight > p')).toHaveText(expectedTexts, { timeout: 1500 })
      }
    } finally {
      subscribed.resolve()
      await engine.shutdown()
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
}
