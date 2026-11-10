import { expect, it } from 'vitest';
import { createGeminiModel } from '../model.mjs';
import { callModel } from '../gateway.mjs';
import { useEngineFixture } from './support.mjs';

const get = useEngineFixture();
const generated = value => Response.json({ candidates: [{ content: { role: 'model', parts: [{ text: JSON.stringify(value) }] } }] });

it('Gemini SDK 发结构化请求，按服务端模板和本房输入生成四类提案', async () => {
  const { db, room, guests } = get();
  room();
  const proposals = [guests, { id: 'q', speakerId: 'host', text: '哪个方案可以先试？' },
    { candidates: [], insights: [], hostFollowUp: null }, '主持人建议先做一次小范围试行。'];
  const wire = [];
  const model = createGeminiModel({
    apiKey: 'test-only', modelName: 'test-text-model',
    fetchImpl: async (url, init) => {
      wire.push({ url: String(url), body: JSON.parse(init.body) });
      return generated(proposals[wire.length - 1]);
    },
  });
  for (const [index, phase] of ['roster', 'opening', 'discussion', 'summary'].entries()) {
    await expect(callModel({ db, model }, phase, { roomId: 'A', topic: '新议题' })).resolves.toEqual(proposals[index]);
  }
  expect(new Set(wire.map(r => r.body.systemInstruction.parts[0].text)).size).toBe(4);
  for (const { url, body } of wire) {
    expect(url).toContain('models/test-text-model:generateContent');
    expect(body.generationConfig).toMatchObject({ responseMimeType: 'application/json', responseJsonSchema: expect.any(Object) });
    expect(JSON.parse(body.contents[0].parts[0].text)).toEqual({ roomId: 'A', topic: '新议题' });
  }
});

it('SDK 的 429 保留 HTTP Retry-After，且 SDK 内部不私自重试', async () => {
  let calls = 0;
  const model = createGeminiModel({ apiKey: 'test-only', fetchImpl: async () => {
    calls++;
    return Response.json({ error: { code: 429, message: 'upstream-secret' } }, { status: 429, headers: { 'Retry-After': '17' } });
  } });
  const error = await model.open({ roomId: 'A' }).catch(reason => reason);
  expect(error.status).toBe(429);
  expect(error.headers.get('Retry-After')).toBe('17');
  expect(error.message).not.toContain('upstream-secret');
  expect(calls).toBe(1);
});

it('429 的错误正文损坏时仍按响应头退避，对外错误和 SDK 均无需读取上游正文', async () => {
  let bodyRead = false;
  const broken = new Response('secret-invalid-json', {
    status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '3' },
  });
  broken.json = async () => { bodyRead = true; throw new Error('invalid upstream body'); };
  const model = createGeminiModel({ apiKey: 'test-only', fetchImpl: async () => broken });
  const error = await model.open({ roomId: 'A' }).catch(reason => reason);
  expect({ status: error.status, retry: error.headers.get('Retry-After'), bodyRead })
    .toEqual({ status: 429, retry: '3', bodyRead: false });
});

it('缺少本机凭证时不发请求，也不消耗房间的网络尝试额度', async () => {
  const { db, room } = get();
  room();
  let sent = 0;
  const model = createGeminiModel({ apiKey: '', fetchImpl: async () => { sent++; return generated(null); } });
  await expect(callModel({ db, model }, 'roster', { roomId: 'A' })).rejects.toMatchObject({ code: 'MODEL_UNAVAILABLE' });
  const { attempts } = db.prepare('SELECT COUNT(*) AS attempts FROM model_attempts WHERE room_id=?').get('A');
  expect({ sent, attempts }).toEqual({ sent: 0, attempts: 0 });
});
