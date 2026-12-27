# Connector Check

[![test](https://github.com/zuruoke/tensorpass-connector-check/actions/workflows/test.yml/badge.svg)](https://github.com/zuruoke/tensorpass-connector-check/actions/workflows/test.yml)

**[Try it live](https://zuruoke.github.io/tensorpass-connector-check/)**. The simulated accounts need no sign-in.

**Does an AI account really work through [AI Connect](https://github.com/tensorpass/aiconnect)?**

AI Connect lets a website answer with the visitor's own ChatGPT, Claude or Gemini account. Each of those accounts can change its API without warning. When one does, the visitor finds out first, on their own allowance.

Connector Check sends seven short requests through the connected account and shows what a visitor would get.

| Check | What breaks for a visitor |
|---|---|
| Plain answer | Nothing on the site works |
| Streamed answer | An empty box until the end |
| Tool call | The assistant can talk but not act |
| Tool result | It ignores what the site told it |
| Cut-off answer | Apps can take it for an error, retry, and spend the allowance again |
| Cut-off tool call | Apps retry it as an error, or run an action the model never finished writing |
| Stopped answer | They pay for text they never see |

It also:

- compares each run with your last one on the same account, and says what changed
- stops early when the account is out of its limit, so it doesn't waste more requests
- names the account that answered each check, since Auto can switch between them
- copies the result as Markdown, ready for an issue

## Run it

```bash
npm install
npm run dev
```

You need Node 22 or newer. Open the page and connect AI Wallet, or try one of the simulated accounts, which send nothing.

Signing in with TensorPass needs a free site key. Create one, then put it in `.env.local`:

```bash
npx @tensorpass/aiconnect site-key your-domain.example
cp .env.example .env.local
```

No OpenRouter credit? Put a free model that supports tools in `.env.local`, such as `VITE_OPENROUTER_MODEL=google/gemma-4-31b-it:free`. Free models have [daily limits](https://openrouter.ai/docs/api-reference/limits).

## Real runs

![A real run on a free OpenRouter model: seven of seven checks passed](docs/real-run.png)

Two full runs on a real OpenRouter account passed all seven checks on a free model. See [docs/results.md](docs/results.md) for both, and for one that stopped early.

## How it works

`src/checks.ts` holds the seven checks. It only needs an SDK `ProviderSession` and the client's `fetch`, so it knows nothing about the page or the wallet. The tests run it against made-up accounts with one fault each.

```bash
npm test
npm run build
```

The cut-off tool call is there because of a real bug. In AI Connect 0.1.26, an answer that hit its token limit while writing a tool call came back from `fetch` as a 502, and [AI SDKs asked the visitor's account three times](https://github.com/tensorpass/aiconnect/releases/tag/v0.1.27) for it. Version 0.1.27 fixed it. This check goes through `fetch` too. If the cut comes back as an error, run it again first: a dropped connection gives the same error.

## Limits

- A check asks a real model, so one odd result can be chance. Run it twice before you report it.
- The cut-off tool call passes when the answer stops at the limit. It can't see whether the model had started the tool call by then.
- The stopped answer shows that AI Connect let go of the answer. It can't see whether the provider stopped writing, or stopped charging.
- It checks one account at a time, when you press the button. It doesn't run on a schedule.
- It can't tell you whether a provider's terms allow its accounts to be used this way. Check that yourself.

An independent project, not made by TensorPass. MIT license.
