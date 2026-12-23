# elora

Manuel's single entry point to register and follow work across his client projects. Projects own their work; Elora keeps the trace from the original request to what was done. Bun + TypeScript, no framework, no database: state is plain files in this repository. Vocabulary: `GLOSSARY.md`. Spec and phases: `.scratch/elora-v1/`.

## Run

- `bun install` once (dev dependencies only: TypeScript and Bun types).
- `bun bin/elora.ts <command>`, or `elora <command>` after `bun link` (from this folder). `elora help` lists commands.

## Layout

- `src/elora.ts`: the core. Registry, tickets, the transition table and the human-only gates. The only code that writes ticket state.
- `src/cli.ts`: argument parsing and output over the core.
- `bin/elora.ts`: the executable.
- `registry/clients.json`, `registry/projects.json`: who and where. Edited by hand.
- `kinds/<kind>.md`: prompt templates for read-only runs (research, plan).
- `tickets/<NNN-slug>/`: one directory per ticket: `ticket.json` (state), `request.md` (written once at capture, never rewritten), `<kind>-<n>.md` artifacts (never overwritten), `events.jsonl` (append-only history). Written only through the core.
- `skill/elora/`: the skill that teaches any agent to use the CLI; linked into `~/.agents/skills/elora`.
- `test/`: `bun test` tests against a temporary `ELORA_HOME`.

## Validation

- `bun run check`: type check.
- `bun test`: tests.

## Agent skills

### Issue tracker

Issues and specs live as local markdown files under `.scratch/<feature>/`. See `docs/agents/issue-tracker.md`.

### Domain docs

Single-context: one root `GLOSSARY.md` plus `docs/adr/`. See `docs/agents/domain.md`.
