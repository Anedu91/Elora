# elora

Manuel's single entry point to register and follow work across his client projects. Projects own their work; Elora keeps the trace from the original request to what was done. Bun + TypeScript, no framework, no database: state is plain files in this repository.

## Run

- `bun install` once (dev dependencies only: TypeScript and Bun types).
- Execute `./bin/elora.ts <command>` directly, or use `elora <command>` after `bun link` (from this folder). For `run`, do not prefix the executable with plain `bun`: the executable disables caller dotenv and preload loading. `elora help` lists commands.
- `elora show <ticket>` reads the ticket; see [what `show` displays](skill/elora/SKILL.md#commands).
- `elora serve` starts the local dashboard. Open the printed URL to move tickets (including Approve and Close) or add notes as Manuel. Agents use the [CLI with their own actor](skill/elora/SKILL.md#identify-yourself).
- `elora run <ticket> <research|plan|fix> [--skill <name>] [--max-cost <usd>]` waits in the foreground on a `doing` or `review` ticket. In `registry/projects.json`, `"harness": "omp"` is optional and is the only supported harness. Elora uses `omp` from `PATH` in the registered project directory, with OMP's normal context, rules, skills, tools, and connected MCP servers.
- Runs require macOS `sandbox-exec`: it blocks the harness and its local subprocesses from writing to the project or tickets tree. Remote services and local services already running outside the sandbox may still have side effects. A `fix` run only proposes a fix.
- A successful run prints a numbered artifact filename and puts or keeps the ticket in `review`. A failed attempt records why without saving output or changing ticket state. See the [read-only run workflow](skill/elora/SKILL.md#run-a-ticket-read-only) for skill selection and cost limits.
- To record a verified commit on a ticket, follow the [`elora step` workflow](skill/elora/SKILL.md#record-a-verified-step).

## Layout

- `src/elora.ts`: the core. Registry, tickets, the transition table and the human-only gates. The only code that writes ticket state.
- `src/cli.ts`: argument parsing and output over the core.
- `bin/elora.ts`: the executable.
- `registry/clients.json`, `registry/projects.json`: who and where. Edited by hand.
- `kinds/<kind>.md`: prompt templates for read-only runs (research, plan, fix).
- `tickets/<NNN-slug>/`: one directory per ticket: `ticket.json` (state), `request.md` (written once at capture, never rewritten), `<kind>-<n>.md` artifacts (never overwritten), `events.jsonl` (append-only history). Written only through the core.
- `skill/elora/`: the skill that teaches any agent to use the CLI; linked into `~/.agents/skills/elora`.
- `.omp/skills/<name>/` (all but `factory`): skills vendored unchanged from `backnotprop/pstack` at `9fa04c9`, MIT (`.omp/skills/LICENSE-pstack`). Project skills: only omp sessions in this repo see them.
- `test/`: `bun test` tests against a temporary `ELORA_HOME`.

## Validation

- `bun run check`: type check.
- `bun test`: tests.
