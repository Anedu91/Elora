---
name: elora
description: Record work in Elora, Manuel's central ticket registry. Use to capture a request as a ticket, log work or verify a commit on a ticket, move it to review or blocked, or list open tickets. Also when the user says "toma el ticket", "registra esto", "pasa esto a elora", "qué tengo abierto" or names a ticket number.
---
# elora

Elora registers and follows work across Manuel's projects. Projects own their files; Elora only keeps the trace. Agents use the `elora` CLI rather than editing ticket files by hand.

## Identify yourself

Run every Elora CLI command with `ELORA_ACTOR=agent:<your-name>` (for example `agent:omp`) so your writes are attributed to you. CLI writes without it are recorded as Manuel's.

## Commands

- `elora projects`: registered projects, their client, surface and path. Find the project whose path contains your working directory.
- `elora list [--status <s>] [--project <p>]`: open tickets.
- `elora show <ticket>`: read the request, recorded step results (time, short SHA, pass or fail, and files changed), and other history before working on a ticket. Shows the newest artifact of each kind in full and older runs by filename only. It does not rerun checks.
- `elora serve`: start Manuel's local dashboard. He can open the printed URL to move tickets (including Approve and Close) or add notes without moving them. The dashboard records writes as Manuel; agents use the CLI.
- `elora capture <project> <title> --body "<request>"`: create a ticket in `inbox`. Write the request as received, in product language; it can never be rewritten.
  For a bug report, optionally use `elora capture <project> <title> --kind fix --body "<request>"`. Capture records the kind without running the template.
- `elora log <ticket> "<what you did>" [--next "<next action>"]`: record work done in the project, with file paths or evidence.
- `elora log <ticket> "<why>" --status review` when Manuel has to look, or `--status blocked` when you cannot continue.

`<ticket>` is the number (`12`) or the full id (`012-fix-quotes`).

## Run a ticket read-only

Use `elora run <ticket> <research|plan|fix> [--skill <name>] [--max-cost <usd>]` from any directory for tickets in `doing` or `review`. The command stays in the foreground until the run finishes. Use `fix` to propose a fix, not to apply it.

The project's optional `harness` in `registry/projects.json` defaults to `"omp"`; other values are refused. Elora starts the installed `omp` on `PATH` in the registered project directory. OMP discovers the project's context files, rules, skills, tools, and connected MCP servers through its normal configuration. To select a skill explicitly, use its exact name from `omp skill list <project-directory>`.

Execute `elora` directly (or use the path to `bin/elora.ts`), without prefixing it with plain `bun`, so Elora does not load caller Bun config or dotenv. Runs require macOS `sandbox-exec`: OMP and its local subprocesses can read project and ticket files but cannot write to either tree. Connected MCP servers and other remote or independently running services can have side effects outside that protection.

On success, use the printed artifact filename to find the result; the ticket moves to or stays in `review`. If the run fails, is cancelled with Ctrl+C, or returns no answer, read the recorded reason in `elora show`; Elora saves no artifact and leaves ticket state unchanged. `--max-cost` stops new model requests at OMP's threshold; requests already in flight may exceed it.

## Record a verified step

Run `elora step <ticket> <sha>` from any directory. Use the full or unambiguous abbreviated hexadecimal commit ID for the registered project's current `HEAD`. In `registry/projects.json`, the project must have a `check` and its path must point to the Git worktree root. The checkout must be clean: staged, unstaged and non-ignored untracked files prevent the check from running.

Elora runs the check in the registered project directory. Checks are trusted local shell commands. Avoid printing secrets: the last 8 KiB of combined stdout and stderr are retained in ticket history. A failed check exits non-zero **and records** the result. If a prerequisite is missing, Elora refuses without running the check or adding a step entry. Neither outcome moves the ticket.

## Rules

- Log every meaningful step on the ticket you are working on, not only the end.
- You may move a ticket only to `review` or `blocked`. Approving (review → doing) and closing (→ done) belong to Manuel; the CLI refuses them for agents.
- If the work drifts from the request, say so in a log entry instead of silently following the new direction.
