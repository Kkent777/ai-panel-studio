import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { openDatabase, initializeSchema } from '../../db/connection.mjs'
import { createEngine } from '../../backend/engine.mjs'
import { createRoomServer } from '../../backend/http.mjs'
import { apiPort, uiOrigin } from '../playwright.live.config'
import { observeEventSource, prepareRoom, publicFrame } from './browser-room'

const archived = JSON.parse(readFileSync(new URL('../../docs/stage-06/gemini-room.json', import.meta.url), 'utf8'))
const guestIndex = (id: string) => archived.guests.findIndex(guest => guest.guestId === id)
const rehearsal = {
  topic: archived.topic,
  guests: archived.guests.map(guest => guest.name),
  turns: archived.speeches.map(speech => ({ speaker: guestIndex(speech.guestId), text: speech.text })),
  premature: archived.insightHistory.find(item => item.seq === 19).text,
  supported: archived.insightHistory.find(item => item.seq === 34).text,
  badSummary: archived.summary, unsupportedClaim: '最大化服务于公共文化事业',
}
const library = {
  topic: '图书馆周五唯一一间自习室，应该按到场顺序入座还是提前预约？',
  guests: ['沈莉', '吴雨', '周海'],
  turns: [
    { speaker: 0, text: '周五的自习室，是先到先坐还是提前预约？' },
    { speaker: 1, text: '我支持先到先坐，临时有空的读者也可以来。' },
    { speaker: 2, text: '我支持提前预约，远道而来的读者才不会白跑。' },
    { speaker: 1, text: '周五下午常有空位，先到先坐可以减少等待。' },
    { speaker: 2, text: '读者要坐一小时公交，我还是希望他出门前就能订到座。' },
    { speaker: 1, text: '我愿意登记空座，但周五仍支持现场入座。' },
    { speaker: 2, text: '如果能提前订座，我愿意在登记时留下到场时间。' },
  ],
  premature: '有人支持现场入座，另一人已明确主张预约。',
  supported: '两位嘉宾对周五改用预约还是继续现场入座持不同意见。',
  badSummary: '大家都赞成把闭馆时间推迟到午夜。', unsupportedClaim: '闭馆时间推迟到午夜',
}

for (const [name, scenario] of [['真实排练室', rehearsal], ['图书馆新题', library]] as const) {
  test(`${name}：观众只收到有表态支撑的分歧，刷新后仍读到相同收尾`, async ({ page }) => {
    const directory = mkdtempSync(join(tmpdir(), 'roundtable-editorial-'))
    const db = openDatabase(join(directory, 'room.sqlite'))
    initializeSchema(db)
    const begin = Promise.withResolvers<void>()
    const reviewed = Promise.withResolvers<void>()
    let step = 0
    const model = {
      async generateRoster() {
        return scenario.guests.map((name, index) => ({
          id: String(index), name, role: index ? 'expert' : 'host', occupation: '讨论嘉宾',
          title: ['主持人', '甲方嘉宾', '乙方嘉宾'][index], stance: '讨论本场的分配决定。',
          color: ['#516878', '#26705A', '#A95D42'][index],
        }))
      },
      async open() { return { id: 'opening', speakerId: '0', text: scenario.turns[0].text } },
      async discuss({ transcript }) {
        const current = ++step
        if (current === 1) await begin.promise
        if (current === 3) await reviewed.promise
        const turn = scenario.turns[current]
        const refs = (indices: number[]) => indices.map(index => transcript[index].speechId)
        const insights = current === 2 ? [{ kind: 'disagreement', text: scenario.premature, sourceIds: refs([0, 1]) }]
          : current === 5 ? [{ kind: 'disagreement', text: scenario.supported, sourceIds: refs([1, 2, 3, 4]) }] : []
        return { candidates: [{ id: 'offer-' + current, speakerId: String(turn.speaker), intent: 'rebut',
          replyTo: transcript.at(-1).speechId, text: turn.text }], hostFollowUp: null, insights }
      },
      async summarize() { return scenario.badSummary },
    }
    const engine = createEngine({ db, model, log() {} })
    const server = createRoomServer({ db, engine, origins: [uiOrigin] })
    server.listen(apiPort, '127.0.0.1')
    await once(server, 'listening')
    try {
      const wire = await observeEventSource(page)
      const { roomId } = await prepareRoom(page, scenario.topic, 2)
      const stream = page.waitForResponse(response => response.url().includes('/events?after='))
      await page.getByRole('button', { name: '确认开播' }).click()
      await expect(page.getByText(scenario.turns[0].text, { exact: true })).toBeVisible()
      await stream
      begin.resolve()
      await expect(page.getByText(scenario.turns[2].text, { exact: true })).toBeVisible()
      expect(engine.snapshot(roomId).insights).toEqual([])
      await expect(page.getByText(scenario.premature, { exact: true })).toHaveCount(0)
      reviewed.resolve()
      await expect(page.getByText(scenario.supported, { exact: true })).toBeVisible()
      await expect.poll(() => wire.filter(e => e.event === 'room.ended')).toHaveLength(1)

      const snapshot = engine.snapshot(roomId)
      const summaries = wire.filter(e => e.event === 'room.ended').map(frame => publicFrame(frame).data.summary)
      const findings = wire.filter(e => e.event === 'insight.published').map(frame => publicFrame(frame).data.insight)
      expect(findings).toEqual(snapshot.insights)
      expect(findings.map(item => item.text)).toEqual([scenario.supported])
      expect(findings[0].citations.map(({ speechId }) => snapshot.speeches.find(s => s.speechId === speechId).text))
        .toEqual(scenario.turns.slice(1, 5).map(turn => turn.text))
      expect(summaries).toEqual([snapshot.summary])
      expect(snapshot.summary).toContain(scenario.supported)
      expect(snapshot.summary).not.toContain(scenario.unsupportedClaim)
      await expect(page.getByText(snapshot.summary, { exact: true })).toBeVisible()
      await page.reload()
      await expect(page.getByText(snapshot.summary, { exact: true })).toBeVisible()
      await expect(page.getByText(scenario.premature, { exact: true })).toHaveCount(0)
      expect(step).toBe(6)
    } finally {
      begin.resolve()
      reviewed.resolve()
      await engine.shutdown()
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
      db.close()
      rmSync(directory, { recursive: true, force: true })
    }
  })
}
