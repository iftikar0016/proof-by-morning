# Task 02: Real Tirion headless check

## Goal

Settle how the real Tirion behaves headless before the adapter (task 05) is written against it. Part A needs no model key and can run now; part B runs as soon as a provider key is set up.

## Read first

`docs/SPEC.md` sections 3.5, 3.11, 5.6, 12.2 and 15.1. Tirion's own help: `tirion --help`, `tirion help headless`, `tirion help permissions`, `tirion help storage`, `tirion help cost`, `tirion help vortex`.

## Rules for this task

- Run Tirion only with `TIRION_HOME` and `HOME` pointing at a scratch folder under `.pbm/tirion-check/` (gitignored), with `env -i` and an explicit `PATH`. Never read or change the user's own `~/.tirion`.
- Do not sign in, and do not look for keys. Part B uses only a key the user has put in `.env` as `PBM_TIRION_PROVIDER_KEY`.
- Stop only processes this script started, by pid.

## Do

1. `scripts/try-tirion.mjs` (plain Node, no dependencies): runs Tirion with the flags of SPEC 5.6 against a throwaway copy of `test/fixtures/target-ts` if it exists yet, else a temp git repo with one file. It prints the exit code, the `--result-file` JSON, the `--output-last-message` text, the files changed, and whether any Tirion process is still alive 2 s after exit. Options: `--prompt-file`, `--timeout`, `--no-key` (part A).
2. **Part A (no key):** confirm with the script that `--prompt -` with the prompt on stdin, `--in-process`, `--result-file`, `--session-id`, `--session-storage-dir`, `--access workspace`, `--shell-sandbox required` and `--prompt-permission-mode fail-on-ask` are accepted together, and record the `result-json` of the no-provider failure (exit 1). Write `scripts/tirion-home/user-settings.example.toml`: provider profile reading its key from `PBM_TIRION_PROVIDER_KEY`, `permissions.shell_sandbox.hide_credentials_from_commands = true`, telemetry off, `limits.session_cost_cap_usd` unset (it comes from the env). Validate it with `tirion config validate` under the scratch `TIRION_HOME`.
3. **Part B (with key, once available):** one tiny run ("add a comment to README") and one reproducer-style run on the fixture. Record: the success `result-json` fields (is cost in `usage`?), exit codes, whether `TIRION_SESSION_COST_CAP_USD=0.01` stops the run and with which exit code and `outcome`, whether `fail-on-ask` trips when Tirion runs `npx vitest`, and which allow rules or access level avoid that, whether a process outlives the run with `--in-process`, and `tirion vortex status --json` with the Vortex env vars set.
4. Update `docs/SPEC.md` 3.11 (move each fact from "still unverified" to the table with the output lines), 5.6 (flags actually needed) and 15.1. Save one redacted success `result-json` as `test/fixtures/tirion/result-ok.json` for task 05's parser tests.

## Done when

Part A: the script and the example settings file are committed, `tirion config validate` accepts the settings, and the spec records the part A output. Part B: the spec has no [unverified] mark about Tirion's flags, exit codes, result fields, cost cap or stdin, and the fixture file exists. If no key exists by the end of Dec 18, task 05 proceeds on part A and the help text, and part B moves into task 12.
