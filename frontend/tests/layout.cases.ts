import { expect, test, type Locator, type Page } from '@playwright/test'
import { once } from 'node:events'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { initializeSchema, openDatabase } from '../../db/connection.mjs'
import { createEngine } from '../../backend/engine.mjs'
import { createRoomServer } from '../../backend/http.mjs'
import { prepareRoom } from '../integration/browser-room'
import { apiPort, uiOrigin } from './layout.config'

const topic = ('社区图书馆晚间开放，应该延长闭馆时间还是把周末的人手调到工作日？' +
  '请讨论夜班读者、馆员排班和最后一班车的时间。').repeat(6).slice(0, 300)
const stance = '晚班读者能否赶上末班车，需要比较本周各个阅览室的离场时间、接驳站的候车时间和临时换班的记录。'
const members = [
  ['舒宁', '记者', '社区观察栏目主编', '#445566'], ['林平', '馆员', '借阅部组长', '#335544'],
  ['陈非', '公交调度员', '车队夜班调度', '#705050'], ['姚文', '护士', '夜班读者代表', '#595979'],
  ['吴珂', '运营专员', '排班主管', '#476585'], ['孙洁', '学生', '学生读者代表', '#745264'],
  ['周桐', '图书馆员', '阅览室负责人', '#875131'],
].map(([name, occupation, title, color], index) => ({
  id: 'member-' + index, role: index ? 'expert' : 'host', name, occupation, title, color,
  stance: index === 6 ? '最后核对周五晚班的接驳时间，公布后请阅览室负责人签字。' : stance.repeat(3),
}))

async function tabTo(page: Page, control: Locator) {
  for (let step = 0; step < 40; step++) {
    await page.keyboard.press('Tab')
    if (await control.evaluate(el => document.activeElement === el)) return
  }
  throw new Error('Tab 无法到达 ' + (await control.textContent()))
}

async function wheelToEnd(page: Page, pane: Locator) {
  // hover() would automatically scroll the document and disguise the original bug.
  const bounds = (await pane.boundingBox())!
  const viewport = page.viewportSize()!
  const centerY = (Math.max(0, bounds.y) + Math.min(viewport.height, bounds.y + bounds.height)) / 2
  await page.mouse.move(bounds.x + bounds.width / 2, Math.min(viewport.height - 1, centerY))
  await page.mouse.wheel(0, 12000)
  await page.evaluate(() => new Promise<void>(done =>
    requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => done()))),
  ))
}

async function measureScroll(page: Page, pane: Locator, anchor: Locator) {
  const snapshot = () => pane.evaluate(el => {
    const last = el.lastElementChild!
    const box = el.getBoundingClientRect()
    const rect = last.getBoundingClientRect()
    // Hit-test every line of the final card, including its last line of stance or metadata.
    const walker = document.createTreeWalker(last, NodeFilter.SHOW_TEXT)
    let readable = true
    while (walker.nextNode()) {
      if (!walker.currentNode.textContent?.trim()) continue
      const range = document.createRange()
      range.selectNodeContents(walker.currentNode)
      for (const line of range.getClientRects()) {
        const hit = document.elementFromPoint(line.x + line.width / 2, line.y + line.height / 2)
        if (!walker.currentNode.parentElement?.contains(hit)) readable = false
      }
    }
    return {
      document: document.documentElement.scrollHeight, y: window.scrollY, width: document.documentElement.scrollWidth,
      client: el.clientHeight, content: el.scrollHeight, top: Math.round(el.scrollTop),
      extraWidth: el.scrollWidth - el.clientWidth,
      finalReadable: readable && rect.top >= Math.max(0, box.top) - 1 &&
        rect.bottom <= Math.min(window.innerHeight, box.bottom) + 1,
    }
  })
  const before = await snapshot()
  const anchorY = await anchor.evaluate(el => Math.round(el.getBoundingClientRect().top))
  await wheelToEnd(page, pane)
  const after = await snapshot()
  return {
    document: before.document, width: before.width, visible: before.client, content: before.content,
    top: [before.top, after.top], pageY: [before.y, after.y],
    anchorY: [anchorY, await anchor.evaluate(el => Math.round(el.getBoundingClientRect().top))],
    extraWidth: before.extraWidth, finalReadable: after.finalReadable,
  }
}

// Use the real create/roster/start endpoints. Only the model is replaced.
test('大厅房卡和确认名单分别滚动，满阵容可由键盘确认', async ({ page }, info) => {
  const db = openDatabase(':memory:')
  initializeSchema(db)
  const nextTurn = Promise.withResolvers<void>()
  const model = {
    async generateRoster() { return members },
    async open() { return { id: 'open', speakerId: 'member-0', text: '图书馆的晚班该怎样安排？' } },
    async discuss() {
      await nextTurn.promise
      return { candidates: [], insights: [], hostFollowUp: {
        id: 'follow', speakerId: 'member-0', text: '最后一个班次是几点？',
      } }
    },
    async summarize() { return '馆员需要继续核对末班接驳时间。' },
  }
  const engine = createEngine({ db, model, log() {} })
  const server = createRoomServer({ db, engine, origins: [uiOrigin] })
  server.listen(apiPort, '127.0.0.1')
  await once(server, 'listening')
  try {
    const grid = page.locator('.room-grid')
    const lineup = page.getByRole('list', { name: '嘉宾阵容' })
    const start = page.getByRole('button', { name: '确认开播' })
    await page.goto('/')
    await expect(grid.locator('.room-card')).toHaveCount(5)
    const sampleLobby = await measureScroll(page, grid, page.getByRole('heading', { name: '全部讨论' }))
    await page.getByRole('link', { name: '查看阵容' }).click()
    await expect(lineup.getByRole('listitem')).toHaveCount(5)
    const sampleConfirm = await measureScroll(page, lineup, start)
    await page.getByRole('link', { name: '返回大厅' }).click()

    // Each new local sample adds an owned room through the same buttons as a visitor uses.
    for (let i = 0; i < 8; i++) {
      await page.getByRole('button', { name: '新建讨论', exact: true }).click()
      await page.getByRole('button', { name: '生成样例阵容' }).click()
      await page.getByRole('link', { name: '返回大厅' }).click()
    }
    await expect(grid.locator('.room-card')).toHaveCount(13)
    const loadedLobby = await measureScroll(page, grid, page.getByRole('heading', { name: '全部讨论' }))

    const { roomId } = await prepareRoom(page, topic, 6)
    await expect(lineup.getByText('主持人', { exact: true })).toHaveCount(1)
    await expect(lineup.getByText('专家', { exact: true })).toHaveCount(6)
    await expect(lineup.getByRole('listitem').last()).toContainText(members[6].stance)
    const subject = page.getByText(topic, { exact: true })
    await expect(subject).toBeVisible()
    const viewport = page.viewportSize()!
    const confirmVisible = await start.evaluate(el => {
      const rect = el.getBoundingClientRect()
      return rect.top >= 0 && rect.bottom <= window.innerHeight &&
        el.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2))
    })
    const maxConfirm = await measureScroll(page, lineup, start)
    // Start the independent topic probe at the top even on a version that scrolled the document.
    await page.evaluate(() => window.scrollTo(0, 0))
    await wheelToEnd(page, subject)
    const topicEnd = await subject.evaluate(el => {
      const text = el.firstChild as Text
      const range = document.createRange()
      range.setStart(text, text.length - 1)
      range.setEnd(text, text.length)
      const rect = range.getBoundingClientRect()
      return {
        length: text.length, visible: el.clientHeight, content: el.scrollHeight, top: Math.round(el.scrollTop),
        readable: el.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)),
      }
    })
    await tabTo(page, start)
    const keyboardY = await page.evaluate(() => window.scrollY)
    await page.keyboard.press('Enter')
    await expect(page).toHaveURL(/#\/studio\//)
    await expect(page.getByRole('heading', { name: topic, exact: true })).toBeVisible()
    await expect(page.getByText('图书馆的晚班该怎样安排？', { exact: true })).toBeVisible()
    expect(engine.snapshot(roomId).state).toBe('live')

    const evidence = { viewport, sampleLobby, sampleConfirm, loadedLobby, maxConfirm, topicEnd, confirmVisible, keyboardY }
    const json = JSON.stringify(evidence, null, 2)
    await info.attach('layout.json', { body: json, contentType: 'application/json' })
    if (process.env.LAYOUT_EVIDENCE_DIR) {
      await mkdir(process.env.LAYOUT_EVIDENCE_DIR, { recursive: true })
      await writeFile(join(process.env.LAYOUT_EVIDENCE_DIR, info.project.name + '.json'), json + '\n')
    }
    for (const [name, reading] of Object.entries({ sampleLobby, sampleConfirm, loadedLobby, maxConfirm })) {
      expect.soft(reading.document, name + ' document').toBe(viewport.height)
      expect.soft(reading.width, name + ' width').toBe(viewport.width)
      expect.soft(reading.extraWidth, name + ' extraWidth').toBe(0)
      expect.soft(reading.pageY, name + ' pageY').toEqual([0, 0])
      expect.soft(reading.anchorY[1], name + ' anchorY').toBe(reading.anchorY[0])
      expect.soft(reading.finalReadable, name + ' finalReadable').toBe(true)
    }
    for (const [name, reading] of Object.entries({ loadedLobby, maxConfirm })) {
      expect.soft(reading.content, name + ' content').toBeGreaterThan(reading.visible)
      expect.soft(reading.top[1], name + ' scrolled').toBeGreaterThan(reading.top[0])
    }
    expect.soft(confirmVisible, '确认开播在初始视口内').toBe(true)
    expect.soft(topicEnd.length, '议题达到 300 字上限').toBe(300)
    expect.soft(topicEnd.readable, '议题最后一字可读').toBe(true)
    expect.soft(keyboardY, 'Tab 到开播按钮时文档位置').toBe(0)
  } finally {
    nextTurn.resolve()
    await engine.shutdown()
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    db.close()
  }
})
