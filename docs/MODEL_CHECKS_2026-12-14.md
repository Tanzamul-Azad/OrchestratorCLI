# Live CLI model checks

14 December 2026 · Windows x64 · local QA database

All 34 selections returned an answer through the requested provider. The test accepted OK with or without a trailing period. GPT-6 Sol returned OK with a period. Each request used Quick answer, a fresh chat and the same short prompt. Sessions were isolated from the main BOB database. The test did not exercise every independent reasoning setting on every model.

The account status command returned an identity for each call. All 34 receipts matched the stored messages. The model column records the selection sent to the CLI. When a CLI omits a model ID the app retains that selection. This test cannot independently attest the upstream model behind an alias. The counts include CLI context and may include cached input. They are not subscription debits or charges. No account identifiers are included here.

| CLI | Selections | Median end-to-end | CLI tokens |
|---|---:|---:|---:|
| Codex | 11 | 7.00 s | 167,821 |
| Claude Code | 3 | 3.30 s | 138 |
| Antigravity | 20 | 10.51 s | 258,213 |

| CLI | Selection | Answer | Seconds | CLI tokens |
|---|---|---|---:|---:|
| Claude Code | `claude-haiku-5-5` | OK | 2.80 | 70 |
| Claude Code | `claude-opus-5-5` | OK | 3.30 | 62 |
| Claude Code | `claude-sonnet-5-5` | OK | 3.80 | 6 |
| Codex | `gpt-5.6-luna` | OK | 10.84 | 13,614 |
| Codex | `gpt-5.6-sol` | OK | 6.71 | 14,915 |
| Codex | `gpt-5.6-terra` | OK | 7.74 | 14,915 |
| Codex | `gpt-6-astra` | OK | 7.49 | 15,517 |
| Codex | `gpt-6-luna` | OK | 6.72 | 14,892 |
| Codex | `gpt-6-sol` | OK. | 6.43 | 15,070 |
| Codex | `gpt-6.1-sol` | OK | 7.91 | 15,585 |
| Codex | `gpt-6.1-terra` | OK | 6.47 | 15,519 |
| Codex | `gpt-6.2-astra` | OK | 6.95 | 16,545 |
| Codex | `gpt-6.2-sol` | OK | 7.00 | 16,594 |
| Codex | `gpt-6.3-astra` | OK | 7.03 | 14,655 |
| Antigravity | `claude-opus-5-5-high` | OK | 12.81 | 10,005 |
| Antigravity | `claude-opus-5-5-low` | OK | 9.98 | 19,122 |
| Antigravity | `claude-opus-5-5-medium` | OK | 10.47 | 10,006 |
| Antigravity | `claude-sonnet-5-5-high` | OK | 9.45 | 10,009 |
| Antigravity | `claude-sonnet-5-5-low` | OK | 12.29 | 19,119 |
| Antigravity | `claude-sonnet-5-5-medium` | OK | 8.62 | 10,017 |
| Antigravity | `gemini-4-carbon-high` | OK | 10.65 | 12,427 |
| Antigravity | `gemini-4-carbon-low` | OK | 11.60 | 12,395 |
| Antigravity | `gemini-4-carbon-medium` | OK | 10.80 | 12,391 |
| Antigravity | `gemini-4-hydrogen-high` | OK | 9.75 | 13,117 |
| Antigravity | `gemini-4-hydrogen-low` | OK | 9.90 | 13,115 |
| Antigravity | `gemini-4-hydrogen-medium` | OK | 9.82 | 13,156 |
| Antigravity | `gemini-4-hydrogen-xhigh` | OK | 10.12 | 13,181 |
| Antigravity | `gemini-4-neon-high` | OK | 12.21 | 12,445 |
| Antigravity | `gemini-4-neon-low` | OK | 10.20 | 12,410 |
| Antigravity | `gemini-4-neon-medium` | OK | 10.58 | 12,432 |
| Antigravity | `gemini-4-neon-xhigh` | OK | 14.57 | 12,488 |
| Antigravity | `gemini-pro-orchestrator` | OK | 10.55 | 13,449 |
| Antigravity | `gemini-pro-orchestrator-argon` | OK | 10.80 | 13,492 |
| Antigravity | `gemini-pro-orchestrator-neon` | OK | 10.31 | 13,437 |

## Workflow evidence

In a separate live test Codex and Antigravity both started in parallel group 0. The leader initially blocked the run because its input lacked timestamps. The new review context includes actual attempts and dependencies. The repeated run returned ORMEJ and 566 and passed the automatic review.

| Task | Worker | Status | Start UTC | End UTC | Attempts |
|---|---|---|---|---|---:|
| reverse-letters | Codex | done | 09:27:09.098 | 09:27:15.653 | 1 |
| compute-sum | Antigravity | done | 09:27:09.137 | 09:27:22.510 | 1 |
| leader-review | Codex | done | 09:27:22.522 | 09:27:31.556 | 1 |

The first file test wrote proof.txt but the independent reviewer returned an empty response. After adding bounded file measurements and a read-only retry, a new run wrote receipt.txt with exactly eight bytes. Antigravity succeeded on retry and the automatic review passed. The measured SHA-256 was `2ff8e56e9797ac61b1625fc3f7d56103c934e569fe2819a9a059d600a638c4f7`.

| Task | Worker | Status | Start UTC | End UTC | Attempts |
|---|---|---|---|---|---:|
| create-receipt | Codex | done | 09:33:14.665 | 09:33:31.693 | 1 |
| verify-receipt | Antigravity | done | 09:33:31.696 | 09:34:45.367 | 2 |
| leader-review | Codex | done | 09:34:45.370 | 09:34:53.957 | 1 |

## Response timing

One separate streaming question produced first public text at 2.78 seconds on Claude, 7.20 seconds on Codex and 8.78 seconds on Antigravity. The local /status reply took 40 ms. These timings are individual samples on the test machine. Larger team workflows can take over a minute.

## Account switching

The installed Codex and Claude CLIs recognized the main sign-ins and rejected switching to unsigned profiles with HTTP 409. Automated tests use simulated identities to check switching, restoration, cooldown and receipt separation. Google uses the active Antigravity login only.


### Live follow-up with two ChatGPT logins

The running Windows development app on port 5177 verified two distinct ChatGPT identities. Both reported team plans. The app switched to the second profile, answered 37 × 19 with 703 and remembered a reference. After switching back in the same chat, the original profile returned the reference and 704 without being given either value again. The first call on each account used CLI default selection. Both recorded ChatGPT authentication with no fallback.

| Local profile | Completed calls | CLI tokens | Cached input included |
|---|---:|---:|---:|
| System login | 1 | 14,718 | 11,136 |
| Second account | 12 | 153,818 | 121,856 |

On the second login all 11 Codex selections from the table above answered distinct arithmetic prompts correctly at low effort. All receipts matched the second account. The CLI model list advertised nine models for both logins. The two other selections, gpt-5.6-sol and gpt-5.6-terra, were accepted when passed explicitly. Upstream alias resolution was not independently verified. No other provider was needed for these checks.

The second profile's provider-reported five-hour usage moved from 0% to 1% over the twelve calls. Weekly usage still showed 0%. Percentages are coarse and can include activity outside this app. The original profile also had concurrent activity. Receipts measure only local completed calls. They cannot establish exact subscription charges.

Both expanded usage panels matched the receipts. The Use account button switched in both directions. Refresh accounts showed 99% remaining on the second profile. System login was restored. This test exercised the running source app and did not test migration of logins to a separate desktop installation.

### Controlled quota handoff with a real replacement worker

In an isolated queue a simulated Codex quota interruption supplied one random label in the interrupted output. Another random label was available only in the conversation history. The same work item returned to the queue. The scheduler chose Claude Sonnet 5.5, which ran live and returned both labels correctly in the requested order. No production quota was exhausted. Team workflow sends a bounded handoff with recent messages, the plan, prior results, available partial output and file status. It cannot recreate unreported progress or guarantee model equivalence. Explicit provider selection for Quick answer stays pinned. Switching between email profiles requires user action.
