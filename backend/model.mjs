import { GoogleGenAI } from '@google/genai';
import { publicChoice, questionChoices } from './choice-evidence.mjs';
import { choiceStatements, geminiSchema, utterance } from './schemas.mjs';
import { phasePrompts } from './prompts.mjs';

async function retryInfoSeconds(body) {
  if (!body) return null;
  const reader = body.getReader();
  const bytes = Buffer.alloc(16 * 1024);
  let used = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (used + value.byteLength > bytes.length) {
        await reader.cancel();
        return null;
      }
      bytes.set(value, used);
      used += value.byteLength;
    }
    const details = JSON.parse(bytes.toString('utf8', 0, used))?.error?.details;
    if (!Array.isArray(details)) return null;
    const info = details.find(detail => detail?.['@type'] === 'type.googleapis.com/google.rpc.RetryInfo');
    if (typeof info?.retryDelay !== 'string') return null;
    const duration = /^(\d{1,12})(?:\.(\d{1,9}))?s$/u.exec(info.retryDelay);
    if (!duration || Number(duration[1]) > 315576000000) return null;
    return String(Number(duration[1]) + (Number(duration[2]) > 0 ? 1 : 0));
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}

// Consume the provider-only selection. If it cannot be spoken as written
// together with the reason, the candidate keeps their original speech.
function composeChoice(candidate, options, lines, transcript) {
  const { choiceLine, speakerId, intent, text } = candidate;
  delete candidate.choiceLine;
  if (choiceLine == null) return;
  if (!lines.includes(choiceLine)) {
    throw Object.assign(new Error('模型选择了本议题之外的公开原话。'), { code: 'MODEL_OUTPUT' });
  }
  if (intent === 'silent' || typeof text !== 'string' || !/^因为[^\s。！？!?，,]/u.test(text) || lines.some(line => text.includes(line))) return;
  const reasonChoice = publicChoice(text.slice(2), options);
  if (reasonChoice && lines[reasonChoice.index] !== choiceLine) return;
  const alreadyChose = transcript.some(speech => speech.guestId === speakerId && typeof speech.text === 'string'
    && (lines.some(line => speech.text.startsWith(line)) || publicChoice(speech.text, options)));
  if (!alreadyChose && utterance.safeParse(choiceLine + text).success) candidate.text = choiceLine + text;
}

export function createGeminiModel({
  apiKey = process.env.GEMINI_API_KEY,
  modelName = process.env.GEMINI_MODEL || 'gemini-3.1-flash-lite',
  fetchImpl = globalThis.fetch,
} = {}) {
  const client = apiKey ? new GoogleGenAI({
    apiKey, vertexai: false, httpOptions: { baseUrl: 'https://generativelanguage.googleapis.com' },
  }) : null;

  async function request(phase, input, signal) {
    if (!client) throw Object.assign(new Error('尚未配置 Gemini 凭证。'), { code: 'MODEL_UNAVAILABLE' });
    let retryAfter = null;
    try {
      const response = await client.models.generateContent({
        model: modelName,
        contents: JSON.stringify(input),
        config: {
          systemInstruction: phasePrompts[phase],
          responseMimeType: 'application/json',
          responseJsonSchema: geminiSchema(phase, input),
          abortSignal: signal,
          maxOutputTokens: 4096,
          httpOptions: {
            // Each network attempt must be charged to this room by the gateway.
            retryOptions: { attempts: 1 },
            fetch: async (url, init) => {
              const reply = await fetchImpl(url, { ...init, redirect: 'error' });
              if (reply.ok) return reply;
              retryAfter = reply.headers.get('Retry-After');
              // Keep the SDK's ApiError free of upstream messages and request data.
              if (reply.status === 429 && retryAfter === null) retryAfter = await retryInfoSeconds(reply.body);
              else await reply.body?.cancel().catch(() => {});
              return Response.json({ error: { code: reply.status } }, { status: reply.status });
            },
          },
        },
      });
      try {
        return JSON.parse(response.text ?? '');
      } catch {
        throw Object.assign(new Error('模型应答格式错误。'), { code: 'MODEL_OUTPUT' });
      }
    } catch (error) {
      if (error.code === 'MODEL_OUTPUT') throw error;
      const headers = new Headers();
      if (retryAfter !== null) headers.set('Retry-After', retryAfter);
      throw Object.assign(new Error('模型请求失败。'), { status: error.status, headers });
    }
  }

  async function discuss(input, signal) {
    const aliases = new Map();
    function withAlias(speech) {
      if (!aliases.has(speech.speechId)) aliases.set(speech.speechId, 'S' + (aliases.size + 1));
      return { ...speech, speechId: aliases.get(speech.speechId) };
    }
    const wire = { ...input };
    const options = questionChoices(input.topic ?? '');
    if (options.length) wire.decisionOptions = options;
    if (input.transcript) wire.transcript = input.transcript.map(withAlias);
    if (input.insights) wire.insights = input.insights.map(item => ({ ...item, citations: item.citations.map(withAlias) }));

    // Resolve only tokens issued for this request, even if an upstream response
    // bypasses the wire schema and returns a real ID belonging to another room.
    const published = new Map([...aliases].map(([speechId, alias]) => [alias, speechId]));
    function resolve(alias) {
      if (!published.has(alias)) throw Object.assign(new Error('模型引用了无效的发言编号。'), { code: 'MODEL_OUTPUT' });
      return published.get(alias);
    }
    const proposal = await request('discussion', wire, signal);
    if (Array.isArray(proposal?.candidates)) {
      const lines = choiceStatements(options);
      for (const candidate of proposal.candidates) {
        if (lines.length && candidate && Object.hasOwn(candidate, 'choiceLine')) {
          composeChoice(candidate, options, lines, input.transcript ?? []);
        }
        if (typeof candidate?.replyTo === 'string') candidate.replyTo = resolve(candidate.replyTo);
      }
    }
    if (Array.isArray(proposal?.insights)) {
      for (const item of proposal.insights) {
        if (Array.isArray(item?.sourceIds)) item.sourceIds = item.sourceIds.map(resolve);
      }
    }
    return proposal;
  }

  return {
    modelName, available: Boolean(client),
    generateRoster: (input, signal) => request('roster', input, signal),
    open: (input, signal) => request('opening', input, signal),
    discuss,
    summarize: (input, signal) => request('summary', input, signal),
  };
}
