import { WalletRequestError, failureCodeOf, isFailureCode } from '@tensorpass/aiconnect';
import type {
  ChatMessage, ChatRequest, ChatResponse, ProviderSession, ToolCall, ToolDefinition, WalletFailureCode, WalletFetch,
} from '@tensorpass/aiconnect';

export type Verdict = 'pass' | 'warn' | 'fail' | 'skip';
export type CheckId = 'plain' | 'stream' | 'toolCall' | 'toolResult' | 'cutOff' | 'cutOffTool' | 'stop';

export interface CheckResult {
  id: CheckId;
  verdict: Verdict;
  detail: string;
  ms: number;
  code?: WalletFailureCode;
  /** The account and model that answered. With Auto, this can change from one check to the next. */
  answeredBy?: string;
}

export interface CheckInfo {
  id: CheckId;
  title: string;
  /** What a visitor would notice if this broke. */
  matters: string;
}

export const CHECKS: readonly CheckInfo[] = [
  { id: 'plain', title: 'Plain answer', matters: 'Without it, nothing on the site works.' },
  { id: 'stream', title: 'Streamed answer', matters: 'Without it, the visitor stares at an empty box.' },
  { id: 'toolCall', title: 'Tool call', matters: 'Without it, the assistant can talk but not act.' },
  { id: 'toolResult', title: 'Tool result', matters: 'Without it, the assistant ignores what your site told it.' },
  { id: 'cutOff', title: 'Cut-off answer', matters: 'Reported as an error, apps retry it and spend the visitor’s allowance again.' },
  { id: 'cutOffTool', title: 'Cut-off tool call', matters: 'Apps retry it as an error, or run an action the model never finished writing.' },
  { id: 'stop', title: 'Stopped answer', matters: 'If it keeps going, the visitor pays for text they never see.' },
];

export interface RunOptions {
  signal?: AbortSignal;
  /** The client's `fetch`, which answers the OpenAI SDK's requests. The cut-off tool call is skipped without it. */
  fetch?: WalletFetch;
  onStart?: (id: CheckId) => void;
  onResult?: (result: CheckResult) => void;
  /** How long one request may take. */
  timeoutMs?: number;
  /** How long an account may take to stop once asked. */
  stopGraceMs?: number;
}

type Finding = Pick<CheckResult, 'verdict' | 'detail' | 'code'>;

// Failures of the account, the wallet or the site's allowance. Every later request would fail the same way.
const ENDS_THE_RUN: ReadonlySet<WalletFailureCode> = new Set<WalletFailureCode>([
  'plan_inactive', 'plan_budget_spent', 'account_signed_out', 'account_key_invalid', 'account_no_credit',
  'account_limit', 'provider_down', 'provider_unreachable', 'model_unavailable', 'site_busy', 'site_daily_limit',
  'wallet_locked', 'no_account', 'account_removed', 'site_not_connected', 'approval_needed', 'wallet_updated',
]);

/** Whether a failure comes from the account, the wallet or the site's allowance, not from what was checked. */
export const endsTheRun = (code: WalletFailureCode | undefined): boolean => code !== undefined && ENDS_THE_RUN.has(code);

const STOCK = '4217';
// The number on its own, with or without a thousands separator: 4,217 counts, but 14,217 and 4,217,000 do not.
const STOCK_SAID = /(?<!\d)(?<!\d[.,])4[\s.,’']?217(?!\d|[.,]\d|[\s’']\d{3}(?!\d))/;
const SKU = 'TP-7';

const stockTool: ToolDefinition = {
  name: 'get_stock',
  description: 'Returns how many units of a product are in stock.',
  annotations: { readOnlyHint: true },
  inputSchema: {
    type: 'object',
    properties: { sku: { type: 'string', description: 'The product code' } },
    required: ['sku'],
    additionalProperties: false,
  },
};

const ask = (content: string): ChatMessage[] => [{ role: 'user', content }];
const stockQuestion = ask(`How many units of product ${SKU} are in stock? Use the get_stock tool.`);

// `fetch` never reaches the network. It reads the protocol from the path, so the host can be one that cannot exist.
const CHAT_URL = 'https://example.invalid/v1/chat/completions';

// The model has to be in the middle of the tool call when it runs out of tokens. A sentence first, then a long note.
const cutToolRequest = {
  model: 'any',
  max_tokens: 64,
  messages: [{
    role: 'user',
    content: 'First write one short sentence saying you will save a note. Then call save_note with a 300-word note about tea.',
  }],
  tools: [{
    type: 'function',
    function: {
      name: 'save_note',
      description: 'Saves a note.',
      parameters: {
        type: 'object', properties: { text: { type: 'string', description: 'The full note' } }, required: ['text'],
      },
    },
  }],
};

/** The parts of a chat completion this check reads. */
interface Completion {
  model?: string;
  choices?: { finish_reason?: string; message?: { tool_calls?: { function?: { arguments?: string } }[] } }[];
  error?: { message?: string; code?: unknown };
}

/** The note a tool call carries, or null when its arguments are broken or hold none. */
function noteOf(args: string | undefined): string | null {
  try {
    const text = (JSON.parse(args ?? '') as { text?: unknown } | null)?.text;
    return typeof text === 'string' && text.trim() ? text : null;
  } catch {
    return null;
  }
}

class TimedOut extends Error {}

/** Makes one request and gives up on time, even if it ignores its signal. */
async function inTime<T>(
  request: (signal: AbortSignal) => Promise<T>, timeoutMs: number, outer?: AbortSignal,
): Promise<T> {
  const own = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onStop: (() => void) | undefined;
  const givenUp = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new TimedOut(`No answer after ${Math.round(timeoutMs / 1000)} seconds.`));
      own.abort();
    }, timeoutMs);
    onStop = () => reject(outer?.reason);
    outer?.addEventListener('abort', onStop, { once: true });
  });
  try {
    return await Promise.race([request(outer ? AbortSignal.any([own.signal, outer]) : own.signal), givenUp]);
  } finally {
    clearTimeout(timer);
    if (onStop) outer?.removeEventListener('abort', onStop);
  }
}

const send = (
  session: ProviderSession, request: ChatRequest, timeoutMs: number, outer?: AbortSignal,
): Promise<ChatResponse> => inTime((signal) => session.chat({
  ...request, signal: request.signal ? AbortSignal.any([signal, request.signal]) : signal,
}), timeoutMs, outer);

export function failure(error: unknown): Finding {
  const code = failureCodeOf(error) ?? undefined;
  const message = error instanceof Error ? error.message : String(error);
  return { verdict: 'fail', detail: message || 'The request failed without a message.', ...(code ? { code } : {}) };
}

/** Runs the seven checks in order against one connected account. */
export async function runChecks(session: ProviderSession, options: RunOptions = {}): Promise<CheckResult[]> {
  const { signal, fetch, onStart, onResult, timeoutMs = 60_000, stopGraceMs = 5_000 } = options;
  const results: CheckResult[] = [];
  let skipRest: string | null = null;
  let toolCall: ToolCall | null = null;

  async function check(id: CheckId, run: (hooks: Pick<ChatRequest, 'onStart'>) => Promise<Finding>): Promise<void> {
    if (!skipRest && signal?.aborted) skipRest = 'You stopped the run.';
    let answeredBy: string | undefined;
    const began = performance.now();
    let finding: Finding;
    if (skipRest) {
      finding = { verdict: 'skip', detail: skipRest };
    } else {
      onStart?.(id);
      try {
        finding = await run({ onStart: (s) => { answeredBy = [s.providerName, s.model].filter(Boolean).join(' · '); } });
      } catch (error) {
        finding = signal?.aborted ? { verdict: 'skip', detail: 'You stopped the run.' } : failure(error);
      }
      if (finding.verdict === 'fail' && (id === 'plain' || endsTheRun(finding.code))) {
        skipRest = 'Skipped, so no more of your allowance is used.';
      }
    }
    const result: CheckResult = {
      id, ...finding, ms: Math.round(performance.now() - began), ...(answeredBy ? { answeredBy } : {}),
    };
    results.push(result);
    onResult?.(result);
  }

  await check('plain', async (hooks) => {
    const { message, finishReason } = await send(
      session, { ...hooks, messages: ask('Reply with one word: ready') }, timeoutMs, signal);
    if (!message.content.trim()) return { verdict: 'fail', detail: 'The answer came back empty.' };
    if (finishReason !== 'stop') {
      return { verdict: 'warn', detail: `Answered, but the finish reason was “${finishReason}” instead of “stop”.` };
    }
    return { verdict: 'pass', detail: 'Answered and finished normally.' };
  });

  await check('stream', async (hooks) => {
    const pieces: string[] = [];
    const { message } = await send(session, {
      ...hooks, messages: ask('Count from 1 to 40, separated by commas. Nothing else.'),
      onText: (delta) => { pieces.push(delta); },
    }, timeoutMs, signal);
    if (pieces.length === 0) return { verdict: 'fail', detail: 'No text was streamed. The answer arrived all at once.' };
    if (pieces.join('').trim() !== message.content.trim()) {
      return { verdict: 'fail', detail: 'The streamed text does not match the final answer.' };
    }
    if (pieces.length === 1) return { verdict: 'warn', detail: 'The whole answer came in one piece.' };
    return { verdict: 'pass', detail: `${pieces.length} pieces, matching the final answer.` };
  });

  await check('toolCall', async (hooks) => {
    const { message, finishReason } = await send(session, {
      ...hooks, messages: stockQuestion, tools: [stockTool], options: { toolChoice: 'required' },
    }, timeoutMs, signal);
    const call = message.toolCalls?.[0];
    if (!call) return { verdict: 'fail', detail: 'The model answered without calling the tool.' };
    if (call.name !== stockTool.name) return { verdict: 'fail', detail: `It called “${call.name}”, which does not exist.` };
    if (call.arguments['sku'] !== SKU) {
      return { verdict: 'fail', detail: `Wrong arguments: ${JSON.stringify(call.arguments)}.` };
    }
    toolCall = call;
    if (finishReason !== 'toolCalls') {
      return { verdict: 'warn', detail: `Right call, but the finish reason was “${finishReason}” instead of “toolCalls”.` };
    }
    return { verdict: 'pass', detail: 'Called the right tool with the right arguments.' };
  });

  await check('toolResult', async (hooks) => {
    if (!toolCall) return { verdict: 'skip', detail: 'Needs a working tool call first.' };
    const { message } = await send(session, {
      ...hooks,
      messages: [
        ...stockQuestion,
        { role: 'assistant', content: '', toolCalls: [toolCall] },
        { role: 'tool', toolCallId: toolCall.id, name: toolCall.name, content: JSON.stringify({ sku: SKU, units: Number(STOCK) }) },
      ],
      tools: [stockTool],
    }, timeoutMs, signal);
    return STOCK_SAID.test(message.content)
      ? { verdict: 'pass', detail: 'Used the number the tool returned.' }
      : { verdict: 'fail', detail: `The answer left out the tool’s number: “${message.content.slice(0, 80)}”` };
  });

  await check('cutOff', async (hooks) => {
    const { finishReason } = await send(session, {
      ...hooks, messages: ask('Count from 1 to 400, separated by commas. Nothing else.'), options: { maxTokens: 64 },
    }, timeoutMs, signal);
    return finishReason === 'length'
      ? { verdict: 'pass', detail: 'Reported as “length”, so the site knows the answer is unfinished.' }
      : { verdict: 'warn', detail: `Asked for 64 tokens at most and got “${finishReason}”. The limit may be ignored.` };
  });

  // The other checks use the session. This one goes through `fetch`, as a site's AI SDK does.
  await check('cutOffTool', async (hooks) => {
    if (!fetch) return { verdict: 'skip', detail: 'Needs the fetch of AI Connect, which this run was not given.' };
    const { status, body } = await inTime(async (inner) => {
      const response = await fetch(CHAT_URL, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(cutToolRequest), signal: inner,
      });
      return { status: response.status, body: await response.json().catch(() => null) as Completion | null };
    }, timeoutMs, signal);

    if (status !== 200) {
      const code = isFailureCode(body?.error?.code) ? body.error.code : undefined;
      const message = `HTTP ${status}: ${body?.error?.message ?? 'no message'}`;
      if (code !== 'answer_interrupted') throw new WalletRequestError(message, status, undefined, code);
      return {
        verdict: 'fail', code,
        detail: 'The cut came back as an error, so apps may ask again and use more of your allowance. '
          + `Run it again to rule out a dropped connection. (${message})`,
      };
    }
    const choice = body?.choices?.[0];
    if (!choice?.finish_reason) return { verdict: 'fail', detail: 'The answer was not a readable chat completion.' };
    hooks.onStart?.({ providerName: '', model: body?.model ?? '' });

    const calls = choice.message?.tool_calls ?? [];
    const cut = choice.finish_reason === 'length';
    if (calls.length === 0) {
      return cut
        ? { verdict: 'pass', detail: 'Reported as “length” with no tool call, so the app knows the answer is unfinished.' }
        : { verdict: 'warn', detail: `The model never called the tool (“${choice.finish_reason}”), so nothing was cut off. Run it again.` };
    }
    const notes = calls.map((call) => noteOf(call.function?.arguments));
    if (cut || notes.includes(null)) {
      return { verdict: 'fail', detail: 'A half-written tool call was handed over. An app could run a broken action.' };
    }
    const words = notes.join(' ').trim().split(/\s+/).length;
    return { verdict: 'warn', detail: `Asked for 64 tokens at most and got a whole tool call with a ${words}-word note. The limit may be ignored.` };
  });

  await check('stop', async (hooks) => {
    const stopper = new AbortController();
    let stoppedAt: number | null = null;
    let grace: ReturnType<typeof setTimeout> | undefined;
    let tooSlow = (): void => {};
    const overdue = new Promise<'overdue'>((resolve) => { tooSlow = () => resolve('overdue'); });
    const answer = send(session, {
      ...hooks, messages: ask('Count from 1 to 400, separated by commas. Nothing else.'), signal: stopper.signal,
      onText: () => {
        if (stoppedAt !== null) return;
        stoppedAt = performance.now();
        stopper.abort();
        grace = setTimeout(tooSlow, stopGraceMs);
      },
    }, timeoutMs, signal).then(() => 'finished' as const, (error: unknown) => {
      if (stoppedAt === null || signal?.aborted) throw error;
      return 'stopped' as const;
    });
    try {
      const outcome = await Promise.race([answer, overdue]);
      if (stoppedAt === null) return { verdict: 'warn', detail: 'No text was streamed, so there was nothing to stop.' };
      if (outcome === 'stopped') {
        return { verdict: 'pass', detail: `Stopped ${Math.round(performance.now() - stoppedAt)} ms after being asked.` };
      }
      return outcome === 'overdue'
        ? { verdict: 'fail', detail: `Still answering ${stopGraceMs / 1000} seconds after being asked to stop.` }
        : { verdict: 'warn', detail: 'It finished the answer instead of stopping.' };
    } finally {
      clearTimeout(grace);
    }
  });

  return results;
}
