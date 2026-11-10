import { once } from 'node:events'
import { expect, test } from '@playwright/test'
import { initializeSchema, openDatabase } from '../../db/connection.mjs'
import { createEngine } from '../../backend/engine.mjs'
import { createRoomServer } from '../../backend/http.mjs'
import seeds from '../../content/seeds/rooms.json' with { type: 'json' }
import { apiPort, uiOrigin } from '../playwright.live.config'
import { prepareRoom } from './browser-room'

test('另一位观众停留在大厅时，进行中筛选随开播、结束更新，临时断网后自动恢复', async ({ page: owner, browser }) => {
  const db = openDatabase(':memory:')
  initializeSchema(db)
  const finish = Promise.withResolvers<void>()
  const model = {
    generateRoster: () => seeds[0].guests.slice(0, 3),
    open: () => ({ id: 'opening', speakerId: 'host', text: '谁负责开馆？' }),
    discuss: ({ transcript }) => ({
      candidates: [], insights: [],
      hostFollowUp: { id: 'follow-' + transcript.length, speakerId: 'host', text: '谁能具体说明排班？' },
    }),
    summarize: async ({ summaryLines }) => { await finish.promise; return summaryLines[0] },
  }
  const engine = createEngine({ db, model })
  const server = createRoomServer({ db, engine, origins: [uiOrigin] })
  const viewer = await browser.newPage({ baseURL: uiOrigin })
  const topic = '周日图书馆应该调一个值班员去少儿阅览室吗？'
  const listUrl = 'http://127.0.0.1:' + apiPort + '/rooms'
  server.listen(apiPort, '127.0.0.1')
  await once(server, 'listening')
  try {
    const initial = viewer.waitForResponse(listUrl)
    await viewer.goto('/')
    expect((await initial).ok()).toBe(true)
    await viewer.getByRole('button', { name: '进行中', exact: true }).click()
    const room = viewer.getByRole('link').filter({ has: viewer.getByRole('heading', { name: topic }) })
    await expect(room).toHaveCount(0)
    let failedRequests = 0
    await viewer.route(listUrl, async route => {
      failedRequests++
      await route.abort('failed')
    }, { times: 1 })

    await prepareRoom(owner, topic, 2)
    await owner.getByRole('button', { name: '确认开播' }).click()
    await expect(room).toContainText('进行中', { timeout: 10_000 })
    expect(failedRequests).toBe(1)
    await expect(viewer.getByText('未连上讨论后端，仍可体验样例。')).toHaveCount(0)

    finish.resolve()
    await expect(room).toHaveCount(0, { timeout: 10_000 })
    await viewer.getByRole('button', { name: '全部', exact: true }).click()
    await expect(room).toContainText('已结束')
    await room.click()
    await expect(viewer).toHaveURL(/#\/studio\//)
  } finally {
    finish.resolve()
    await viewer.close()
    await engine.shutdown()
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    db.close()
  }
})
