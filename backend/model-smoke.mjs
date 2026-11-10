// Run on the backend of a confirmed free-tier project. One step costs four normal calls.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initializeSchema, openDatabase } from '../db/connection.mjs';
import { createEngine } from './engine.mjs';
import { createGeminiModel } from './model.mjs';

if (!process.env.GEMINI_API_KEY?.trim()) {
  console.log('SKIP 后端未配置 GEMINI_API_KEY。真实短场调用 0 次，重试 0 次。');
} else if (!process.argv.includes('--free-project')) {
  console.log('SKIP 请在已确认免费额度的项目中传入 --free-project 运行一场真实讨论。');
} else {
  const directory = mkdtempSync(join(tmpdir(), 'roundtable-gemini-'));
  const db = openDatabase(join(directory, 'short-room.sqlite'));
  const model = createGeminiModel();
  const engine = createEngine({ db, model });
  try {
    initializeSchema(db);
    const { roomId } = engine.create({ topic: '社区读书会只有一小时，先讨论书中的反例还是先分组摘录？', expertCount: 2, stepLimit: 1 });
    engine.requestRoster(roomId);
    await engine.drain();
    if (engine.snapshot(roomId).state === 'awaiting_confirmation') {
      engine.start(roomId);
      await engine.drain();
    }
    const { state, summary, failure } = engine.snapshot(roomId);
    const counts = db.prepare(`SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE retry=0) AS normal,
      COUNT(*) FILTER (WHERE retry>0) AS retries FROM model_attempts WHERE room_id=?`).get(roomId);
    console.log(JSON.stringify({ model: model.modelName, state, ...counts, result: summary ?? failure?.message }));
    if (state !== 'ended') process.exitCode = 1;
  } finally {
    await engine.shutdown();
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
}
