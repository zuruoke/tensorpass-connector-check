import { CHECKS, endsTheRun } from './checks.ts';
import type { CheckId, CheckResult, Verdict } from './checks.ts';

export interface Run {
  account: string;
  at: string;
  simulated?: boolean;
  results: CheckResult[];
}

export interface Change { id: CheckId; from: Verdict; to: Verdict }

export const titleOf = (id: CheckId): string => CHECKS.find((c) => c.id === id)?.title ?? id;

/** What changed since the last run of the same account. Skipped checks say nothing, so they never count. */
export function changesSince(previous: Run | null, current: Run): Change[] {
  if (!previous || previous.account !== current.account) return [];
  return current.results.flatMap((now) => {
    const before = previous.results.find((r) => r.id === now.id);
    return before && before.verdict !== 'skip' && now.verdict !== 'skip' && before.verdict !== now.verdict
      ? [{ id: now.id, from: before.verdict, to: now.verdict }] : [];
  });
}

export function summary(results: readonly CheckResult[]): string {
  const count = (v: Verdict): number => results.filter((r) => r.verdict === v).length;
  const parts = [`${count('pass')} of ${results.length} passed`];
  if (count('fail')) parts.push(`${count('fail')} failed`);
  if (count('warn')) parts.push(`${count('warn')} to look at`);
  if (count('skip')) parts.push(`${count('skip')} skipped`);
  return parts.join(', ');
}

const cell = (text: string): string => text.replace(/\|/g, '\\|').replace(/\s+/g, ' ');

/** The run as Markdown, ready to paste into an issue. */
export function toMarkdown(run: Run, sdkVersion: string): string {
  const rows = run.results.map((r) =>
    `| ${titleOf(r.id)} | ${r.verdict} | ${cell(r.detail)}${r.code ? ` (\`${r.code}\`)` : ''} | ${cell(r.answeredBy ?? '')} | ${r.ms} ms |`);
  return [
    `### Connector check: ${run.account}${run.simulated ? ' (simulated)' : ''}`, '',
    `${summary(run.results)}. ${run.at}, @tensorpass/aiconnect ${sdkVersion}.`, '',
    '| Check | Result | Detail | Answered by | Time |', '|---|---|---|---|---|', ...rows, '',
  ].join('\n');
}

/**
 * Whether a run may replace the last saved one. A run the visitor stopped, or the account itself ended, says too little.
 * A tool result skipped because the tool call failed is fine: the failed tool call is the finding.
 */
export function worthSaving(results: readonly CheckResult[]): boolean {
  if (results.some((r) => r.verdict === 'fail' && endsTheRun(r.code))) return false;
  const toolCallFailed = results.some((r) => r.id === 'toolCall' && r.verdict === 'fail');
  return results.every((r) => r.verdict !== 'skip' || (r.id === 'toolResult' && toolCallFailed));
}

type Store = Pick<Storage, 'getItem' | 'setItem'>;
const keyOf = (account: string): string => `connector-check:${account}`;

export function lastRun(store: Store, account: string): Run | null {
  try {
    const saved: unknown = JSON.parse(store.getItem(keyOf(account)) ?? 'null');
    return saved && Array.isArray((saved as Run).results) ? (saved as Run) : null;
  } catch {
    return null;
  }
}

export function saveRun(store: Store, run: Run): void {
  try {
    store.setItem(keyOf(run.account), JSON.stringify(run));
  } catch {
    // Storage can be full or blocked. The run still shows; only the comparison is lost.
  }
}
