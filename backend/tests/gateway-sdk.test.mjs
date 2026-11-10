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
  const opening = wire[1].body;
  expect(opening.systemInstruction.parts[0].text).toMatch(/一句.*问句/);
  expect(opening.generationConfig.responseJsonSchema.properties.text.description).toMatch(/一句.*问句/);
  const discussion = wire[2].body.generationConfig.responseJsonSchema.properties;
  expect(discussion.candidates.items.properties.text.description).toContain('一至两句');
  expect(discussion.hostFollowUp.anyOf[0].properties.text.description).toContain('一至两句');
  for (const { url, body } of wire) {
    expect(url).toContain('models/test-text-model:generateContent');
    expect(body.generationConfig).toMatchObject({ responseMimeType: 'application/json', responseJsonSchema: expect.any(Object) });
    expect(JSON.parse(body.contents[0].parts[0].text)).toEqual({ roomId: 'A', topic: '新议题' });
  }
});

it('三句开场整条拒绝，只记一次请求', async () => {
  const { db, room } = get();
  const roomId = room();
  const model = createGeminiModel({ apiKey: 'test-only', fetchImpl: async () => generated({
    id: 'opening', speakerId: 'host', text: '欢迎大家。本月只有四个时段。哪些申请应优先？',
  }) });
  await expect(callModel({ db, model }, 'opening', { roomId })).rejects.toMatchObject({ code: 'MODEL_OUTPUT' });
  expect(db.prepare('SELECT outcome FROM model_attempts WHERE room_id=?').all(roomId)).toEqual([{ outcome: 'failed' }]);
});

it('真实阵容的讨论要求每位专家表态，即使全体沉默也有本场主持人的追问可播', async () => {
  const { db, room, guests } = get();
  const members = guests.map(guest => guest.role === 'host' ? { ...guest, id: 'moderator-42' } : guest);
  const roomId = room({ guests: members });
  const experts = members.filter(member => member.role === 'expert');
  let schema;
  const text = '请哪位专家具体说明这一做法如何分配时段？';
  const model = createGeminiModel({ apiKey: 'test-only', fetchImpl: async (_, init) => {
    schema = JSON.parse(init.body).generationConfig.responseJsonSchema;
    const fallback = schema.properties.hostFollowUp;
    if (fallback.anyOf) return generated({ candidates: [], insights: [], hostFollowUp: null });
    const candidates = experts.map(({ id }) => ({ id: 'silent-' + id, speakerId: id, intent: 'silent', replyTo: null, text: '' }));
    return generated({ candidates, insights: [], hostFollowUp: { id: 'q', speakerId: fallback.properties.speakerId.enum[0], text } });
  } });
  const { runDiscussionRound } = await import('../round.mjs');
  await expect(runDiscussionRound(db, model, roomId)).resolves.toBeUndefined();
  expect(schema.required).toContain('hostFollowUp');
  const { candidates, hostFollowUp } = schema.properties;
  expect(hostFollowUp.properties.speakerId.enum).toEqual(['moderator-42']);
  expect(candidates.minItems).toBe(experts.length);
  for (const { id } of experts) expect(candidates.description).toContain(id);
  expect(db.prepare('SELECT guest_id, text FROM published_speeches WHERE room_id=?').all(roomId)).toEqual([
    { guest_id: 'moderator-42', text },
  ]);
});

it('SDK 的 429 保留 HTTP Retry-After，且 SDK 内部不私自重试', async () => {
  let calls = 0;
  const model = createGeminiModel({ apiKey: 'test-only', fetchImpl: async () => {
    calls++;
    return Response.json({ error: { code: 429, message: 'upstream-secret', details: [
      { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '26s' },
    ] } }, { status: 429, headers: { 'Retry-After': '17' } });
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

const retryInfoType = 'type.googleapis.com/google.rpc.RetryInfo';

it.each([
  [429, [{ '@type': retryInfoType, retryDelay: '26.265s' }], '27'],
  [429, [{ '@type': retryInfoType, retryDelay: '26s' }], '26'],
  [429, [], null],
  [429, [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', retryDelay: '26s' }], null],
  [429, [{ '@type': retryInfoType, retryDelay: '26s\r\nX-Custom: poison' }], null],
  [503, [{ '@type': retryInfoType, retryDelay: '26s' }], null],
])('仅采纳 429 标准 RetryInfo 里的合法时长 %#', async (status, details, expected) => {
  const model = createGeminiModel({ apiKey: 'test-only', fetchImpl: async () => Response.json(
    { error: { message: 'upstream-secret: retry in 77s', details } }, { status },
  ) });
  const error = await model.open({ roomId: 'A' }).catch(reason => reason);
  expect(error.status).toBe(status);
  expect(error.headers.get('Retry-After')).toBe(expected);
  expect(error.message).not.toContain('upstream-secret');
});

it('429 正文超过 16 KiB 立即取消读取，不返回正文或其中的等待时长', async () => {
  let canceled = false;
  const response = new Response(new ReadableStream({
    start(controller) {
      const payload = { error: { details: [{ '@type': retryInfoType, retryDelay: '51s' }] } };
      controller.enqueue(new TextEncoder().encode(JSON.stringify(payload).padEnd(16 * 1024 + 1)));
    },
    cancel() { canceled = true; },
  }), { status: 429 });
  const model = createGeminiModel({ apiKey: 'test-only', fetchImpl: async () => response });
  const error = await model.open({ roomId: 'A' }).catch(reason => reason);
  expect({ status: error.status, retry: error.headers.get('Retry-After'), canceled }).toEqual({ status: 429, retry: null, canceled: true });
});

it('无响应头且正文为损坏的 JSON 时保留 429', async () => {
  const model = createGeminiModel({ apiKey: 'test-only', fetchImpl: async () => new Response('secret-invalid-json', { status: 429 }) });
  const error = await model.open({ roomId: 'A' }).catch(reason => reason);
  expect(error.status).toBe(429);
  expect(error.headers.has('Retry-After')).toBe(false);
  expect(error.message).not.toContain('secret-invalid-json');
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

it('首轮不得把 c-1/c-2 草稿写进洞察；后续 SDK 只给已播来源及已发布的修订目标', async () => {
  const { db, room, addSpeech } = get();
  const roomId = room();
  addSpeech(roomId, { id: 'published-host', speakerId: 'host', text: '我建议轮流分配四个周三晚。' });
  const { runDiscussionRound } = await import('../round.mjs');
  const sent = [];
  const model = createGeminiModel({ apiKey: 'test-only', fetchImpl: async (_, init) => {
    const request = JSON.parse(init.body);
    const fields = request.generationConfig.responseJsonSchema.properties;
    const schema = fields.insights;
    const input = JSON.parse(request.contents[0].parts[0].text);
    sent.push({ schema, input, replyTo: fields.candidates.items.properties.replyTo });
    // Reproduce the observed upstream proposal when unsupported citations are allowed by the wire schema.
    const sources = schema.items.properties.sourceIds.items.enum;
    const insights = schema.maxItems === 0 ? [] :
      [{ kind: 'disagreement', text: '双方对是否轮流分配四个周三晚意见不同。', sourceIds: sources?.slice(0, 2) ?? [input.transcript[0].speechId, 'c02'] }];
    return generated({ candidates: [{ id: 'c02', speakerId: 'manager', intent: 'jump_in', replyTo: input.transcript[0].speechId, text: '我反对轮流分配四个周三晚。我建议四晚固定给同一支剧团。' }],
      hostFollowUp: null, insights });
  }});
  await expect(runDiscussionRound(db, model, roomId)).resolves.toBeUndefined();
  const published = db.prepare('SELECT id AS speechId,guest_id AS guestId FROM published_speeches WHERE room_id=? ORDER BY seq').all(roomId);
  expect(published).toHaveLength(2);
  await expect(runDiscussionRound(db, model, roomId)).resolves.toBeUndefined();
  expect(db.prepare('SELECT speech_id FROM citations WHERE room_id=? ORDER BY position').all(roomId).map(row => row.speech_id))
    .toEqual(published.map(row => row.speechId));
  expect(db.prepare('SELECT reply_to FROM model_candidates WHERE room_id=? AND step_no=1').get(roomId).reply_to).toBe('published-host');
  expect(sent[0].schema.maxItems).toBe(0);
  expect(sent[0].replyTo.anyOf).toEqual([{ type: 'string', enum: ['S1'] }, { type: 'null' }]);
  expect(sent[1].schema).not.toHaveProperty('maxItems');
  const sources = sent[1].schema.items.properties.sourceIds;
  expect(sources).not.toHaveProperty('maxItems');
  expect(sources.items.enum).toEqual(['S1', 'S2']);
  expect(sent[1].input.transcript.map(turn => turn.speechId)).toEqual(['S1', 'S2']);
  expect(sent[1].schema.items.properties).not.toHaveProperty('revisesId');
  await model.discuss({ roomId, topic: '周三排练应固定给一支剧团，还是每周重新抽签？', transcript: published,
    insights: [{ insightId: 'I1', citations: [{ speechId: 'older' }] }] });
  expect(sent[2].input.decisionOptions).toEqual(['固定给一支剧团', '每周重新抽签']);
  const fields = sent[2].schema.items.properties;
  expect(fields.sourceIds.items.enum).toEqual(['S1', 'S2', 'S3']);
  expect(sent[2].input.insights[0].citations).toEqual([{ speechId: 'S3' }]);
  expect(sent[2].replyTo.anyOf).toEqual([{ type: 'string', enum: ['S1', 'S2'] }, { type: 'null' }]);
  expect(fields.revisesId.description).toContain('I1');
  expect(fields.revisesId.anyOf).toEqual([{ type: 'string' }, { type: 'null' }]);
});

it.each(['c02', 'S99', 'other-room-id'])('SDK 替代响应伪造引文 %s 时拒绝整条提案', async sourceId => {
  const model = createGeminiModel({ apiKey: 'test-only', fetchImpl: async () => generated({
    candidates: [{ id: 'c02', speakerId: 'g1', intent: 'jump_in', replyTo: null, text: '本轮刚提出的说法。' }],
    insights: [{ kind: 'consensus', text: '伪造的共识。', sourceIds: ['S1', sourceId] }], hostFollowUp: null,
  }) });
  const transcript = [{ speechId: 'a', guestId: 'g1' }, { speechId: 'b', guestId: 'g2' }];
  await expect(model.discuss({ roomId: 'A', transcript, insights: [] })).rejects.toMatchObject({ code: 'MODEL_OUTPUT' });
});

const collectionTopic = '维修单应该上门取件，还是快递寄送？';
const collectionLines = ['我选择上门取件。', '我选择快递寄送。'];

it('由 Gemini 自愿选择的公开话语与它自己的理由在正常发布路径播出，各步仍只请求一次', async () => {
  const { db, room, addSpeech } = get();
  const roomId = room({ topic: collectionTopic });
  addSpeech(roomId, { id: 'opening', speakerId: 'host', text: collectionTopic });
  const said = ['因为值班员可以直接核对单号。', '因为远程客户能节省路程。'];
  const schemas = [];
  const model = createGeminiModel({ apiKey: 'test-only', fetchImpl: async (_, init) => {
    const body = JSON.parse(init.body);
    const turn = schemas.push(body.generationConfig.responseJsonSchema.properties.candidates.items) - 1;
    const input = JSON.parse(body.contents[0].parts[0].text);
    return generated({ candidates: [{ id: 'choice-' + turn, speakerId: ['manager', 'engineer'][turn],
      intent: 'supplement', replyTo: input.transcript.at(-1).speechId, choiceLine: collectionLines[turn], text: said[turn] }],
    hostFollowUp: null, insights: [] });
  } });
  const { runDiscussionRound } = await import('../round.mjs');
  await runDiscussionRound(db, model, roomId);
  await runDiscussionRound(db, model, roomId);
  expect(schemas).toHaveLength(2);
  for (const schema of schemas) {
    expect(schema.required).toContain('choiceLine');
    expect(schema.properties.choiceLine.anyOf).toEqual([{ type: 'string', enum: collectionLines }, { type: 'null' }]);
  }
  const { readSnapshot } = await import('../store.mjs');
  const final = readSnapshot(db, roomId);
  expect(final.speeches.slice(1).map(s => s.text)).toEqual(said.map((body, i) => collectionLines[i] + body));
  expect(final.speeches.some(s => Object.hasOwn(s, 'choiceLine'))).toBe(false);
  expect(final.insights[0]?.citations).toEqual(final.speeches.slice(1).map(({ speechId }) => ({ speechId })));
});

it.each([
  ['放弃选边', null, '我还需要核对路线。', '', 'supplement'],
  ['沉默', collectionLines[0], '', '', 'silent'],
  ['上次已亲口选择', collectionLines[0], '因为路线变短了。', '我选择快递寄送。票据还需核对。', 'supplement'],
  ['曾用自己的措辞表态', collectionLines[0], '因为路线变短了。', '我支持快递寄送。', 'supplement'],
  ['正文已有原话', collectionLines[0], '我选择上门取件。因为需要核对单号。', '', 'supplement'],
  ['两句原文都保留', collectionLines[0], '因为需要核对订单。这一单已经预约。', '', 'supplement'],
  ['空的理由', collectionLines[0], '因为。', '', 'supplement'],
  ['理由选择另一方', collectionLines[0], '因为我支持快递寄送。', '', 'supplement'],
  ['理由未声明因果', collectionLines[0], '我只在有人值班时同意。', '', 'supplement'],
  ['合成后超过单条长度上限', collectionLines[0], '因为' + '甲'.repeat(1196) + '。', '', 'supplement'],
])('%s：完整保留模型正文并移除仅在生成时使用的字段', async (_, choiceLine, text, earlier, intent) => {
  const model = createGeminiModel({ apiKey: 'test-only', fetchImpl: async () => generated({
    candidates: [{ id: 'c', speakerId: 'manager', intent, replyTo: null, text, choiceLine }],
    hostFollowUp: null, insights: [],
  }) });
  const transcript = earlier ? [{ speechId: 'a', guestId: 'manager', text: earlier }] : [];
  const out = await model.discuss({ roomId: 'A', topic: collectionTopic, transcript, insights: [] });
  expect(out.candidates[0]).toEqual({ id: 'c', speakerId: 'manager', intent, replyTo: null, text });
});

it('超出本房候选公开原话的枚举值会被拒绝', async () => {
  const model = createGeminiModel({ apiKey: 'test-only', fetchImpl: async () => generated({
    candidates: [{ id: 'c', speakerId: 'manager', intent: 'jump_in', replyTo: null,
      choiceLine: '我选择延期送修。', text: '因为这项账单需要核对。' }],
    hostFollowUp: null, insights: [],
  }) });
  await expect(model.discuss({ roomId: 'A', topic: collectionTopic })).rejects.toMatchObject({ code: 'MODEL_OUTPUT' });
});
