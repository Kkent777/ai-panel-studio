import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { openDatabase, initializeSchema } from '../../db/connection.mjs'
import { createEngine } from '../../backend/engine.mjs'
import { createRoomServer } from '../../backend/http.mjs'
import { apiPort, uiOrigin } from '../playwright.live.config'
import { observeEventSource, prepareRoom, publicFrame } from './browser-room'

const cases = [
  { name: '先发布共识，再撤回', early: true, topic: '场馆是否应该提前开门？', action: '场馆提前开门' },
  { name: '报告新题：改口后才提议旧共识', early: false, topic: '报告是否应该推迟提交？', action: '推迟提交报告' },
]

for (const { name, early, topic, action } of cases) {
  test(name + '，直播、刷新与主持人总结均采用当前证据', async ({ page, context }) => {
    const dir = mkdtempSync(join(tmpdir(), 'retraction-viewer-'))
    const db = openDatabase(join(dir, 'room.sqlite'))
    initializeSchema(db)
    const next = [1, 2, 3, 4, 5, 6].map(() => Promise.withResolvers<void>())
    const agreement = '双方一致主张' + action
    const dispute = '双方对是否' + action + '存在分歧'
    const reversal = '我收回刚才的意见。我反对' + action + '。'
    const turns = ['我支持' + action + '。', '我赞成' + action + '。', '排班表今天就能整理好。',
      reversal, '台账里会同时留下此前和最新的陈述。', '下次会议可以再核对一次。']
    const model = {
      async generateRoster() {
        return ['主持人', '甲方主管', '乙方协调员'].map((name, i) => ({
          id: String(i), name, role: i ? 'expert' : 'host', title: name, occupation: name,
          stance: '核对本场决定。', color: ['#516878', '#26705A', '#A95D42'][i],
        }))
      },
      async open() { return { id: 'open', speakerId: '0', text: topic } },
      async discuss({ transcript }) {
        const step = transcript.length
        await next[step - 1].promise
        const insights = []
        if (step === 5 || (early && step === 3)) {
          insights.push({ kind: 'consensus', text: agreement, sourceIds: [transcript[1].speechId, transcript[2].speechId] })
        }
        if (step === 6) {
          insights.push({ kind: 'disagreement', text: dispute, sourceIds: [transcript[4].speechId, transcript[2].speechId] })
        }
        return {
          candidates: [{ id: 'c-' + step, speakerId: ['1','2','2','1','2','1'][step - 1], intent: 'rebut',
            replyTo: transcript.at(-1).speechId, text: turns[step - 1] }], hostFollowUp: null, insights,
        }
      },
      async summarize() { return '本场共识：' + agreement + '。本场分歧：' + dispute + '。' },
    }
    const engine = createEngine({ db, model, log() {} })
    const server = createRoomServer({ db, engine, origins: [uiOrigin] })
    server.listen(apiPort, '127.0.0.1')
    await once(server, 'listening')
    try {
      const frames = await observeEventSource(page)
      const { roomId } = await prepareRoom(page, topic, 2)
      const stream = page.waitForResponse(r => r.url().includes('/events?after='))
      await page.getByRole('button', { name: '确认开播' }).click()
      await expect(page.getByTestId('speech-body').first()).toHaveText(topic)
      await stream
      for (const gate of next.slice(0, 3)) gate.resolve()
      await expect(page.getByTestId('speech-body').last()).toHaveText(turns[2])
      if (early) await expect(page.getByRole('heading', { name: '共识', exact: true })).toBeVisible()
      else await expect(page.locator('.studio-insight')).toHaveCount(0)

      next[3].resolve()
      await expect(page.getByTestId('speech-body').last()).toHaveText(reversal)
      next[4].resolve()
      await expect(page.getByTestId('speech-body').last()).toHaveText(turns[4])
      // Assert while the sixth step is paused; no new disagreement has yet been proposed.
      const checkHeadings = async (viewer: Page, expected: string[]) => {
        await expect.soft(viewer.locator('.studio-kind')).toHaveText(expected, { timeout: 800 })
      }
      const afterChange = early ? ['共识已撤回'] : []
      await checkHeadings(page, afterChange)
      const refreshed = await context.newPage()
      await refreshed.goto(page.url())
      await refreshed.reload()
      await expect(refreshed.getByTestId('speech-body').last()).toHaveText(turns[4])
      await checkHeadings(refreshed, afterChange)

      next[5].resolve()
      await expect.poll(() => frames.some(frame => frame.event === 'room.ended')).toBe(true)
      const snap = await page.request.get('http://127.0.0.1:' + apiPort + '/rooms/' + roomId + '/snapshot').then(r => r.json())
      const idOf = (text: string) => snap.speeches.find(speech => speech.text === text).speechId
      const publications = frames.filter(frame => frame.event === 'insight.published').map(frame => publicFrame(frame).data.insight)
      const agreements = publications.filter(insight => insight.kind === 'consensus')
      expect.soft(agreements.map(i => i.withdrawnBy ?? null), '广播的原版和撤回版本').toEqual(early ? [null, idOf(reversal)] : [])
      if (agreements.length === 2) expect(agreements[1].insightId).toBe(agreements[0].insightId)
      const finalHeadings = [...afterChange, '分歧']
      const expectedSummary = '本场分歧：' + dispute + '。'
      expect.soft(snap.summary, '结束快照').toBe(expectedSummary)
      expect.soft(publicFrame(frames.find(frame => frame.event === 'room.ended')!).data.summary).toBe(expectedSummary)

      for (const viewer of [page, refreshed]) {
        if (viewer === refreshed) await viewer.reload()
        await expect(viewer.locator('.studio-summary p')).toBeVisible()
        await expect.soft(viewer.locator('.studio-summary p')).toHaveText(expectedSummary, { timeout: 800 })
        await checkHeadings(viewer, finalHeadings)
        if (early) {
          const history = viewer.locator('.studio-insight').filter({ has: viewer.getByRole('heading', { name: '共识已撤回' }) })
          await expect.soft(history.getByRole('button', { name: '查看撤回原话' })).toHaveCount(1, { timeout: 800 })
          if (await history.count()) {
            await history.getByRole('button', { name: '查看撤回原话' }).press('Enter')
            await expect(viewer.locator('article:focus')).toHaveId('speech-' + idOf(reversal))
            await history.getByRole('button', { name: '查看甲方原话' }).press('Enter')
            await expect(viewer.locator('article:focus')).toHaveId('speech-' + idOf(turns[0]))
          }
        }
        const current = viewer.locator('.studio-insight').filter({ hasText: dispute })
        await expect.soft(current).toHaveCount(1, { timeout: 800 })
        if (await current.count()) {
          for (const [side, quote] of [['甲方', reversal], ['乙方', turns[1]]]) {
            await current.getByRole('button', { name: '查看' + side + '原话' }).press('Enter')
            await expect(viewer.locator('article:focus')).toHaveId('speech-' + idOf(quote))
            await expect(viewer.locator('article:focus').getByTestId('speech-body')).toHaveText(quote)
          }
        }
      }
    } finally {
      for (const gate of next) gate.resolve()
      await engine.shutdown()
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
}
