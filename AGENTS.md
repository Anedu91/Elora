# elora

Manuel's single entry point to register and follow work across his client projects. Projects own their work; Elora keeps the trace from the original request to what was done. Bun + TypeScript, no framework, no database: state is plain files in this repository.

## Run

- `bun install` once (dev dependencies only: TypeScript and Bun types).
- `bun bin/elora.ts <command>`, or `elora <command>` after `bun link` (from this folder). `elora help` lists commands.
- `elora show <ticket>` reads the ticket; see [what `show` displays](skill/elora/SKILL.md#commands).
- `elora serve` starts the local, read-only ticket dashboard. Open the printed URL in your browser.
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
