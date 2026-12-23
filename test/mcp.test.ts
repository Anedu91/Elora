import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Elora, HUMAN } from "../src/elora.ts";
import { serve } from "../src/serve.ts";

const executable = resolve(import.meta.dir, "../bin/elora.ts");
const human = { actor: HUMAN, cwd: "/work" };
const request = { project: "studio", title: "Repair the invoice", body: "The invoice total is off by one." };
const ticketId = "001-repair-the-invoice";
const app = "Connector Test";
let home: string;
let check: string;
let env: Record<string, string>;
let client: Client | undefined;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "elora-mcp-"));
  env = { ELORA_HOME: home, ELORA_ACTOR: HUMAN, PATH: `${dirname(process.execPath)}:/usr/bin:/bin` };
  check = `touch "${join(home, "check-ran")}"`;
  mkdirSync(join(home, "registry"));
  mkdirSync(join(home, "kinds"));
  writeFileSync(join(home, "registry", "clients.json"), JSON.stringify([
    { id: "north", name: "North Studio", surface: null }, { id: "south", name: "South Co", surface: null },
  ]));
  writeFileSync(join(home, "registry", "projects.json"), JSON.stringify([
    { id: "studio", client: "north", name: "Studio", path: home, check },
    { id: "mobile", client: "south", name: "Mobile", path: home },
  ]));
});

afterEach(async () => {
  try {
    await client?.close();
  } finally {
    client = undefined;
    rmSync(home, { recursive: true, force: true });
  }
});

async function connect(name = app) {
  client = new Client({ name, version: "1.0.0" });
  await client.connect(new StdioClientTransport({ command: executable, args: ["mcp"], cwd: home, env }));
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = await client.request({ method: "tools/call", params: { name, arguments: args } }, CallToolResultSchema);
  const content = result.content[0];
  if (content?.type !== "text") throw new Error(`expected a text result from ${name}`);
  return { text: content.text, isError: result.isError };
}

async function data(client: Client, name: string, args?: Record<string, unknown>) {
  const response = await call(client, name, args);
  expect(response.isError ? response.text : false).toBe(false);
  return JSON.parse(response.text);
}

async function refuse(client: Client, name: string, args: Record<string, unknown>, reason: string) {
  const response = await call(client, name, args);
  expect(response.isError).toBe(true);
  expect(response.text).toContain(reason);
}

function saved(dir: string, files = readdirSync(dir).sort()) {
  return files.map(file => [file, readFileSync(join(dir, file))]);
}

test("discovers the ticket workflow and validates capture projects", async () => {
  const client = await connect();
  const { tools } = await client.listTools();
  expect(tools.map(tool => tool.name).sort()).toEqual(["capture", "list", "log_update", "show"]);
  for (const tool of tools) {
    expect(tool.description).toContain("one request on one ticket until it is closed");
    expect(tool.description).toContain("updates and corrections as new entries on that ticket");
    expect(tool.description).toContain("original request is never rewritten");
  }
  const project = tools.find(tool => tool.name === "capture")?.inputSchema.properties?.project;
  expect(project).toMatchObject({ enum: ["studio", "mobile"], description: expect.stringContaining("studio: North Studio; mobile: South Co") });
  await refuse(client, "capture", { ...request, project: "unregistered" }, "unknown project unregistered");
  expect(existsSync(join(home, "tickets"))).toBe(false);
});

test("captures once, reads saved evidence, and shares tickets with the CLI and dashboard", async () => {
  const client = await connect();
  expect(await data(client, "capture", { ...request, actor: "agent:spoofed" })).toEqual({ id: ticketId });
  const elora = new Elora(home);
  expect(elora.events(ticketId)).toEqual([expect.objectContaining({ type: "capture", actor: `agent:${app}`, to: "inbox" })]);

  const dir = join(home, "tickets", ticketId);
  writeFileSync(join(dir, "research-2.md"), "Superseded research.");
  writeFileSync(join(dir, "research-10.md"), "Current research.");
  writeFileSync(join(dir, "plan-1.md"), "Saved plan.");
  const ts = "2026-01-02T12:00:00Z";
  const sha = "a".repeat(40);
  appendFileSync(join(dir, "events.jsonl"), JSON.stringify({
    type: "step", ts, actor: "agent:builder", cwd: home, sha, check, exitCode: 7,
    stat: " invoice.ts | 3 +++\n 1 file changed\n", outputTail: "Unpublished check output.",
  }) + "\n");
  const beforeShow = saved(dir);
  const summary = { id: ticketId, title: request.title, status: "inbox", project: "studio" };
  const closed = elora.capture({ ...request, title: "Closed request" }, human);
  elora.move(closed.id, "done", {}, human);
  expect(await data(client, "list")).toEqual({ tickets: [summary] });
  expect((await data(client, "show", { ticket: closed.id })).ticket.status).toBe("done");
  expect(await data(client, "show", { ticket: 1 })).toEqual({
    ticket: expect.objectContaining(summary),
    request: `# Repair the invoice\n\nThe invoice total is off by one.\n`,
    artifacts: [{ name: "plan-1.md", body: "Saved plan." }, { name: "research-2.md" }, { name: "research-10.md", body: "Current research." }],
    steps: [{ ts, actor: "agent:builder", sha, result: "fail", files: 1 }],
    history: [expect.objectContaining({ type: "capture", actor: `agent:${app}`, to: "inbox" })],
  });
  expect(saved(dir)).toEqual(beforeShow);
  expect(existsSync(join(home, "check-ran"))).toBe(false);

  const cli = Bun.spawnSync([executable, "list"], { cwd: home, env });
  expect(cli.exitCode).toBe(0);
  expect(cli.stdout.toString()).toContain(ticketId);
  const server = serve(elora, 0);
  try {
    const response = await fetch(new URL("/api/tickets", server.url));
    expect(response.status).toBe(200);
    expect((await response.json()).tickets).toEqual([expect.objectContaining(summary)]);
  } finally {
    await server.stop(true);
  }
});

test("appends a correction and permits only eligible review and blocked moves", async () => {
  const client = await connect(HUMAN);
  expect(await data(client, "capture", request)).toEqual({ id: ticketId });
  const elora = new Elora(home);
  const dir = join(home, "tickets", ticketId);
  const original = readFileSync(join(dir, "request.md"));
  const correction = "Correction: the total is off by two.";
  const next = "Check the rounding rule";
  const log = { ticket: ticketId, message: correction, next, actor: "agent:spoofed" };
  await data(client, "log_update", log);
  expect(elora.get(ticketId).next).toBe(next);
  expect(elora.events(ticketId)).toEqual([
    expect.objectContaining({ type: "capture", actor: `agent:${HUMAN}` }),
    expect.objectContaining({ type: "log", actor: `agent:${HUMAN}`, message: correction }),
  ]);
  expect((await data(client, "show", { ticket: ticketId })).history).toContainEqual(
    expect.objectContaining({ type: "log", message: correction }),
  );

  async function refusedMove(status: string, reason: string) {
    const files = ["ticket.json", "events.jsonl"];
    const before = saved(dir, files);
    await refuse(client, "log_update", { ...log, status, next: "Must not be saved" }, reason);
    expect(saved(dir, files)).toEqual(before);
  }

  await refusedMove("review", "cannot move from inbox to review");
  await refusedMove("todo", "taking and closing tickets are human-only");
  await refusedMove("done", "taking and closing tickets are human-only");
  await refusedMove("unknown", "only move tickets to review or blocked");
  elora.move(ticketId, "todo", {}, human);
  await refusedMove("doing", "taking and closing tickets are human-only");
  elora.move(ticketId, "doing", {}, human);
  for (const [from, status] of [["doing", "review"], ["review", "blocked"]] as const) {
    const message = `Work moved to ${status}.`;
    expect(await data(client, "log_update", { ticket: ticketId, message, status })).toEqual({ id: ticketId, status });
    expect(elora.get(ticketId).status).toBe(status);
    expect(elora.events(ticketId).at(-1)).toMatchObject({ type: "move", from, to: status, message, actor: `agent:${HUMAN}` });
  }
  expect(readFileSync(join(dir, "request.md"))).toEqual(original);
});

test("without a usable app name the connector can read but cannot write", async () => {
  const elora = new Elora(home);
  const { id } = elora.capture(request, human);
  const dir = join(home, "tickets", id);
  const before = saved(dir);
  const client = await connect("  \t ");
  expect((await data(client, "list")).tickets).toEqual([expect.objectContaining({ id })]);
  await refuse(client, "capture", { ...request, actor: "agent:spoofed" }, "require a usable application name");
  await refuse(client, "log_update", { ticket: id, message: "Do not save", actor: "agent:spoofed" }, "require a usable application name");
  expect(elora.list().map(ticket => ticket.id)).toEqual([id]);
  expect(saved(dir)).toEqual(before);
});
