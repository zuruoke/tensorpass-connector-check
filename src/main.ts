import { AiConnect, WEB_ACCOUNT_NAMES } from '@tensorpass/aiconnect';
import type { ConnectionState, ProviderSession, WalletFetch } from '@tensorpass/aiconnect';
import { CHECKS, runChecks } from './checks.ts';
import type { CheckId, CheckResult } from './checks.ts';
import { changesSince, lastRun, saveRun, summary, titleOf, toMarkdown, worthSaving } from './report.ts';
import type { Run } from './report.ts';
import { simulatedFetch, simulatedSession } from './simulated.ts';
import type { Fault } from './simulated.ts';

const siteKey = import.meta.env['VITE_TENSORPASS_SITE_KEY'] as string | undefined;
// Optional: the model an OpenRouter sign-in uses, such as a free one. Without it, OpenRouter picks.
const openRouterModel = import.meta.env['VITE_OPENROUTER_MODEL'] as string | undefined;
// Free answers stay off: a check has to run on the visitor's own account or it proves nothing about it.
const client = new AiConnect({ ...(siteKey ? { siteKey } : {}), ...(openRouterModel ? { openRouterModel } : {}), freeAnswers: false });

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const statusLine = $('status');
const actions = $('actions');
const list = $('checks');
const changesBox = $('changes');

const WORDS = { pass: 'Pass', warn: 'Look at this', fail: 'Fail', skip: 'Skipped' } as const;
let running: AbortController | null = null;
let shown: Run | null = null;

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

function button(text: string, onClick: () => void, className = ''): HTMLButtonElement {
  const node = element('button', className, text);
  node.type = 'button';
  node.addEventListener('click', onClick);
  return node;
}

function drawCheck(id: CheckId, state: string, result?: CheckResult): void {
  const info = CHECKS.find((c) => c.id === id)!;
  const item = list.querySelector<HTMLLIElement>(`[data-id=${id}]`) ?? list.appendChild(document.createElement('li'));
  item.dataset['id'] = id;
  item.dataset['state'] = state;
  const title = element('div', 'title', '');
  title.append(element('span', '', info.title),
    element('span', 'verdict', result ? WORDS[result.verdict] : state === 'running' ? 'Checking…' : ''));
  const parts: HTMLElement[] = [title, element('p', result ? 'detail' : 'matters', result?.detail ?? info.matters)];
  if (result && result.verdict === 'fail') parts.push(element('p', 'matters', info.matters));
  if (result && result.verdict !== 'skip') {
    parts.push(element('p', 'meta', [`${result.ms} ms`, result.answeredBy, result.code].filter(Boolean).join('  ·  ')));
  }
  item.replaceChildren(...parts);
}

async function start(account: string, session: ProviderSession, fetch: WalletFetch, simulated = false): Promise<void> {
  if (running) return;
  running = new AbortController();
  $('after').hidden = true;
  $('copied').textContent = '';
  changesBox.hidden = true;
  $('summary').textContent = `Checking ${account}…`;
  for (const { id } of CHECKS) drawCheck(id, 'waiting');
  drawActions();

  const results = await runChecks(session, {
    signal: running.signal,
    fetch,
    onStart: (id) => { drawCheck(id, 'running'); },
    onResult: (result) => { drawCheck(result.id, result.verdict, result); },
  });

  running = null;
  shown = { account, at: `${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC`, results, simulated };
  $('summary').textContent = `${account}: ${summary(results)}`;
  $('after').hidden = false;
  if (!simulated) {
    const changes = changesSince(lastRun(localStorage, account), shown);
    if (changes.length > 0) {
      changesBox.hidden = false;
      changesBox.textContent = `Changed since your last run: ${changes
        .map((c) => `${titleOf(c.id)} went from ${WORDS[c.from].toLowerCase()} to ${WORDS[c.to].toLowerCase()}`).join('; ')}.`;
    }
    // A stopped or cut-short run would hide the last good one.
    if (worthSaving(results)) saveRun(localStorage, shown);
  }
  drawActions();
}

function describe(state: ConnectionState): string {
  switch (state.status) {
    case 'checking': return 'Looking for AI Wallet…';
    case 'noWallet': return state.signInFailure?.message ?? 'AI Wallet is not installed in this browser. Install it, or sign in here.';
    case 'disconnected': return 'AI Wallet is installed. Connect it to choose the account to check.';
    case 'connecting': return 'Approve this page in AI Wallet.';
    case 'signingIn': return `Finish signing in to ${WEB_ACCOUNT_NAMES[state.account]}.`;
    case 'connected': return `Connected to ${accountOf(state)}. A run sends seven short requests, paid from this account.`;
    case 'error': return state.message;
  }
}

const accountOf = (state: Extract<ConnectionState, { status: 'connected' }>): string =>
  [state.providerName, state.model].filter(Boolean).join(' · ');

function drawActions(): void {
  const state = client.state;
  statusLine.textContent = describe(state);
  document.querySelectorAll<HTMLButtonElement>('[data-sim]').forEach((b) => { b.disabled = running !== null; });
  if (running) {
    const stopper = running;
    actions.replaceChildren(button('Stop', () => { stopper.abort(); }));
    return;
  }
  const buttons: HTMLElement[] = [];
  if (state.status === 'connected') {
    buttons.push(button('Run the seven checks', () => { void start(accountOf(state), state.session, client.fetch); }, 'main'));
    buttons.push(state.account
      ? button('Sign out', () => { void client.signOut(); })
      : button('Disconnect', () => { void client.disconnect(); }));
  } else if (state.status === 'disconnected' || state.status === 'error') {
    buttons.push(button('Connect AI Wallet', () => { void client.connect(); }, 'main'));
  } else if (state.status === 'signingIn') {
    buttons.push(button('Cancel', () => { client.cancelSignIn(); }));
  } else if (state.status === 'noWallet') {
    const install = element('a', 'button main', 'Get AI Wallet');
    install.href = client.installUrl;
    install.target = '_blank';
    install.rel = 'noopener';
    buttons.push(install, ...client.webAccounts.map((account) =>
      button(`Sign in with ${WEB_ACCOUNT_NAMES[account]}`, () => { void client.signIn(account); })));
  }
  actions.replaceChildren(...buttons);
}

const SIMULATED: Record<string, [string, Fault[]]> = {
  healthy: ['Simulated healthy account', []],
  broken: ['Simulated account, broken cut-off', ['cutOffIsAnError', 'cutToolCallIsAnError']],
  limit: ['Simulated account, out of limit', ['outOfLimit']],
};
document.querySelectorAll<HTMLButtonElement>('[data-sim]').forEach((b) => {
  b.addEventListener('click', () => {
    const made = SIMULATED[b.dataset['sim'] ?? ''];
    if (!made) return;
    const [name, faults] = made;
    void start(name, simulatedSession('Simulated', faults, 250), simulatedFetch(faults, 250), true);
  });
});

$('copy').addEventListener('click', () => {
  if (!shown) return;
  navigator.clipboard.writeText(toMarkdown(shown, __SDK_VERSION__)).then(
    () => { $('copied').textContent = 'Copied.'; },
    () => { $('copied').textContent = 'Your browser blocked the copy.'; },
  );
});

for (const { id } of CHECKS) drawCheck(id, 'waiting');
client.subscribe(drawActions);
drawActions();
