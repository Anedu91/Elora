# Elora

Elora is the single place where Manuel registers and follows the work he does across his projects. Projects stay the owners of their work; Elora keeps the trace from the original request to what was actually done.

## Language

### Who and where

**Client**:
An organization that owns one or more projects and that Manuel talks to through one surface.
_Avoid_: Account, customer, company

**Surface**:
The place where communication with a client happens, such as the Aureum corporate Claude with its email.
_Avoid_: Connector, channel, contact, environment

**Project**:
One location (usually a folder, often a git repository) where work for a client happens. The project owns its files; Elora never edits them.
_Avoid_: Repo, workspace, environment

### Work

**Ticket**:
One unit of tracked work for a project, from the request that started it to its closure.
_Avoid_: Task, job, issue

**Request**:
The original intent behind a ticket, written once at capture and never rewritten, so drift stays visible.
_Avoid_: Pedido, spec, description

**Kind**:
The type of read-only work Elora can launch on a ticket: research or plan.
_Avoid_: Mode, stage, action

**Run**:
One execution of a kind against a project, launched by Elora, that produces one artifact.
_Avoid_: Job, session, pass

**Artifact**:
The numbered, never-overwritten output of a run (research-1, plan-2), kept in the ticket.
_Avoid_: Report, result, output

**Event**:
One timestamped line in a ticket's history: a capture, a status move, a log entry or a run.
_Avoid_: Log line, entry, activity

**Status**:
Where a ticket is in its lifecycle: inbox, todo, doing, review, blocked or done.
_Avoid_: Stage, state, phase

### Actors

**Human**:
Manuel. The only actor who approves a ticket (review → doing) or closes it (→ done).
_Avoid_: Owner, user, admin

**Agent**:
Any automated actor that records events in Elora. It can move a ticket only to review or blocked.
_Avoid_: Bot, worker, assistant
