import { proposalSchemas } from './schemas.mjs';

const methods = { roster: 'generateRoster', opening: 'open', discussion: 'discuss', summary: 'summarize' };
const messages = {
  MODEL_BUDGET: '本场模型调用额度已用完。', MODEL_INTERRUPTED: '模型调用已中断。',
  MODEL_TIMEOUT: '模型请求超时。', MODEL_RATE_LIMIT: '模型项目暂时限流。',
  MODEL_OUTPUT: '模型提案未通过校验。', MODEL_UNAVAILABLE: '尚未配置可用模型。', MODEL_REQUEST: '模型请求失败。',
};

function failure(code) {
  return Object.assign(new Error(messages[code]), { code });
}

// FIFO across rooms in the single backend process. Backoff does not occupy this slot.
let projectTail = Promise.resolve();
let lastAttemptStartedAt;
async function withProjectSlot(signal, run) {
  const previous = projectTail;
  const turn = Promise.withResolvers();
  projectTail = previous.then(() => turn.promise);
  try {
    await withAbort(previous, signal);
    return await run();
  } finally {
    turn.resolve();
  }
}

function withAbort(promise, signal) {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(failure('MODEL_INTERRUPTED'));
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
    Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

function wait(ms, signal) {
  let timer;
  const delay = new Promise(resolve => { timer = setTimeout(resolve, ms); });
  return withAbort(delay, signal).finally(() => clearTimeout(timer));
}

function retryDelay(error, retry, base, cap) {
  if (error?.status !== 429 && error?.status !== 503) return null;
  const value = error.headers?.get?.('Retry-After')?.trim();
  if (value) {
    const delay = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
    // Long provider cooldowns interrupt this job; never retry earlier than the header.
    if (Number.isFinite(delay)) return delay > 60_000 ? null : Math.max(delay, 0);
  }
  return Math.min(base * (2 ** retry), cap);
}

function reserveAttempt(db, roomId, phase, retry, limit) {
  // A six-step room has nine normal requests and three extra attempts for the whole run.
  const row = db.prepare(`INSERT INTO model_attempts(room_id, attempt_no, phase, retry, outcome)
    SELECT id, used + 1, ?, ?, 'started' FROM (
      SELECT id, step_limit, (SELECT count(*) FROM model_attempts WHERE room_id = rooms.id) AS used
      FROM rooms WHERE id = ?
    ) WHERE used < min(step_limit + 6, COALESCE(?, step_limit + 6))
    RETURNING attempt_no`).get(phase, retry, roomId, limit ?? null);
  if (!row) throw failure('MODEL_BUDGET');
  return row.attempt_no;
}

async function requestProposal(model, phase, input, timeout, signal) {
  const deadline = new AbortController();
  const combined = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
  const timer = setTimeout(() => deadline.abort(), timeout);
  try {
    const raw = await withAbort(model[methods[phase]](input, combined), combined);
    const parsed = proposalSchemas[phase].safeParse(raw);
    if (!parsed.success) throw failure('MODEL_OUTPUT');
    return parsed.data;
  } catch (error) {
    if (signal?.aborted) throw failure('MODEL_INTERRUPTED');
    if (deadline.signal.aborted) throw failure('MODEL_TIMEOUT');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function configuredInterval() {
  const value = process.env.GEMINI_MIN_INTERVAL_MS ?? '0';
  const milliseconds = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(milliseconds) || milliseconds > 120_000) {
    throw new Error('GEMINI_MIN_INTERVAL_MS 须为 0 至 120000 的整数。');
  }
  return milliseconds;
}

function configuredTimeout() {
  const milliseconds = Number(process.env.GEMINI_REQUEST_TIMEOUT_MS ?? 30_000);
  if (!Number.isInteger(milliseconds) || milliseconds < 1 || milliseconds > 120_000) {
    throw new Error('GEMINI_REQUEST_TIMEOUT_MS 须为 1 至 120000 的整数。');
  }
  return milliseconds;
}

/** @param {{db: any, model: any, maxAttempts?: number, requestTimeoutMs?: number, roomAttemptLimit?: number,
 * backoffMs?: number, maxBackoffMs?: number, signal?: AbortSignal, log?: Function}} options */
export async function callModel(options, phase, input) {
  const { db, model, signal, maxAttempts = 3, requestTimeoutMs = configuredTimeout(), backoffMs = 1000,
    maxBackoffMs = 8000, roomAttemptLimit, log = row => console.info(JSON.stringify(row)) } = options;
  const { roomId } = input;
  const minIntervalMs = configuredInterval();
  if (model.available === false) throw failure('MODEL_UNAVAILABLE');
  for (let retry = 0; retry < maxAttempts; retry++) {
    const result = await withProjectSlot(signal, async () => {
      // Hold the FIFO position while waiting for the next project dispatch. The timeout and
      // room budget start only when this slot actually sends a model request.
      if (minIntervalMs > 0 && lastAttemptStartedAt !== undefined) {
        const remaining = Math.ceil(lastAttemptStartedAt + minIntervalMs - performance.now());
        if (remaining > 0) await wait(remaining, signal);
      }
      if (signal?.aborted) throw failure('MODEL_INTERRUPTED');
      const attempt = reserveAttempt(db, roomId, phase, retry, roomAttemptLimit);
      lastAttemptStartedAt = performance.now();
      const started = Date.now();
      let outcome = 'success';
      try {
        const proposal = await requestProposal(model, phase, input, requestTimeoutMs, signal);
        return { proposal };
      } catch (error) {
        const delay = retryDelay(error, retry, backoffMs, maxBackoffMs);
        if (retry + 1 < maxAttempts && delay !== null) {
          outcome = 'waiting';
          return { delay };
        }
        outcome = error?.code === 'MODEL_INTERRUPTED' ? 'interrupted' : 'failed';
        if (Object.hasOwn(messages, error?.code)) throw failure(error.code);
        throw failure(error?.status === 429 ? 'MODEL_RATE_LIMIT' : 'MODEL_REQUEST');
      } finally {
        const latencyMs = Math.max(0, Date.now() - started);
        db.prepare('UPDATE model_attempts SET latency_ms = ?, outcome = ? WHERE room_id = ? AND attempt_no = ?')
          .run(latencyMs, outcome, roomId, attempt);
        log({ roomId, phase, attempt, retry, latencyMs, outcome });
      }
    });
    if ('proposal' in result) return result.proposal;
    await wait(result.delay, signal);
  }
  throw failure('MODEL_BUDGET');
}
