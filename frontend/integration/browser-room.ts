import { expect, type Page } from '@playwright/test'

export type ReceivedFrame = { id: string; event: string; data: string }

export function publicFrame(frame: ReceivedFrame) {
  return { seq: Number(frame.id), event: frame.event, data: JSON.parse(frame.data) }
}

export function expectPersistedFrame(frame: ReceivedFrame, stored: ReturnType<typeof publicFrame>) {
  expect(publicFrame(frame)).toEqual(stored)
}

export async function observeEventSource(page: Page) {
  const wire: ReceivedFrame[] = []
  const network = await page.context().newCDPSession(page)
  await network.send('Network.enable')
  network.on('Network.eventSourceMessageReceived', e => {
    wire.push({ id: e.eventId, event: e.eventName, data: e.data })
  })
  return wire
}

export async function prepareRoom(page: Page, topic: string, experts: number) {
  await page.goto('/')
  await page.getByRole('button', { name: '新建讨论', exact: true }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('textbox', { name: '讨论议题' }).fill(topic)
  await dialog.getByRole('spinbutton', { name: '专家人数' }).fill(String(experts))
  const creation = page.waitForResponse(response =>
    new URL(response.url()).pathname === '/rooms' && response.request().method() === 'POST',
  )
  await dialog.getByRole('button', { name: '生成嘉宾阵容' }).click()
  const response = await creation
  expect(response.status()).toBe(201)
  const created: { roomId: string; ownerToken: string } = await response.json()
  await expect(page.getByRole('list', { name: '嘉宾阵容' }).getByRole('listitem')).toHaveCount(experts + 1)
  return created
}
