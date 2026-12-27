import { describe, expect, it } from 'vitest';
import { runChecks } from '../src/checks.ts';
import type { CheckResult, Verdict } from '../src/checks.ts';
import { changesSince, lastRun, saveRun, worthSaving, summary, toMarkdown } from '../src/report.ts';
import type { Run } from '../src/report.ts';
import { simulatedFetch, simulatedSession } from '../src/simulated.ts';

const result = (id: CheckResult['id'], verdict: Verdict, detail = ''): CheckResult => ({ id, verdict, detail, ms: 5 });
const run = (account: string, ...results: CheckResult[]): Run => ({ account, at: '2026-12-27 10:00 UTC', results });
const memory = () => {
  const items = new Map<string, string>();
  return { getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => { items.set(k, v); } };
};

describe('changesSince', () => {
  it('reports only the checks whose result changed', () => {
    const before = run('A', result('plain', 'pass'), result('cutOff', 'pass'));
    const now = run('A', result('plain', 'pass'), result('cutOff', 'fail'));
    expect(changesSince(before, now)).toEqual([{ id: 'cutOff', from: 'pass', to: 'fail' }]);
  });
  it('ignores skipped checks and other accounts', () => {
    expect(changesSince(run('A', result('stop', 'skip')), run('A', result('stop', 'pass')))).toEqual([]);
    expect(changesSince(run('B', result('stop', 'fail')), run('A', result('stop', 'pass')))).toEqual([]);
    expect(changesSince(null, run('A'))).toEqual([]);
  });
});

describe('saved runs', () => {
  it('come back for the same account', () => {
    const store = memory();
    saveRun(store, run('A', result('plain', 'pass')));
    expect(lastRun(store, 'A')?.results).toHaveLength(1);
    expect(lastRun(store, 'B')).toBeNull();
  });
  it('survive broken or blocked storage', () => {
    expect(lastRun({ getItem: () => '{broken', setItem: () => {} }, 'A')).toBeNull();
    expect(() => saveRun({ getItem: () => null, setItem: () => { throw new Error('full'); } }, run('A'))).not.toThrow();
  });
});

describe('worthSaving', () => {
  const fetch = simulatedFetch();

  it('keeps a full run, and one where only the tool result was skipped because the tool call failed', async () => {
    expect(worthSaving(await runChecks(simulatedSession('A'), { fetch }))).toBe(true);
    const results = await runChecks(simulatedSession('A', ['ignoresTools']), { fetch });
    expect(results.filter((r) => r.verdict === 'skip').map((r) => r.id)).toEqual(['toolResult']);
    expect(worthSaving(results)).toBe(true);
  });

  it('drops a run the visitor stopped, even one whose tool call had failed', async () => {
    for (const last of ['stream', 'toolCall', 'cutOffTool']) {
      const stopper = new AbortController();
      const results = await runChecks(simulatedSession('A', ['ignoresTools']), {
        fetch, signal: stopper.signal, onResult: (r) => { if (r.id === last) stopper.abort(); },
      });
      expect(worthSaving(results)).toBe(false);
    }
  });

  it('drops a run the account itself ended, even on the last check, where nothing is left to skip', async () => {
    expect(worthSaving(await runChecks(simulatedSession('A', ['outOfLimit']), { fetch }))).toBe(false);
    for (const code of ['account_limit', 'account_signed_out', 'account_no_credit'] as const) {
      expect(worthSaving([result('plain', 'pass'), { ...result('stop', 'fail'), code }])).toBe(false);
    }
  });

  it('keeps a run whose failure is the finding, not the account', () => {
    expect(worthSaving([result('plain', 'pass'), { ...result('cutOffTool', 'fail'), code: 'answer_interrupted' }])).toBe(true);
  });
});

describe('toMarkdown', () => {
  it('keeps the table whole when a detail holds a pipe or a new line', () => {
    const text = toMarkdown(run('A', result('plain', 'fail', 'a | b\nc')), '0.1.27');
    expect(text).toContain('| Plain answer | fail | a \\| b c |');
  });
  it('says when a run was simulated', () => {
    expect(toMarkdown({ ...run('A'), simulated: true }, '0.1.27')).toContain('(simulated)');
  });
});

it('summary counts each result', () => {
  expect(summary([result('plain', 'pass'), result('stream', 'fail'), result('stop', 'skip')]))
    .toBe('1 of 3 passed, 1 failed, 1 skipped');
});
