import { expect, test, type Locator, type Page } from '@playwright/test'
import { mkdir, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'

const studioPath = '/#/studio/demo-weekend-support'
const evidenceDir = resolve(import.meta.dirname, '../../docs/stage-03')
const captureEvidence = process.env.ROUNDTABLE_EVIDENCE === '1'

async function keyboardActivate(page: Page, control: Locator) {
  await expect(control).toBeVisible()
  for (let count = 0; count < 100; count++) {
    if (await control.evaluate((el) => el === document.activeElement)) {
      await page.keyboard.press('Enter')
      return
    }
    await page.keyboard.press('Tab')
  }
  throw new Error('Could not reach ' + (await control.textContent()) + ' using Tab')
}

async function showPanel(page: Page, name: string) {
  const tab = page.getByRole('button', { name, exact: true })
  if (await tab.isVisible()) await keyboardActivate(page, tab)
}

function speech(page: Page, id: string) {
  return page.getByTestId('speech-' + id)
}

async function speechPosition(node: Locator) {
  return node.evaluate((el) => {
    const transcript = el.closest('[data-testid="transcript-scroll"]')
    if (!transcript) throw new Error('Speech is not inside the transcript scroller')
    const card = el.getBoundingClientRect()
    const pane = transcript.getBoundingClientRect()
    const top = Math.max(0, pane.top + transcript.clientTop)
    const bottom = Math.min(window.innerHeight, pane.top + transcript.clientTop + transcript.clientHeight)
    return {
      id: el.id,
      active: document.activeElement?.id,
      top: Math.round(card.top - top),
      bottom: Math.round(card.bottom - top),
      paneHeight: Math.round(bottom - top),
      scrollTop: Math.round(transcript.scrollTop),
      fullyVisible: card.top >= top - 1 && card.bottom <= bottom + 1,
    }
  })
}

async function expectTarget(page: Page, id: string, speaker: string) {
  const node = speech(page, id)
  await expect(node).toBeFocused()
  await expect(node).toHaveAttribute('id', 'speech-' + id)
  await expect(node).toContainText(speaker)
  await expect.poll(async () => (await speechPosition(node)).fullyVisible).toBe(true)
  return speechPosition(node)
}

async function nextEvent(page: Page) {
  await page.evaluate(() => window.dispatchEvent(new Event('roundtable:next-event')))
}

async function screenshot(page: Page, state: string) {
  if (!captureEvidence) return
  const { width, height } = page.viewportSize()!
  if (['home', 'lineup'].includes(state) && width !== 1440) return
  await mkdir(evidenceDir, { recursive: true })
  await page.screenshot({ path: resolve(evidenceDir, width + 'x' + height + '-' + state + '.png') })
}

async function expectNoHorizontalOverflow(page: Page) {
  const measurement = await page.evaluate(() => {
    const visibleScrollers = Array.from(
      document.querySelectorAll<HTMLElement>('[data-testid$="-scroll"]'),
    ).filter((el) => el.clientWidth > 0)
    return {
      viewport: window.innerWidth,
      document: document.documentElement.scrollWidth,
      body: document.body.scrollWidth,
      paneExcess: visibleScrollers.map((el) => el.scrollWidth - el.clientWidth),
    }
  })
  expect(measurement.document).toBeLessThanOrEqual(measurement.viewport)
  expect(measurement.body).toBeLessThanOrEqual(measurement.viewport)
  for (const excess of measurement.paneExcess) expect(excess).toBeLessThanOrEqual(1)
  return measurement
}

test('用键盘追溯分歧双方，收到三条新发言后回到直播', async ({ page }, info) => {
  await page.goto(studioPath)
  await expect(page.getByRole('heading', { name: '六人客服团队能否取消周末人工一线' })).toBeVisible()
  await showPanel(page, '共识与分歧')
  const disagreement = page.locator('article[data-kind="disagreement"]')
  await expect(disagreement).toHaveCount(1)
  await expect.poll(async () => (await speechPosition(speech(page, 'T13'))).bottom).toBeLessThanOrEqual(0)
  const beforeJump = await speechPosition(speech(page, 'T13'))
  await expectNoHorizontalOverflow(page)
  await screenshot(page, 'disagreement')

  await keyboardActivate(page, disagreement.getByRole('button', { name: '查看甲方原话' }))
  const first = await expectTarget(page, 'T13', '程砚')
  expect(first.scrollTop).toBeLessThan(beforeJump.scrollTop)
  await expect(speech(page, 'T13')).toContainText('安全工程师')
  await expect(speech(page, 'T13').getByTestId('speech-body')).toHaveText(
    'AI 接首问可以。疑似盗号必须有人马上冻结',
  )
  await screenshot(page, 'source-a')

  const insightsTab = page.getByRole('button', { name: '共识与分歧', exact: true })
  if (await insightsTab.isVisible()) {
    await insightsTab.click()
    await page.getByRole('button', { name: '现场实录', exact: true }).click()
    await expect(speech(page, 'T13')).toHaveAttribute('data-selected', 'true')
    const restored = await speechPosition(speech(page, 'T13'))
    expect(restored.scrollTop).toBe(first.scrollTop)
    expect(restored.fullyVisible).toBe(true)
  }

  await showPanel(page, '共识与分歧')
  await keyboardActivate(page, disagreement.getByRole('button', { name: '查看乙方原话' }))
  const second = await expectTarget(page, 'T15', '林岚')
  await expect(speech(page, 'T15')).toContainText('客服主管')
  await expect(speech(page, 'T15').getByTestId('speech-body')).toHaveText('冻结可以等到周一')
  await expect(page.getByTestId('follow-mode')).toHaveText(/回看/)
  await expect(page.getByTestId('unseen-count')).toHaveText('0')

  for (const [index, id] of ['T22', 'T23', 'T24'].entries()) {
    await expect(speech(page, id)).toHaveCount(0)
    for (let frame = 0; frame < 4; frame++) {
      await nextEvent(page)
      // The third frame publishes the speech. Status events never count as new speech.
      await expect(speech(page, id)).toHaveCount(frame < 2 ? 0 : 1)
      await expect(page.getByTestId('unseen-count')).toHaveText(String(index + Number(frame >= 2)))
      await expect(speech(page, 'T15')).toBeFocused()
    }
  }
  const reviewing = await expectTarget(page, 'T15', '林岚')
  expect(reviewing.scrollTop).toBe(second.scrollTop)
  expect(reviewing.top).toBe(second.top)
  const unreadDuringReview = await page.getByTestId('unseen-count').textContent()
  await screenshot(page, 'three-unread')

  await keyboardActivate(page, page.getByRole('button', { name: /回到直播/ }))
  const live = await expectTarget(page, 'T24', '许遥')
  await expect(page.getByTestId('follow-mode')).toHaveText(/跟随直播/)
  await expect(page.getByRole('button', { name: /回到直播/ })).toBeHidden()
  const followBar = page.locator('footer[data-unread]')
  await expect(followBar).toHaveAttribute('data-unread', '0')
  const unreadOnReturn = await followBar.getAttribute('data-unread')
  // A later source visit starts a new, empty reading buffer.
  await screenshot(page, 'live')
  await showPanel(page, '共识与分歧')
  await keyboardActivate(page, disagreement.getByRole('button', { name: '查看甲方原话' }))
  await expect(page.getByTestId('unseen-count')).toHaveText('0')

  const wrapped = await page.getByTestId('speech-body').evaluateAll((nodes) => {
    return nodes
      .map((el) => {
        const range = document.createRange()
        range.selectNodeContents(el)
        const lines = new Set(Array.from(range.getClientRects(), (rect) => Math.round(rect.top)))
        return {
          speech: el.closest('article')?.id,
          chineseCharacters: (el.textContent?.match(/[\u3400-\u9fff]/g) ?? []).length,
          lines: lines.size,
        }
      })
      .sort((a, b) => b.chineseCharacters - a.chineseCharacters)[0]
  })
  expect(wrapped.chineseCharacters).toBeGreaterThan(40)
  expect(wrapped.lines).toBeGreaterThan(1)
  const widths = await expectNoHorizontalOverflow(page)
  if (captureEvidence) {
    await writeFile(
      resolve(evidenceDir, info.project.name + '.json'),
      JSON.stringify(
        {
          viewport: page.viewportSize(),
          beforeJump,
          first,
          second,
          reviewing,
          live,
          unreadDuringReview,
          unreadOnReturn,
          wrapped,
          widths,
        },
        null,
        2,
      ) + '\n',
    )
  }
})

async function scrollTop(pane: Locator) {
  return pane.evaluate((el) => el.scrollTop)
}

test('滚动停留在各自面板，手机切换后保留实录位置', async ({ page }) => {
  await page.goto(studioPath)
  await expect(page.getByRole('heading', { name: '六人客服团队能否取消周末人工一线' })).toBeVisible()
  await showPanel(page, '现场实录')
  const transcript = page.getByTestId('transcript-scroll')
  const roster = page.getByTestId('roster-scroll')
  const insights = page.getByTestId('insights-scroll')
  await expect(speech(page, 'T21')).toHaveCount(1)
  await expect.poll(() => scrollTop(transcript)).toBeGreaterThan(0)
  const originalTranscript = await scrollTop(transcript)
  const originalRoster = await scrollTop(roster)
  const originalInsights = await scrollTop(insights)
  const originalPage = await page.evaluate(() => window.scrollY)
  await transcript.hover()
  await page.mouse.wheel(0, -160)
  await expect.poll(() => scrollTop(transcript)).toBe(Math.max(0, originalTranscript - 160))
  const historyPosition = await scrollTop(transcript)
  expect(await scrollTop(roster)).toBe(originalRoster)
  expect(await scrollTop(insights)).toBe(originalInsights)
  expect(await page.evaluate(() => window.scrollY)).toBe(originalPage)

  for (const [panel, name] of [
    [roster, '嘉宾席'],
    [insights, '共识与分歧'],
  ] as const) {
    // Panel navigation here uses a pointer to leave the transcript's keyboard tab order untouched.
    const tab = page.getByRole('button', { name, exact: true })
    if (await tab.isVisible()) await tab.click()
    await expect(panel).toBeVisible()
    await expectNoHorizontalOverflow(page)
    const room = await panel.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop)
    const oldPosition = await scrollTop(panel)
    await panel.hover()
    await page.mouse.wheel(0, 180)
    if (room > 1) await expect.poll(() => scrollTop(panel)).toBeGreaterThan(oldPosition)
    expect(await page.evaluate(() => window.scrollY)).toBe(originalPage)
    if (await transcript.isVisible()) expect(await scrollTop(transcript)).toBe(historyPosition)
  }
  const transcriptTab = page.getByRole('button', { name: '现场实录', exact: true })
  if (await transcriptTab.isVisible()) await transcriptTab.click()
  await expect(transcript).toBeVisible()
  expect(await scrollTop(transcript)).toBe(historyPosition)
})

test('从首页新建议题和加入已有讨论，确认阵容人数', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByRole('heading', { name: '讨论大厅', exact: true })).toBeVisible()
  await screenshot(page, 'home')
  await keyboardActivate(page, page.getByRole('button', { name: '新建讨论', exact: true }))
  const dialog = page.getByRole('dialog', { name: '新建讨论' })
  const draftTopic = '周末服务窗口要不要保留两个预约名额？'
  const topic = '六人客服团队能否取消周末人工一线'
  const topicInput = dialog.getByRole('textbox', { name: '讨论议题' })
  await topicInput.fill(draftTopic)
  const expertCount = dialog.getByRole('spinbutton', { name: '专家人数' })
  await expect(expertCount).toHaveValue('4')
  await expertCount.fill('3')
  await keyboardActivate(page, dialog.getByRole('button', { name: '保存草稿' }))
  await keyboardActivate(page, page.getByRole('button').filter({ hasText: draftTopic }))
  await expect(topicInput).toHaveValue(draftTopic)
  await expect(expertCount).toHaveValue('3')
  await dialog.getByRole('combobox', { name: '选用样例议题' }).selectOption('demo-weekend-support')
  await keyboardActivate(page, dialog.getByRole('button', { name: '生成样例阵容' }))
  await expect(page).toHaveURL(/#\/confirm\//)
  await expect(page.getByRole('heading', { name: '确认嘉宾阵容' })).toBeVisible()
  await expect(page.getByText(topic, { exact: true }).first()).toBeVisible()
  const lineup = page.getByRole('list', { name: '嘉宾阵容' })
  const cards = lineup.getByRole('listitem')
  await expect(cards).toHaveCount(4)
  await expect(cards.getByText('主持人', { exact: true })).toHaveCount(1)
  await expect(cards.getByText('专家', { exact: true })).toHaveCount(3)
  await expectNoHorizontalOverflow(page)
  await keyboardActivate(page, page.getByRole('button', { name: '确认开播' }))
  await expect(page).toHaveURL(/#\/studio\//)
  await expect(page.getByRole('heading', { name: topic })).toBeVisible()

  await page.goto('/')
  await keyboardActivate(page, page.getByRole('link', { name: '进入演播厅', exact: true }))
  await expect(page).toHaveURL(/#\/studio\/demo-weekend-support$/)
  await expect(speech(page, 'T21')).toHaveCount(1)
  await showPanel(page, '共识与分歧')
  await expect(page.locator('article[data-kind="disagreement"]')).toBeVisible()
})

test('确认开播后按事件分步更新嘉宾、原话与洞察', async ({ page }) => {
  await page.goto('/')
  await keyboardActivate(page, page.getByRole('link', { name: '查看阵容', exact: true }))
  await expect(page).toHaveURL(/#\/confirm\/demo-weekend-support$/)
  const cards = page.getByRole('list', { name: '嘉宾阵容' }).getByRole('listitem')
  await expect(cards).toHaveCount(5)
  await expect(cards.getByText('主持人', { exact: true })).toHaveCount(1)
  await expect(cards.getByText('专家', { exact: true })).toHaveCount(4)
  await screenshot(page, 'lineup')
  await keyboardActivate(page, page.getByRole('button', { name: '确认开播' }))
  const next = page.getByRole('button', { name: /下一事件/ })
  const turns = page.locator('article[id^="speech-"]')
  const consensus = page.locator('article[data-kind="consensus"]')
  const disagreement = page.locator('article[data-kind="disagreement"]')
  await expect(turns).toHaveCount(11)
  await expect(consensus).toHaveCount(0)
  await expect(disagreement).toHaveCount(0)
  const utterances = [
    ['T12', 'manager'],
    ['T13', 'engineer'],
    ['T14', 'host'],
    ['T15', 'manager'],
  ]
  for (const [index, [id, speaker]] of utterances.entries()) {
    const guest = page.getByTestId('guest-' + speaker)
    const state = guest.getByTestId('guest-state')
    for (const [frame, label] of ['准备发言', '发言中', '发言中', '已发言'].entries()) {
      // Exercise the public event controls as well as the background-arrival path.
      await next.click()
      await expect(state).toHaveText(label)
      await expect(guest.getByTestId('guest-focus')).toHaveCount(Number(frame < 3))
      await expect(speech(page, id)).toHaveCount(Number(frame >= 2))
      await expect(turns).toHaveCount(11 + index + Number(frame >= 2))
      await expect(consensus).toHaveCount(Number(index > 1))
      await expect(disagreement).toHaveCount(0)
    }
    if (id === 'T13' || id === 'T15') {
      await next.click()
      await expect(id === 'T13' ? consensus : disagreement).toHaveCount(1)
      await expect(turns).toHaveCount(12 + index)
    }
  }
})
