import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { initializeSchema, openDatabase } from '../db/connection.mjs';
import { createEngine } from './engine.mjs';
import { createRoomServer, localOrigins } from './http.mjs';
import { createGeminiModel } from './model.mjs';

const port = Number(process.env.PORT || 3001);
const filename = resolve(process.env.ROUNDTABLE_DB || './data/roundtable.sqlite');
mkdirSync(dirname(filename), { recursive: true });
const db = openDatabase(filename);
initializeSchema(db);
const engine = createEngine({ db, model: createGeminiModel(), log: entry => console.info(JSON.stringify(entry)) });
const origins = process.env.FRONTEND_ORIGIN ? [new URL(process.env.FRONTEND_ORIGIN).origin] : localOrigins;
const server = createRoomServer({ db, engine, origins });
server.listen(port, '127.0.0.1', () => {
  engine.recover();
  console.info(`圆桌后端已启动 http://127.0.0.1:${port}`);
});
let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  server.close();
  server.closeAllConnections();
  await engine.shutdown();
  db.close();
}
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
