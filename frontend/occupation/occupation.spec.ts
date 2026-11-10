import { once } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { initializeSchema, openDatabase } from '../../db/connection.mjs'
import { createEngine } from '../../backend/engine.mjs'
import { createRoomServer } from '../../backend/http.mjs'
import { apiPort, uiOrigin } from '../playwright.occupation.config'

test('正常建场保留职业与头衔；观众可读最近一次真实发言动态', async ({ page }, info) => {
  const topic = '深夜社区接驳车应当整点发车还是随到随走？'
  const directory = mkdtempSync(join(tmpdir(), 'roundtable-occupation-'))
  const filename = join(directory, 'room.sqlite')
  const db = openDatabase(filename)
  initializeSchema(db)
  const offer = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  let steps = 0
  const model = {
    async generateRoster() {
      return [
        { id: 'host', role: 'host', name: '范禾', title: '栏目主持', stance: '追问等车时间。', color: '#3B5065' },
        { id: 'doctor', role: 'expert', name: '夏盈', occupation: '急诊医生', title: '夜班负责人', stance: '支持按整点发车。', color: '#326A52' },
        { id: 'driver', role: 'expert', name: '文舒', title: '车队领班', stance: '支持随到随走。', color: '#805230' },
      ]
    },
    async open() { return { id: 'opening', speakerId: 'host', text: '深夜这一班车该怎样安排？' } },
    async discuss({ transcript }) {
      const step = ++steps
      if (step === 1) await offer.promise
      else await finish.promise
      return { candidates: step === 1 ? [{
        id: 'd1', speakerId: 'doctor', intent: 'supplement', replyTo: transcript.at(-1).speechId, text: '整点发车，夜班交接的人才能估算等多久。',
      }] : [], hostFollowUp: { id: 'q' + step, speakerId: 'host', text: '最迟能等到几点？' }, insights: [] }
    },
    async summarize() { return '先在夜班交接时记下等车时间。' },
  }
  const engine = createEngine({ db, model, log() {} })
  const server = createRoomServer({ db, engine, origins: [uiOrigin] })
  server.listen(apiPort, '127.0.0.1')
  await once(server, 'listening')
  const source = await page.context().newCDPSession(page)
  await source.send('Network.enable')
  const wire: { state: string, focus: string | null }[] = []
  source.on('Network.eventSourceMessageReceived', frame => {
    if (frame.eventName !== 'guest.state') return
    const data = JSON.parse(frame.data)
    if (data.guestId === 'doctor') wire.push({ state: data.state, focus: data.focus })
  })
  async function capture(stage: string) {
    const path = process.env.OCCUPATION_EVIDENCE_DIR
    if (path) {
      mkdirSync(path, { recursive: true })
      await page.screenshot({ path: join(path, 'occupation-' + stage + '.png') })
    }
  }
  try {
    await page.goto('/')
    await page.getByRole('button', { name: '新建讨论', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('textbox', { name: '讨论议题' }).fill(topic)
    await dialog.getByRole('spinbutton', { name: '专家人数' }).fill('2')
    await dialog.getByRole('button', { name: '生成嘉宾阵容' }).click()
    const lineup = page.getByRole('list', { name: '嘉宾阵容' })
    const doctor = lineup.getByRole('listitem').filter({ hasText: '夏盈' })
    await expect(doctor).toContainText('夜班负责人')
    expect.soft(await doctor.innerText()).toContain('急诊医生')
    await expect(lineup.getByText('车队领班', { exact: true })).toBeVisible()
    await capture('confirmation')

    await page.getByRole('button', { name: '确认开播' }).click()
    await expect(page.getByText('深夜这一班车该怎样安排？', { exact: true })).toBeVisible()
    const card = page.getByTestId('guest-doctor')
    await page.evaluate(() => {
      const samples: { state?: string, focus: string }[] = []
      function sample() {
        const card = document.querySelector<HTMLElement>('[data-testid="guest-doctor"]')
        samples.push({ state: card?.dataset.state, focus: card?.querySelector('[data-testid="guest-focus"]')?.textContent || '' })
        requestAnimationFrame(sample)
      }
      Object.assign(window, { cardSamples: samples })
      sample()
    })
    offer.resolve()
    await expect(card).toHaveAttribute('data-state', 'finished')
    await expect.poll(() => wire.map(row => row.state)).toEqual(['ready', 'speaking', 'finished'])
    await page.waitForFunction(() => (window as any).cardSamples.length >= 12)
    const paints = await page.evaluate(() => (window as any).cardSamples.reduce((byState, s) => {
      byState[s.state] = (byState[s.state] || 0) + 1
      return byState
    }, {}))
    const observation = { received: wire, paintedFrames: paints, card: await card.innerText() }
    await info.attach('guest-state-observation.json', { body: JSON.stringify(observation), contentType: 'application/json' })
    console.log('GUEST_STATE_OBSERVATION', JSON.stringify(observation))
    expect.soft(await card.innerText()).toContain('上次发言关注补充已有发言')
    await capture('live')

    await page.reload()
    const refreshed = page.getByTestId('guest-doctor')
    await expect(refreshed).toContainText('夜班负责人')
    expect.soft(await refreshed.innerText()).toContain('上次发言关注补充已有发言')
    expect.soft(await refreshed.innerText()).toContain('急诊医生')
    await expect(page.getByTestId('guest-driver')).toContainText('车队领班')
    expect.soft(await page.getByRole('article').filter({ hasText: '整点发车，夜班交接的人才能估算等多久。' }).innerText()).toContain('急诊医生')
    await capture('refresh')
  } finally {
    offer.resolve(); finish.resolve()
    await engine.shutdown()
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    db.close()
    rmSync(directory, { recursive: true, force: true })
  }
})
