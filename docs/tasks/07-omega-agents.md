# Task 07: The Omega agents

## Goal

The three model-backed Omega agents (Triage, Skeptic reviewer, Reporter) with their schemas, and one provider wrapper that meters every model call against the caps and memoises finished calls so a resume never pays twice. Everything runs keyless on a stub model in this task.

## Read first

`docs/SPEC.md` sections 3.10, 5.2 (the `verdict` rules), 5.7, 9.1, 11 and 12.3.

## Files

- `src/agents/specs.ts`: `triageAgent(model)`, `reviewerAgent(model)`, `reporterAgent(model)` built with `agent({ id, name, model, tools: [], instructions })` from `@future-agi/omega-core`. Ids and names exactly as SPEC 5.7. A test asserts every agent has `tools: []`.
- `src/agents/prompts/triage.md`, `reviewer.md`, `reporter.md`: SPEC 11, each with a version line; `src/roles/framing.ts` holds the untrusted-data framing of SPEC 11 (task 08 reuses it for the Tirion prompts); `src/agents/input.ts` builds each agent's input with it.
- `src/agents/schemas.ts`: zod schemas for `TriageOutput`, `ReviewerOutput`, `ReporterOutput` with the length limits of SPEC 5.7, and `parseAgentJson(text, schema)` that extracts the first JSON object from the text and returns `{ ok: true, value } | { ok: false, reason: "missing" | "not_json" | "schema" }`.
- `src/agents/provider.ts`: `MeteredMemoProvider` wrapping any Omega model provider, implementing SPEC 5.7 steps 1 to 3 (memo key, cap check through an injected `checkCaps` function, here a simple check of `agents.maxCallsPerNight` that task 14 replaces with the shared caps module, with a deliberately invalid answer when capped, counter increment before the call, spend from usage × pricing after it, atomic memo write, `agent.call` event). Ledger and event writes go through `LedgerStore` and `EventLog` from task 03.
- `src/agents/models.ts`: `createAgentModel(config, mode)`: in `--fake` mode a `functionModel` from `@future-agi/omega-core/testing` driven by a script file (`FAKE_AGENT_SCRIPT`: per agent id, a list of answers, each `{ "text": "..." }` or `{ "hangMs": n }`); in real mode `AnthropicMessagesProvider` from `@future-agi/omega-core` with `serverTools: false`, `clientTools: false`, `authMode: "apiKey"` and a `token` resolver reading `ANTHROPIC_API_KEY` (SPEC 5.7; check the option names against the installed type declarations). Real mode is tested here only against a local HTTP server standing in for the API; it runs for real in task 12.
- `src/roles/skeptic.ts`: `decideVerdict(skepticOutput, reviewText, ledgerEntry, config)`, the pure `verdict` logic of SPEC 5.2.
- `test/fixtures/agents/`: stub scripts: `triage-ok.json`, `triage-garbage.json`, `review-pass.json`, `review-veto-twice.json`, `review-stale.json`, `reporter-ok.json`.

## Tests

- `parseAgentJson`: valid, wrapped in prose, two objects (first wins), not JSON, wrong shape, over-long fields.
- `decideVerdict`, table-driven: rules failed (review ignored, even a valid "no veto"); rules passed + no veto → accepted; rules passed + veto → rejected and `vetoes + 1`; veto reaching `maxVetoes` → disputed; stale `attempt` → treated as no review and flagged; invalid review → accepted without review and flagged.
- Provider wrapper: a finished call is served from the memo on a second identical request (stub called once); a changed message misses; counters are incremented before the call (a stub that throws still leaves the counter raised); the cap returns an answer that fails `parseAgentJson`; spend adds up from stub usage.
- An agent step inside a small checkpointed workflow (as in SPEC 3.10) with the stub: the agent's id and name appear in the Omega trace file, and `onEvent` reports `nodeKind: "agent"`.
- Real-mode provider against a local HTTP server: the request body has the configured model and **no `tools` field** (no server tools), and the key appears only in the `x-api-key` header.
- The veto reason handed on to the Fixer prompt sits inside the untrusted frame.

## Done when

`npm run check` passes, and no test needs a network connection or a key.
