// Explicit live acceptance against the running backend. This process never loads its .env.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from '@playwright/test';
import { openDatabase } from '../../db/connection.mjs';

const [directory, filename, existingRoom] = process.argv.slice(2);
if (!directory || !filename) throw new Error('Usage: node scripts/real-room.mjs OUTPUT_DIR SQLITE_FILE [ROOM_ID]');
const modelName = process.env.ACCEPTANCE_MODEL;
if (!modelName) throw new Error('Set ACCEPTANCE_MODEL to the backend model used for this run');
const api = process.env.ACCEPTANCE_API || 'http://127.0.0.1:3196';
const ui = process.env.ACCEPTANCE_UI || 'http://127.0.0.1:5196';
const topic = process.env.ACCEPTANCE_TOPIC || '县文化馆未来四周的周三晚上只有一间排练室。应该把四晚固定给一支剧团，还是每周重新抽签分配？每晚只能选一种办法。';
const expertCount = Number(process.env.ACCEPTANCE_EXPERTS || 2);
assert.ok(Number.isInteger(expertCount) && expertCount >= 2 && expertCount <= 6, 'Expected 2 to 6 experts');
const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
mkdirSync(directory, { recursive: true });
try {
  let roomId = existingRoom;
  if (!roomId) {
    await page.goto(ui);
    await page.getByRole('button', { name: '新建讨论', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('textbox', { name: '讨论议题' }).fill(topic);
    await dialog.getByRole('spinbutton', { name: '专家人数' }).fill(String(expertCount));
    await dialog.getByRole('button', { name: '生成嘉宾阵容' }).click();
    await page.waitForURL(/#\/confirm\//);
    roomId = page.url().split('/').at(-1);
  } else {
    await page.goto(ui + '/#/studio/' + encodeURIComponent(roomId));
  }
  const snapshot = async () => {
    const response = await fetch(api + '/rooms/' + encodeURIComponent(roomId) + '/snapshot');
    if (!response.ok) throw new Error('Snapshot HTTP ' + response.status);
    return response.json();
  };
  let lastStatus;
  let confirmed = false;
  const seenDuringDiscussion = new Set();
  const deadline = Date.now() + 20 * 60_000;
  let room = await snapshot();
  for (;;) {
    const status = [room.state, room.cursor, room.speeches.length, room.insights.length].join('/');
    if (status !== lastStatus) console.log('ROOM', roomId, status);
    lastStatus = status;
    if (room.state === 'ended' || room.state === 'failed') break;
    if (room.state === 'live') {
      for (const item of room.insights.filter(item => item.kind === 'disagreement' && !item.withdrawnBy)) {
        if (seenDuringDiscussion.has(item.insightId)) continue;
        await page.locator('article[data-kind="disagreement"]').getByText(item.text, { exact: true }).waitFor();
        seenDuringDiscussion.add(item.insightId);
      }
    }
    if (!existingRoom && !confirmed && room.state === 'awaiting_confirmation') {
      await page.getByRole('button', { name: '确认开播', exact: true }).click();
      await page.waitForURL(/#\/studio\//);
      confirmed = true;
    }
    if (Date.now() >= deadline) throw new Error('Live acceptance timed out');
    await delay(500);
    room = await snapshot();
  }
  const verifiedCitations = [];
  if (room.state === 'ended') {
    await page.getByText(room.summary, { exact: true }).waitFor();
    await page.reload();
    await page.getByText(room.summary, { exact: true }).waitFor();
    for (const insight of room.insights.filter(item => item.kind === 'disagreement' && !item.withdrawnBy)) {
      const card = page.locator('article[data-kind="disagreement"]').filter({ has: page.getByText(insight.text, { exact: true }) });
      for (const { speechId } of insight.citations) {
        const speech = room.speeches.find(item => item.speechId === speechId);
        assert.ok(speech && speech.seq < insight.seq, 'Citation must precede its published insight');
        const target = 'speech-' + speechId;
        const button = card.locator(`button[aria-controls="${target}"]`);
        await button.press('Enter');
        const focused = page.locator('article:focus');
        await focused.getByText(speech.text, { exact: true }).waitFor();
        assert.equal(await focused.getAttribute('id'), target);
        verifiedCitations.push({ insightId: insight.insightId, speechId });
      }
    }
  }
  const db = openDatabase(filename, { readOnly: true });
  try {
    const attempts = db.prepare(`SELECT phase, retry, outcome FROM model_attempts
      WHERE room_id = ? ORDER BY attempt_no`).all(roomId);
    const counts = Object.fromEntries(['roster','opening','discussion','summary'].map(phase => [
      phase, { normal: attempts.filter(a => a.phase === phase && a.retry === 0).length,
               retries: attempts.filter(a => a.phase === phase && a.retry > 0).length },
    ]));
    assert.equal(room.topic, topic);
    assert.equal(room.expertCount, expertCount);
    assert.equal(room.stepLimit, 6);
    if (room.startSeq !== null) {
      assert.equal(room.guests.filter(guest => guest.role === 'expert').length, expertCount);
      assert.equal(room.guests.filter(guest => guest.role === 'host').length, 1);
    }
    const progress = db.prepare(`SELECT json_extract(checkpoint_json, '$.round') AS completedSteps
      FROM rooms WHERE id = ?`).get(roomId);
    const events = db.prepare(`SELECT type, count(*) AS count FROM events WHERE room_id = ?
      GROUP BY type ORDER BY type`).all(roomId);
    const eventCounts = Object.fromEntries(events.map(event => [event.type, event.count]));
    assert.ok(attempts.length <= room.stepLimit + 6, 'Room exceeded its attempt budget');
    if (room.state === 'ended') {
      assert.equal(progress.completedSteps, room.stepLimit);
      assert.equal(eventCounts['room.started'], 1);
      assert.equal(eventCounts['room.ended'], 1);
      assert.equal(eventCounts['speech.published'], room.speeches.length);
    }
    const insightHistory = db.prepare(`SELECT payload_json FROM events WHERE room_id = ?
      AND type = 'insight.published' ORDER BY seq`).all(roomId).map(row => JSON.parse(row.payload_json).insight);
    const artifact = { model: modelName, counts, attempts,
      completedSteps: progress.completedSteps, cursor: room.cursor, eventCounts,
      summaryReadAfterRefresh: room.state === 'ended', roomId, topic: room.topic, expertCount: room.expertCount, stepLimit: room.stepLimit, state: room.state,
      guests: room.guests.map(({guestId, name, role, title, occupation}) => ({guestId, name, role, title, occupation})),
      speeches: room.speeches, insights: room.insights, insightHistory, liveDisagreementsSeen: [...seenDuringDiscussion],
      verifiedCitations, summary: room.summary, failure: room.failure };
    writeFileSync(join(directory, 'gemini-room.json'), JSON.stringify(artifact, null, 2) + '\n', { mode: 0o600 });
    console.log(JSON.stringify({ roomId, state: room.state, counts }));
  } finally { db.close(); }
  if (room.state !== 'ended') process.exitCode = 1;
} finally { await browser.close(); }
