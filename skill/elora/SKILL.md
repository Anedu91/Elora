---
name: elora
description: Record work in Elora, Manuel's central ticket registry. Use to capture a request as a ticket, log what you did on a ticket, move it to review or blocked, or list open tickets. Also when the user says "toma el ticket", "registra esto", "pasa esto a elora", "qué tengo abierto" or names a ticket number.
---
# elora

Elora registers and follows work across Manuel's projects. Projects own their files; Elora only keeps the trace. Its CLI, `elora`, is the only writer of ticket state: never edit files under the Elora repository by hand.

## Identify yourself

Every command records who acted. Run every command with `ELORA_ACTOR=agent:<your-name>` (for example `agent:omp`). Without it, the action is recorded as Manuel's.

## Commands

- `elora projects`: registered projects, their client, surface and path. Find the project whose path contains your working directory.
- `elora list [--status <s>] [--project <p>]`: open tickets.
- `elora show <ticket>`: request, artifacts and history. Read it before working on a ticket.
- `elora capture <project> <title> --body "<request>"`: create a ticket in `inbox`. Write the request as received, in product language; it can never be rewritten.
- `elora log <ticket> "<what you did>" [--next "<next action>"]`: record work done in the project, with file paths or evidence.
- `elora log <ticket> "<why>" --status review` when Manuel has to look, or `--status blocked` when you cannot continue.

`<ticket>` is the number (`12`) or the full id (`012-fix-quotes`).

## Rules

- Log every meaningful step on the ticket you are working on, not only the end.
- You may move a ticket only to `review` or `blocked`. Approving (review → doing) and closing (→ done) belong to Manuel; the CLI refuses them for agents.
- If the work drifts from the request, say so in a log entry instead of silently following the new direction.
