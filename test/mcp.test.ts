import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CallToolResultSchema, ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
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
let checkout: string;
let marker: string;
let env: Record<string, string>;
let client: Client | undefined;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "elora-mcp-"));
  env = { ELORA_HOME: home, ELORA_ACTOR: HUMAN, PATH: `${dirname(process.execPath)}:/usr/bin:/bin` };
  checkout = join(home, "studio");
  marker = join(home, "check-ran");
  const check = `touch "${marker}" && printf '%s\\n' 'Unpublished check output.'; exit 7`;
  mkdirSync(join(home, "registry"));
  mkdirSync(join(home, "kinds"));
  writeFileSync(join(home, "registry", "clients.json"), JSON.stringify([
    { id: "north", name: "North Studio", surface: null }, { id: "south", name: "South Co", surface: null },
  ]));
  writeFileSync(join(home, "registry", "projects.json"), JSON.stringify([
    { id: "studio", client: "north", name: "Studio", path: checkout, check },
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

function cli(...args: string[]) {
  const process = Bun.spawnSync([executable, ...args], { cwd: home, env, stdout: "pipe" });
  expect(process.exitCode).toBe(0);
  return process.stdout.toString();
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
  expect(await data(client, "list")).toEqual({ tickets: [] });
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
  mkdirSync(checkout);
  const gitEnv = { ...env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args: string[]) => {
    const proc = Bun.spawnSync(["git", ...args], { cwd: checkout, env: gitEnv });
    if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${proc.stderr.toString()}`);
    return proc.stdout.toString();
  };
  git("init", "-q", "--template=");
  writeFileSync(join(checkout, "invoice.ts"), "export const total = 42;\n");
  git("add", "invoice.ts");
  git("-c", "user.name=Elora Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "Invoice fixture");
  const sha = git("rev-parse", "HEAD").trim();
  expect(await elora.step(ticketId, sha, { actor: "agent:builder", cwd: home })).toBe(7);
  expect(existsSync(marker)).toBe(true);
  rmSync(marker);
  const ts = elora.events(ticketId).at(-1)?.ts;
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
  expect(existsSync(marker)).toBe(false);

  expect(cli("list")).toContain(ticketId);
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
  env.ELORA_ACTOR = "agent:unrelated-cli-actor";
  const client = await connect(HUMAN);
  const { id } = await data(client, "capture", request);
  expect(id).toBe(ticketId);
  const elora = new Elora(home);
  const dir = join(home, "tickets", ticketId);
  const original = readFileSync(join(dir, "request.md"));
  const correction = "Correction: the total is off by two.";
  const next = "Check the rounding rule";
  const log = { ticket: id, message: correction, next, actor: "agent:spoofed" };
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
  const review = { ticket: 1, message: "Ready for review.", status: "review", next: "Check the updated total" };
  expect(await data(client, "log_update", review)).toEqual({ id: ticketId, status: "review" });
  expect(elora.get(ticketId)).toMatchObject({ status: "review", next: review.next });
  expect(elora.events(ticketId).at(-1)).toMatchObject({
    type: "move", from: "doing", to: "review", message: review.message, actor: `agent:${HUMAN}`,
  });
  const blocked = { ticket: id, message: "Waiting for the invoice.", status: "blocked" };
  expect(await data(client, "log_update", blocked)).toEqual({ id: ticketId, status: "blocked" });
  expect(elora.get(ticketId).status).toBe("blocked");
  expect(elora.events(ticketId).at(-1)).toMatchObject({
    type: "move", from: "review", to: "blocked", message: blocked.message, actor: `agent:${HUMAN}`,
  });
  expect(readFileSync(join(dir, "request.md"))).toEqual(original);
});

test("shows run outcomes and user updates without local diagnostics", async () => {
  const elora = new Elora(home);
  const cwd = join(home, "private-working-directory");
  const actor = "agent:reviewer";
  const { id } = elora.capture(request, { actor, cwd });
  elora.log(id, "Saved update", {}, { actor, cwd });
  const ts = "2026-01-02T12:00:00Z";
  const diagnostic = "Private runtime diagnostic";
  const events = [
    { cwd, actor, ts, type: "run", message: diagnostic },
    { cwd, actor, ts, type: "run", from: "doing", to: "review", artifact: "plan-1.md" },
  ];
  appendFileSync(join(home, "tickets", id, "events.jsonl"), events.map(event => JSON.stringify(event) + "\n").join(""));

  const client = await connect();
  const response = await call(client, "show", { ticket: id });
  expect(response.isError ? response.text : false).toBe(false);
  expect(response.text).not.toContain(cwd);
  expect(response.text).not.toContain(diagnostic);
  expect(JSON.parse(response.text).history).toEqual([
    { ts: expect.any(String), actor, type: "capture", to: "inbox" },
    { ts: expect.any(String), actor, type: "log", message: "Saved update" },
    { ts, actor, type: "run", message: "Read-only run failed; no artifact was saved." },
    { ts, actor, type: "run", from: "doing", to: "review", artifact: "plan-1.md" },
  ]);
});

test("does not return storage diagnostics from discovery or tool calls", async () => {
  const { id } = new Elora(home).capture(request, human);
  const client = await connect();
  rmSync(join(home, "tickets", id, "ticket.json"));
  rmSync(join(home, "registry", "projects.json"));
  const [discoveryError, toolResponse] = await Promise.all([
    client.listTools().catch((error: unknown) => error),
    call(client, "show", { ticket: id }),
  ]);

  expect(discoveryError).toBeInstanceOf(McpError);
  expect(discoveryError).toMatchObject({ code: ErrorCode.InternalError });
  expect(String(discoveryError)).toContain("Could not list Elora tools");
  expect(String(discoveryError)).not.toContain(home);
  expect(toolResponse).toEqual({ isError: true, text: "Could not complete the Elora tool call." });
});

test("prints MCP-authored terminal controls as text without changing saved data", async () => {
  const client = await connect();
  const body = "First line\rstill first line\nSecond line.\u001b";
  const { id } = await data(client, "capture", { ...request, body });
  const message = "Correction\u009b.";
  const next = "Check\u0007 the total";
  await data(client, "log_update", { ticket: id, message, next });

  const dir = join(home, "tickets", id);
  const before = saved(dir);
  const list = cli("list");
  expect(list).toContain("Check\\x07 the total");
  const show = cli("show", id);
  expect(show).toContain("First line\\x0dstill first line\nSecond line.\\x1b");
  expect(show).toContain("Correction\\x9b.");
  expect(show).toContain("Check\\x07 the total");
  expect(list + show).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/u);
  expect(saved(dir)).toEqual(before);
  expect(readFileSync(join(dir, "request.md"), "utf8")).toBe(`# Repair the invoice\n\n${body}\n`);
  expect(new Elora(home).events(id).at(-1)?.message).toBe(message);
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
