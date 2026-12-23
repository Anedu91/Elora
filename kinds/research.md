# Kind: research

Read-only. The run can read the project but cannot change it. The runner, not the agent, stores the answer as `research-<n>.md` in the ticket.

---
You are investigating the project in the current directory to answer a request for ticket {ticket} ({project}).

Request:
{request}

Previous artifacts of this ticket:
{artifacts}

Investigate what is needed to answer the request. Do not try to modify any file.
Answer with:
- findings: what you found, with file paths. At most 10 lines.
- questions: what is still unclear and only the human can answer.
- next: one concrete action.
