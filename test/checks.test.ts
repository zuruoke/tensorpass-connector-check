import { afterEach, describe, expect, it, vi } from 'vitest';
import { CHECKS, runChecks } from '../src/checks.ts';
import type { CheckId, CheckResult } from '../src/checks.ts';
import { simulatedFetch, simulatedSession } from '../src/simulated.ts';
import { AiConnect } from '@tensorpass/aiconnect';
import type { ChatRequest, ChatResponse, ProviderSession } from '@tensorpass/aiconnect';

const verdicts = (results: CheckResult[]): Record<string, string> =>
  Object.fromEntries(results.map((r) => [r.id, r.verdict]));
const find = (results: CheckResult[], id: CheckId): CheckResult => results.find((r) => r.id === id)!;

describe('runChecks', () => {
  it('passes a healthy account on all seven checks, in order', async () => {
    const results = await runChecks(simulatedSession('Healthy'), { fetch: simulatedFetch() });
    expect(results.map((r) => r.id)).toEqual(CHECKS.map((c) => c.id));
    expect(new Set(results.map((r) => r.verdict))).toEqual(new Set(['pass']));
    expect(results[0]!.answeredBy).toBe('Healthy · simulated-1');
  });

  it('sends exactly seven requests', async () => {
    const session = simulatedSession('Healthy');
    const chat = vi.spyOn(session, 'chat');
    const fetch = vi.fn(simulatedFetch());
    await runChecks(session, { fetch });
    expect(chat.mock.calls.length + fetch.mock.calls.length).toBe(7);
  });

  it('fails a cut-off answer that comes back as an error, and keeps checking', async () => {
    const results = await runChecks(simulatedSession('Cut', ['cutOffIsAnError']));
    expect(find(results, 'cutOff')).toMatchObject({ verdict: 'fail', code: 'answer_interrupted' });
    expect(find(results, 'stop').verdict).toBe('pass');
  });

  it('notices an account that does not stream', async () => {
    const results = await runChecks(simulatedSession('Silent', ['noStreaming']));
    expect(verdicts(results)).toMatchObject({ plain: 'pass', stream: 'fail', cutOff: 'pass', stop: 'warn' });
  });

  it('skips the tool result when the tool was never called', async () => {
    const results = await runChecks(simulatedSession('Talker', ['ignoresTools']));
    expect(verdicts(results)).toMatchObject({ toolCall: 'fail', toolResult: 'skip', cutOff: 'pass' });
  });

  it('notices an account that keeps answering after a stop', async () => {
    const results = await runChecks(simulatedSession('Stubborn', ['ignoresStop'], 200), { stopGraceMs: 20 });
    expect(find(results, 'stop').verdict).toBe('fail');
  });

  it('stops spending once the account is out of its limit', async () => {
    const session = simulatedSession('Empty', ['outOfLimit']);
    const chat = vi.spyOn(session, 'chat');
    const fetch = vi.fn(simulatedFetch(['outOfLimit']));
    const results = await runChecks(session, { fetch });
    expect(chat).toHaveBeenCalledTimes(1);
    expect(fetch).not.toHaveBeenCalled();
    expect(results[0]).toMatchObject({ verdict: 'fail', code: 'account_limit' });
    expect(results.slice(1).every((r) => r.verdict === 'skip')).toBe(true);
  });

  it('gives up on an account that never answers, even if it ignores the signal', async () => {
    const dead: ProviderSession = { providerId: 'x', model: 'x', chat: () => new Promise(() => {}) };
    const results = await runChecks(dead, { timeoutMs: 20 });
    expect(results[0]).toMatchObject({ verdict: 'fail', detail: expect.stringContaining('No answer') });
  });

  it('skips what is left when the visitor stops the run', async () => {
    const stopper = new AbortController();
    const results = await runChecks(simulatedSession('Healthy'), {
      signal: stopper.signal, onResult: (r) => { if (r.id === 'stream') stopper.abort(); },
    });
    expect(verdicts(results)).toEqual({
      plain: 'pass', stream: 'pass', toolCall: 'skip', toolResult: 'skip', cutOff: 'skip', cutOffTool: 'skip', stop: 'skip',
    });
  });

  it('ends at once when stopped during a request that never answers', async () => {
    const stopper = new AbortController();
    const dead: ProviderSession = { providerId: 'x', model: 'x', chat: () => new Promise(() => {}) };
    setTimeout(() => stopper.abort(), 10);
    const results = await runChecks(dead, { signal: stopper.signal });
    expect(results.every((r) => r.verdict === 'skip')).toBe(true);
  });
});

describe('answers that are wrong in one way', () => {
  /** A healthy account whose answers are changed on their way back. */
  const changed = (change: (answer: ChatResponse, request: ChatRequest) => ChatResponse): ProviderSession => {
    const healthy = simulatedSession('Changed');
    return { ...healthy, chat: async (request) => change(await healthy.chat(request), request) };
  };
  const saying = (answer: ChatResponse, content: string): ChatResponse => ({ ...answer, message: { ...answer.message, content } });
  const calling = (change: object): ProviderSession => changed((answer) => {
    const call = answer.message.toolCalls?.[0];
    return call ? { ...answer, message: { ...answer.message, toolCalls: [{ ...call, ...change }] } } : answer;
  });
  const afterTool = (content: string): ProviderSession =>
    changed((answer, request) => (request.messages.at(-1)?.role === 'tool' ? saying(answer, content) : answer));
  const check = async (session: ProviderSession, id: CheckId): Promise<CheckResult> => find(await runChecks(session), id);

  it('fails an empty answer', async () => {
    expect(await check(changed((a) => saying(a, ' ')), 'plain')).toMatchObject({ verdict: 'fail', detail: expect.stringContaining('empty') });
  });

  it('fails streamed text that does not match the final answer', async () => {
    const session = changed((a, request) => (request.onText ? saying(a, 'Something else') : a));
    expect(await check(session, 'stream')).toMatchObject({ verdict: 'fail', detail: expect.stringContaining('does not match') });
  });

  it('fails a call to a tool that does not exist', async () => {
    expect(await check(calling({ name: 'nope' }), 'toolCall')).toMatchObject({ verdict: 'fail', detail: expect.stringContaining('“nope”') });
  });

  it('fails a tool call with the wrong arguments', async () => {
    expect(await check(calling({ arguments: { sku: 'no' } }), 'toolCall')).toMatchObject({ verdict: 'fail', detail: expect.stringContaining('Wrong arguments') });
  });

  it('fails an answer that ignores the tool result', async () => {
    expect(await check(afterTool('I do not know.'), 'toolResult')).toMatchObject({ verdict: 'fail', detail: expect.stringContaining('I do not know.') });
  });

  it('warns when the token limit is ignored', async () => {
    const session = changed((a) => (a.finishReason === 'length' ? { ...a, finishReason: 'stop' } : a));
    expect(await check(session, 'cutOff')).toMatchObject({ verdict: 'warn', detail: expect.stringContaining('may be ignored') });
  });

  it('warns about an odd finish reason', async () => {
    const results = await runChecks(changed((a) => ({ ...a, finishReason: a.message.toolCalls ? 'stop' : 'contentFilter' })));
    expect(find(results, 'plain')).toMatchObject({ verdict: 'warn', detail: expect.stringContaining('contentFilter') });
    expect(find(results, 'toolCall')).toMatchObject({ verdict: 'warn', detail: expect.stringContaining('“stop”') });
  });

  it.each(['4217', '4,217', '4.217', '4 217', '4\u202f217', '4’217', '**4217**.', 'TP-7: 4217', 'TP-7 4,217'])('accepts the tool’s number written as %s', async (number) => {
    expect((await check(afterTool(`In stock: ${number} units`), 'toolResult')).verdict).toBe('pass');
  });

  it.each(['14217', '14,217', '42170', '4,217,000', '4 217 000', '4217.5', '1.4217'])('refuses %s, which only contains the tool’s number', async (number) => {
    expect((await check(afterTool(`In stock: ${number} units`), 'toolResult')).verdict).toBe('fail');
  });
});

describe('the cut-off tool call', () => {
  const healthy = simulatedSession('Healthy');
  const run = async (fetch: AiConnect['fetch'], options = {}): Promise<CheckResult> =>
    find(await runChecks(healthy, { fetch, ...options }), 'cutOffTool');
  const answering = (body: unknown, status = 200): AiConnect['fetch'] => async () => new Response(JSON.stringify(body), { status });
  const completion = (finish: string, args?: string): unknown => ({
    model: 'm', choices: [{ finish_reason: finish, message: {
      content: 'Saving.', ...(args === undefined ? {} : { tool_calls: [{ function: { name: 'save_note', arguments: args } }] }),
    } }],
  });

  it('passes when the answer says “length” and holds no tool call', async () => {
    expect(await run(simulatedFetch())).toMatchObject({ verdict: 'pass', answeredBy: 'simulated-1' });
  });

  it('fails when the cut comes back as an error, says to run it again, and keeps checking', async () => {
    const results = await runChecks(healthy, { fetch: simulatedFetch(['cutToolCallIsAnError']) });
    expect(find(results, 'cutOffTool')).toMatchObject({
      verdict: 'fail', code: 'answer_interrupted',
      detail: 'The cut came back as an error, so apps may ask again and use more of your allowance. '
        + 'Run it again to rule out a dropped connection. (HTTP 502: The answer was interrupted.)',
    });
    expect(find(results, 'stop').verdict).toBe('pass');
  });

  it('fails when the half-written tool call is handed to the app', async () => {
    expect(await run(simulatedFetch(['cutToolCallIsHalfWritten']))).toMatchObject({ verdict: 'fail', detail: expect.stringContaining('broken action') });
  });

  it('fails when a half-written call is passed off as a finished one', async () => {
    for (const args of ['{"text":"Tea was fir', '{}', '{"text":""}', 'null']) {
      expect((await run(answering(completion('tool_calls', args)))).verdict).toBe('fail');
    }
  });

  it('warns when the whole tool call arrives, since the limit may be ignored', async () => {
    expect(await run(simulatedFetch(['ignoresTokenLimit']))).toMatchObject({ verdict: 'warn', detail: expect.stringContaining('limit') });
  });

  it('warns when the model finishes without calling the tool, which tests nothing', async () => {
    expect((await run(answering(completion('stop')))).verdict).toBe('warn');
  });

  it('fails on any other error and shows its code', async () => {
    const refused = answering({ error: { message: 'No tools here.', code: 'provider_refused' } }, 400);
    expect(await run(refused)).toMatchObject({ verdict: 'fail', code: 'provider_refused', detail: expect.stringContaining('No tools here.') });
    expect(await run(answering({ error: { message: 'Odd.', code: null } }, 418))).toMatchObject({ verdict: 'fail', detail: 'HTTP 418: Odd.' });
  });

  it('fails on an answer it cannot read', async () => {
    expect((await run(async () => new Response('<html>'))).verdict).toBe('fail');
    expect((await run(answering({})) ).verdict).toBe('fail');
    expect((await run(answering(null))).verdict).toBe('fail');
  });

  it('stops spending when the account runs out here', async () => {
    const results = await runChecks(healthy, { fetch: simulatedFetch(['outOfLimit']) });
    expect(verdicts(results)).toMatchObject({ cutOffTool: 'fail', stop: 'skip' });
  });

  it('gives up on time', async () => {
    expect(await run(() => new Promise(() => {}), { timeoutMs: 100 })).toMatchObject({ verdict: 'fail', detail: expect.stringContaining('No answer') });
  });

  it('is skipped when no fetch is given', async () => {
    expect(find(await runChecks(healthy), 'cutOffTool').verdict).toBe('skip');
  });

  describe('through the real SDK', () => {
    afterEach(() => { vi.unstubAllGlobals(); });

    it('sends a request that AiConnect.fetch accepts, and reads its answer', async () => {
      const request = vi.fn(async (method: string, _params?: unknown, listen?: (event: unknown) => void) => {
        if (method === 'status') return { connected: true, providerName: 'Stand-in', model: 'stand-in-1' };
        listen?.({ kind: 'start', providerName: 'Stand-in', model: 'stand-in-1' });
        return { message: { role: 'assistant', content: 'Saving a note.' }, finishReason: 'length', model: 'stand-in-1' };
      });
      vi.stubGlobal('window', new EventTarget());
      vi.stubGlobal('location', new URL('http://localhost/'));
      vi.stubGlobal('aiwallet', { isAIWallet: true, request, onLink: () => {} });
      const client = new AiConnect({ freeAnswers: false });
      expect(await run(client.fetch)).toMatchObject({ verdict: 'pass', answeredBy: 'stand-in-1' });
      expect(request).toHaveBeenCalledWith('chat', expect.objectContaining({
        tools: [expect.objectContaining({ name: 'save_note' })], options: expect.objectContaining({ maxTokens: 64 }),
      }), expect.anything(), expect.anything());
    });
  });
});
