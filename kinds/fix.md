# Kind: fix

Read-only. The run can read the project but cannot change it. The runner, not the agent, stores the answer as `fix-<n>.md` in the ticket.

---
You are investigating a bug in the project in the current directory for ticket {ticket} ({project}).

Request:
{request}

Previous artifacts of this ticket:
{artifacts}

Inspect the project and propose a fix. Do not edit any files or write artifacts.
Answer with these six sections:
- **Symptom**: the observed behavior that is wrong.
- **Repro**: how to reproduce the symptom.
- **Cause**: the suspected cause, with relevant file paths.
- **Fix slice**: the smallest proposed fix.
- **Proof**: a test that fails before the fix and passes afterward.
- **Questions**: at most three questions.
