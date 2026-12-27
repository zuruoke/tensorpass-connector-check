import { WalletRequestError } from '@tensorpass/aiconnect';
import type { ChatRequest, ChatResponse, FinishReason, ProviderSession, ToolCall, WalletFetch } from '@tensorpass/aiconnect';

export type Fault =
  | 'cutOffIsAnError' | 'cutToolCallIsAnError' | 'cutToolCallIsHalfWritten' | 'ignoresTokenLimit'
  | 'noStreaming' | 'ignoresTools' | 'ignoresStop' | 'outOfLimit';

const wait = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

/** A made-up account that follows the SDK's session contract. Used by the tests and by the page's simulated runs. */
export function simulatedSession(name: string, faults: Fault[] = [], delayMs = 0): ProviderSession {
  const has = (fault: Fault): boolean => faults.includes(fault);
  return {
    providerId: 'simulated',
    model: 'simulated-1',
    async chat(request: ChatRequest): Promise<ChatResponse> {
      await wait(delayMs);
      if (has('outOfLimit')) throw new WalletRequestError('This account reached its limit for now.', 429, undefined, 'account_limit');
      request.onStart?.({ providerName: name, model: 'simulated-1' });
      const last = request.messages.at(-1);
      const reply = (content: string, finishReason: FinishReason, toolCalls?: ToolCall[]): ChatResponse => ({
        message: { role: 'assistant', content, ...(toolCalls ? { toolCalls } : {}) }, finishReason, model: 'simulated-1',
      });

      if (last?.role === 'tool') {
        const text = 'There are 4,217 units in stock.';
        request.onText?.(text);
        return reply(text, 'stop');
      }
      const question = typeof last?.content === 'string' ? last.content : '';
      if (request.tools?.length && !has('ignoresTools')) {
        return reply('', 'toolCalls', [{ id: 'call_1', name: 'get_stock', arguments: { sku: 'TP-7' } }]);
      }
      const upTo = Number(/Count from 1 to (\d+)/.exec(question)?.[1] ?? 0);
      if (!upTo) {
        request.onText?.('ready');
        return reply('ready', 'stop');
      }
      const limit = request.options?.maxTokens ? 20 : upTo;
      let text = '';
      for (let n = 1; n <= limit; n += 1) {
        if (request.signal?.aborted && !has('ignoresStop')) {
          throw new WalletRequestError('The answer was stopped.', 499, undefined, 'answer_stopped');
        }
        const piece = n === 1 ? '1' : `, ${n}`;
        text += piece;
        if (!has('noStreaming')) request.onText?.(piece);
        if (n % 5 === 0) await wait(delayMs / 20);
      }
      if (limit < upTo && has('cutOffIsAnError')) {
        throw new WalletRequestError('The answer was interrupted.', 502, undefined, 'answer_interrupted');
      }
      return reply(text, limit < upTo ? 'length' : 'stop');
    },
  };
}

/** The `fetch` of a made-up account, asked for a tool call too long for its token limit. */
export function simulatedFetch(faults: Fault[] = [], delayMs = 0): WalletFetch {
  const has = (fault: Fault): boolean => faults.includes(fault);
  const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status });
  const refusal = (status: number, code: string, message: string): Response => json(status, { error: { message, code } });
  const completion = (finishReason: string, args?: string): Response => json(200, {
    model: 'simulated-1',
    choices: [{
      index: 0, finish_reason: finishReason,
      message: {
        role: 'assistant', content: 'I will save a note.',
        ...(args ? { tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'save_note', arguments: args } }] } : {}),
      },
    }],
  });
  return async () => {
    await wait(delayMs);
    if (has('outOfLimit')) return refusal(429, 'account_limit', 'This account reached its limit for now.');
    if (has('cutToolCallIsAnError')) return refusal(502, 'answer_interrupted', 'The answer was interrupted.');
    if (has('cutToolCallIsHalfWritten')) return completion('length', '{"text":"Tea was fir');
    if (has('ignoresTokenLimit')) return completion('tool_calls', JSON.stringify({ text: 'Tea is an old drink. '.repeat(60).trim() }));
    return completion('length');
  };
}
