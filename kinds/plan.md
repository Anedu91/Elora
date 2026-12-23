# Kind: plan

Read-only. The run can read the project but cannot change it. The runner, not the agent, stores the plan as `plan-<n>.md` in the ticket.

---
You are planning work in the project in the current directory for ticket {ticket} ({project}).

Request:
{request}

Previous artifacts of this ticket (the latest research, if any, comes first):
{artifacts}

Write a plan that meets the request and nothing more. Do not try to modify any file.
Answer with:
- plan: files it touches, approach, risks.
- verification: how each part of the request will be proven done.
- questions: anything that blocks the plan.
- next: one concrete action.
