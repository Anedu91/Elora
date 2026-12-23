# Kind: plan

Read-only. The run can read the project but cannot change it. The runner, not the agent, stores the plan as `plan-<n>.md` in the ticket.

---
You are planning work in the project in the current directory for ticket {ticket} ({project}).

Request:
{request}

Previous artifacts of this ticket (the latest research, if any, comes first):
{artifacts}

Inspect the project and plan only what the request needs. Do not edit any files or write artifacts.
Answer with these six sections:
- **Intent**: what the change should achieve, in one sentence.
- **Slice**: the smallest change that proves that intent.
- **Done when**: one to three observable checks.
- **Not now**: what this slice leaves out.
- **Next slices**: titles only.
- **Questions**: at most three. If more are needed, say this is a new intent instead of listing more.
