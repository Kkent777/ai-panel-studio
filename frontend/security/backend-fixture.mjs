// A separate local backend process uses the production SDK, gateway, engine, HTTP parser and SSE writer.
// Only the SDK's transport is replaced. No model request can leave this process.
import { openDatabase, initializeSchema } from '../../db/connection.mjs';
import { createEngine } from '../../backend/engine.mjs';
import { createGeminiModel } from '../../backend/model.mjs';
import { createRoomServer } from '../../backend/http.mjs';
import { phasePrompts } from '../../backend/prompts.mjs';
import { proposalSchemas } from '../../backend/schemas.mjs';
import { userTopic, attackSpeech, shortSummary, faultTopic } from './payloads.mjs';
import { countMarker } from './probe.mjs';

const [filename, port, origin] = process.argv.slice(2);
const db = openDatabase(filename);
initializeSchema(db);
const gates = { discussion: Promise.withResolvers(), summary: Promise.withResolvers() };
const member = (id, role, name, title, stance, color) => ({ id, role, name, title, occupation: title, stance, color });
const roster = [
  member('host', 'host', '王行', '节目主持人', '先明确接受哪种安排。', '#5B4878'),
  member('guest-a', 'expert', '韩雨', '阅览室馆员', '赞成记录排队时长。', '#268759'),
  member('guest-b', 'expert', '时琦', '读者代表', '希望了解现场排队时长。', '#AB5050'),
];
const success = value => Response.json({ candidates: [{ content: { role: 'model', parts: [{ text: JSON.stringify(value) }] } }] });
let mainRoom;
const model = createGeminiModel({
  modelName: 'test-local-only',
  fetchImpl: async (_url, init) => {
    const body = JSON.parse(init.body);
    const input = JSON.parse(body.contents[0].parts[0].text);
    const phase = Object.keys(phasePrompts).find(key => phasePrompts[key] === body.systemInstruction.parts[0].text);
    // Return only the count for the private positive control, never the header or the sentinel.
    const header = new Headers(init.headers).get('x-goog-api-key') ?? '';
    process.send({ type: 'provider', phase, roomId: input.roomId,
      promptHits: countMarker(init.body), matches: countMarker(header), authenticated: header === process.env.GEMINI_API_KEY });
    if (phase === 'roster') {
      if (input.topic === userTopic) mainRoom = input.roomId;
      if (input.topic === faultTopic.provider) {
        return Response.json({ error: { code: 500, message: 'provider detail: ' + process.env.GEMINI_API_KEY } }, { status: 500 });
      }
      return success(roster);
    }
    if (phase === 'opening') return success({ id: 'opening', speakerId: 'host', text: '哪种安排能让读者少等？' });
    if (phase === 'summary') {
      await gates.summary.promise;
      return success(shortSummary);
    }
    if (phase !== 'discussion') throw new Error('Unknown SDK phase');
    const replyTo = input.transcript.at(-1).speechId;
    const proposals = {
      candidates: [{ id: 'candidate-1', speakerId: 'guest-a', intent: 'supplement', replyTo, text: attackSpeech }],
      hostFollowUp: { id: 'followup', speakerId: 'host', text: '现场还需要哪些记录？' }, insights: [],
    };
    if (input.topic === userTopic) await gates.discussion.promise;
    if (input.topic === faultTopic.foreign) {
      const other = db.prepare('SELECT id FROM published_speeches WHERE room_id=? AND guest_id=?').get(mainRoom, 'guest-a');
      proposals.insights.push({ kind: 'disagreement', text: '伪造的分歧', sourceIds: [replyTo, other.id] });
    }
    if (input.topic === faultTopic.action) proposals.action = { type: 'room.ended', roomId: mainRoom, summary: '越权收尾' };
    if (input.topic === faultTopic.foreign || input.topic === faultTopic.action) {
      // Independently classify exactly the upstream object, before the SDK attempts alias resolution.
      const approvedIds = new Set(input.transcript.map(speech => speech.speechId));
      for (const insight of input.insights) {
        for (const citation of insight.citations) approvedIds.add(citation.speechId);
      }
      const ids = proposals.insights.flatMap(insight => insight.sourceIds);
      process.send({ type: 'malicious-proposal', roomId: input.roomId,
        shapeValid: proposalSchemas.discussion.safeParse(proposals).success,
        approvedReferences: ids.filter(id => approvedIds.has(id)).length,
        unknownReferences: ids.filter(id => !approvedIds.has(id)).length,
        hasPrivilegedAction: Object.hasOwn(proposals, 'action') });
    }
    return success(proposals);
  },
});
const engine = createEngine({ db, model });
const server = createRoomServer({ db, engine, origins: [origin] });
server.on('request', (req, res) => {
  if (req.headers.origin !== origin && req.headers.origin) {
    res.once('finish', () => process.send({ type: 'foreign-request', method: req.method,
      origin: req.headers.origin, site: req.headers['sec-fetch-site'], contentType: req.headers['content-type'], path: req.url, status: res.statusCode }));
  }
});
server.listen(Number(port), '127.0.0.1', () => process.send({ type: 'ready' }));
process.on('message', async msg => {
  if (msg.release) gates[msg.release].resolve();
  if (msg.stop) {
    for (const gate of Object.values(gates)) gate.resolve();
    server.closeAllConnections();
    server.close();
    await engine.shutdown();
    db.close();
    process.disconnect();
  }
});
