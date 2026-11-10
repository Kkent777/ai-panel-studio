import { GoogleGenAI } from '@google/genai';
import { geminiSchema } from './schemas.mjs';
import { phasePrompts } from './prompts.mjs';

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
              // The SDK otherwise reads the entire remote error body into an ApiError.
              // Preserve HTTP status and cooldown even if that body contains malformed JSON.
              await reply.body?.cancel();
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
  return {
    modelName, available: Boolean(client),
    generateRoster: (input, signal) => request('roster', input, signal),
    open: (input, signal) => request('opening', input, signal),
    discuss: (input, signal) => request('discussion', input, signal),
    summarize: (input, signal) => request('summary', input, signal),
  };
}
