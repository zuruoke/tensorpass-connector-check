# Real runs

Run by hand on 27 December 2026, on a real OpenRouter account with no credit, using free models. The page ran on localhost with @tensorpass/aiconnect 0.1.27.

## What they show

- Two full runs in a row passed all seven checks on `nvidia/nemotron-3.5-lightning:free`.
- An earlier try on `google/gemma-4-31b-it:free` was refused on the first request. The run stopped there and sent nothing more.
- The free model was slow at times. "Stopped answer" took 40 and 29 seconds, nearly all of it waiting for the first text.

This is one account and one model that answered. It says nothing about AI Wallet or other providers.

## Run 1: Nemotron, 09:59 UTC

7 of 7 passed.

| Check | Result | Detail | Time |
|---|---|---|---|
| Plain answer | pass | Answered and finished normally. | 1847 ms |
| Streamed answer | pass | 50 pieces, matching the final answer. | 11225 ms |
| Tool call | pass | Called the right tool with the right arguments. | 863 ms |
| Tool result | pass | Used the number the tool returned. | 801 ms |
| Cut-off answer | pass | Reported as “length”, so the site knows the answer is unfinished. | 1298 ms |
| Cut-off tool call | pass | Reported as “length” with no tool call, so the app knows the answer is unfinished. | 827 ms |
| Stopped answer | pass | Stopped 0 ms after being asked. | 40444 ms |

## Run 2: Nemotron, 10:02 UTC

7 of 7 passed.

| Check | Result | Detail | Time |
|---|---|---|---|
| Plain answer | pass | Answered and finished normally. | 2908 ms |
| Streamed answer | pass | 37 pieces, matching the final answer. | 9411 ms |
| Tool call | pass | Called the right tool with the right arguments. | 13450 ms |
| Tool result | pass | Used the number the tool returned. | 795 ms |
| Cut-off answer | pass | Reported as “length”, so the site knows the answer is unfinished. | 1291 ms |
| Cut-off tool call | pass | Reported as “length” with no tool call, so the app knows the answer is unfinished. | 1117 ms |
| Stopped answer | pass | Stopped 0 ms after being asked. | 29310 ms |

## Earlier try: Gemma

0 of 7 passed, 1 failed, 6 skipped. "Plain answer" failed after 516 ms with `OpenRouter: Provider returned error` (`account_limit`). The same account answered on another model minutes later, so the free model was probably busy. We did not see the provider's full error, so that is a guess. It looks like the case in [tensorpass/aiconnect#1617](https://github.com/tensorpass/aiconnect/issues/1617), reported by someone else the day before: a busy free model is labelled as the visitor's own limit.
