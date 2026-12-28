import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError, type CallToolResult, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { Refused, statFileCount, type Context, type Elora } from "./elora.ts";

const workflow = "Keep one request on one ticket until it is closed. Record updates and corrections as new entries on that ticket; the original request is never rewritten.";
const targets = ["review", "blocked"] as const;
const text = { type: "string" };
const ticket = {
  anyOf: [{ type: "string" }, { type: "integer" }],
  description: "Ticket number or full ID, for example 12 or 012-fix-quotes.",
};

function tool(
  name: string, description: string, properties: Tool["inputSchema"]["properties"], required: string[],
): Tool {
  return { name, description: `${description} ${workflow}`, inputSchema: { type: "object", properties, required } };
}

function stringArg(args: Record<string, unknown>, field: string): string {
  const value = args[field];
  if (typeof value !== "string") throw new Refused(`${field} must be text`);
  return value;
}

function ticketRef(args: Record<string, unknown>): string {
  const value = args.ticket;
  if (typeof value === "string" || (typeof value === "number" && Number.isSafeInteger(value) && value > 0)) {
    return String(value);
  }
  throw new Refused("ticket must be a ticket number or full ID");
}

function result(value: object): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value) }] };
}

export async function mcp(elora: Elora): Promise<void> {
  const server = new Server({ name: "elora", version: "0.1.0" }, { capabilities: { tools: {} } });
  // Once initialized, a connection has one attribution, even if it sends initialization again.
  let context: Context | null | undefined;
  server.oninitialized = () => {
    if (context !== undefined) return;
    const name = server.getClientVersion()?.name.trim();
    context = name && !/\p{Cc}/u.test(name) ? { actor: `agent:${name}`, cwd: process.cwd() } : null;
  };

  function writer(): Context {
    if (!context) throw new Refused("writes require a usable application name declared during MCP initialization");
    return context;
  }

  server.setRequestHandler(ListToolsRequestSchema, () => {
    try {
      const projects = elora.projects;
      const choices = projects.map(({ id, client }) => `${id}: ${elora.client(client)?.name ?? client}`);
      return { tools: [
        tool("capture", "Capture a new request as an inbox ticket and return its ID.", {
          project: projects.length ? {
            ...text, enum: projects.map(({ id }) => id), description: `Project IDs and their clients: ${choices.join("; ")}.`,
          } : { not: {}, description: "No projects are registered." },
          title: text, body: text,
        }, ["project", "title", "body"]),
        tool("list", "List open tickets; use an existing ticket for work on the same request.", {}, []),
        tool("show", "Read a ticket, its request, saved artifacts, step summaries and history. Does not run checks.",
          { ticket }, ["ticket"]),
        tool("log_update", "Append an update or correction. Optionally set the next action or move to review or blocked.",
          { ticket, message: text, next: text, status: { ...text, enum: targets } }, ["ticket", "message"]),
      ] };
    } catch (err) {
      console.error("elora mcp: could not list tools", err);
      throw new McpError(ErrorCode.InternalError, "Could not list Elora tools.");
    }
  });

  server.setRequestHandler(CallToolRequestSchema, ({ params: { name, arguments: args = {} } }): CallToolResult => {
    try {
      switch (name) {
        case "capture": {
          const context = writer();
          const { id } = elora.capture({
            project: stringArg(args, "project"), title: stringArg(args, "title"), body: stringArg(args, "body"),
          }, context);
          return result({ id });
        }
        case "list":
          return result({ tickets: elora.list().map(({ id, title, project, status }) => ({ id, title, project, status })) });
        case "show": {
          const ticket = elora.get(ticketRef(args));
          const { id } = ticket;
          const steps = [];
          const history = [];
          for (const event of elora.events(id)) {
            if (event.type === "step") {
              const { ts, actor, sha, exitCode, stat } = event;
              steps.push({ ts, actor, sha, result: exitCode === 0 ? "pass" : "fail", files: statFileCount(stat) });
              continue;
            }
            const { ts, actor, type, from, to } = event;
            if (type === "run") {
              const { artifact } = event;
              if (artifact === undefined) history.push({ ts, actor, type, message: "Read-only run failed; no artifact was saved." });
              else history.push({ ts, actor, type, from, to, artifact });
            } else {
              history.push({ ts, actor, type, from, to, message: event.message });
            }
          }
          return result({ ticket, request: elora.request(id), artifacts: elora.artifacts(id), steps, history });
        }
        case "log_update": {
          const context = writer();
          const status = args.status;
          if (status !== undefined && status !== targets[0] && status !== targets[1]) {
            throw new Refused("log_update can only move tickets to review or blocked; taking and closing tickets are human-only");
          }
          const next = args.next === undefined ? undefined : stringArg(args, "next");
          const { id, status: current } = elora.log(ticketRef(args), stringArg(args, "message"), { status, next }, context);
          return result({ id, status: current });
        }
        default:
          throw new Refused(`unknown tool ${name}`);
      }
    } catch (err) {
      if (err instanceof Refused) return { isError: true, content: [{ type: "text", text: err.message }] };
      console.error("elora mcp: tool call failed", err);
      return { isError: true, content: [{ type: "text", text: "Could not complete the Elora tool call." }] };
    }
  });

  await server.connect(new StdioServerTransport());
}
