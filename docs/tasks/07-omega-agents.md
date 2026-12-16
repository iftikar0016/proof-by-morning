# Task 07: The Omega agents

## Goal

The three model-backed Omega agents (Triage, Skeptic reviewer, Reporter) with their schemas, and one provider wrapper that meters every model call against the caps and memoises finished calls so a resume never pays twice. Everything runs keyless on a stub model in this task.

## Read first

`docs/SPEC.md` sections 3.10, 3.12, 5.2 (the `verdict` rules), 5.7, 9.1, 9.3, 11 and 12.3.

## Files

- `src/agents/specs.ts`: `triageAgent(model)`, `reviewerAgent(model)`, `reporterAgent(model)` built with `agent({ id, name, model, tools: [], instructions })` from `@future-agi/omega-core`. Ids and names exactly as SPEC 5.7. A test asserts every agent has `tools: []`.
- `src/agents/prompts/triage.md`, `reviewer.md`, `reporter.md`: SPEC 11, each with a version line; `src/roles/framing.ts` holds the untrusted-data framing of SPEC 11 (task 08 reuses it for the Tirion prompts); `src/agents/input.ts` builds each agent's input with it.
- `src/agents/schemas.ts`: zod schemas for `TriageOutput`, `ReviewerOutput`, `ReporterOutput` with the length limits of SPEC 5.7, and `parseAgentJson(text, schema)` that extracts the first JSON object from the text and returns `{ ok: true, value } | { ok: false, reason: "missing" | "not_json" | "schema" }`.
- `src/agents/provider.ts`: `MeteredMemoProvider` wrapping any Omega model provider (exposing `generate` only), implementing SPEC 5.7 steps 1 to 6: memo of usable answers only; cap check through an injected `checkCaps` function (here a simple check of `agents.maxCallsPerNight`; task 14 swaps in the shared caps module) returning the `capped` marker; counter increment before each logical call; outage retries with growing delays from an injected clock and sleep, classified with `modelErrorHttpStatus`, within `outage.budgetMinutes` and the deadline, then `TransientOutageError`; `ProviderAuthError` on 401/403; usability check per agent (`decline`, `truncation`, schema, reviewer attempt header) with one fresh retry and the `{"pbmUnusable":"<reason>"}` marker; spend from every billed response; `agent.call`, `agent.unusable` and `provider.waiting` events. The runtime that uses it is built with `modelRetry: false`. Ledger and event writes go through `LedgerStore` and `EventLog` from task 03.
- `src/agents/models.ts`: `createAgentModel(config, mode)`: in `--fake` mode a `functionModel` from `@future-agi/omega-core/testing` driven by a script file (`FAKE_AGENT_SCRIPT`: per agent id, a list of answers, each `{ "text": "..." }` or `{ "hangMs": n }`); in real mode `AnthropicMessagesProvider` from `@future-agi/omega-core` with `serverTools: false`, `clientTools: false`, `contextManagement: false`, `thinkingEffort` per agent, `maxTokens` from config, `authMode: "apiKey"` and a `token` resolver reading `ANTHROPIC_API_KEY` (SPEC 5.7; check the option names against the installed type declarations). Real mode is tested here only against a local HTTP server standing in for the API; it runs for real in task 12.
- `src/roles/skeptic.ts`: `decideVerdict(skepticOutput, reviewText, ledgerEntry, config)`, the pure `verdict` logic of SPEC 5.2.
- `test/fixtures/agents/`: stub scripts: `triage-ok.json`, `triage-garbage.json`, `review-pass.json`, `review-veto-twice.json`, `review-stale.json`, `reporter-ok.json`.

## Tests

- `parseAgentJson`: valid, wrapped in prose, two objects (first wins), not JSON, wrong shape, over-long fields.
- `decideVerdict`, table-driven: rules failed (review ignored, even a valid "no veto"); rules passed + no veto → accepted; rules passed + veto → rejected and `vetoes + 1`; veto reaching `maxVetoes` → disputed; the unusable marker (each reason), invalid text and a stale `attempt` → `unreviewed`, never accepted.
- Provider wrapper, with an inner stub provider and an injected clock (no real waits):
  - a usable answer is served from the memo on a second identical request (stub called once); a changed message misses; the counter is raised before the call; the cap returns the `capped` marker;
  - **refusal** (`decline` set, empty content): retried once as a fresh call; a second refusal returns the `refusal` marker, logs `agent.unusable`, writes no memo, and both responses' usage is counted;
  - **cut-off answer** (`truncation` set, half a JSON object): same, with reason `cut_off`; a refusal followed by a good answer returns the good answer and memoises only it;
  - invalid JSON and a reviewer answer echoing the wrong attempt: reasons `invalid` and `stale`;
  - **outage that recovers**: 529, 529, 429, network error, then 200 → one logical call, five requests, one `agent.call` with `requests: 5`, `provider.waiting` logged per wait, spend from the 200 only; an outage longer than `outage.budgetMinutes` → `TransientOutageError`; a deadline sooner than the budget cuts it short;
  - **bad key**: 401 and 403 → `ProviderAuthError` after one request, no retry, the key not in the message; a 400 → the `rejected` marker after one request.
- An agent step inside a small checkpointed workflow (as in SPEC 3.10) with the stub: the agent's id and name appear in the Omega trace file, and `onEvent` reports `nodeKind: "agent"`.
- Real-mode provider through the wrapper against a local HTTP server standing in for the API (as in SPEC 3.12): the request body has the configured model, `thinking: {type:"adaptive"}`, the configured effort, `max_tokens` 32000, **no `tools` field**, no `context_management` and no `anthropic-beta` header; the key appears only in the `x-api-key` header. The four cases above run once more end to end here (server answers `stop_reason: "refusal"`, `"max_tokens"`, 529 then 200, and 401), each through a one-step workflow, checking the step result the driver will see.
- The veto reason handed on to the Fixer prompt sits inside the untrusted frame.

## Done when

`npm run check` passes, and no test needs a network connection or a key.
