import type { Server } from "bun";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFileSync, cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Elora, type Context, type Status } from "../src/elora.ts";
import { serve } from "../src/serve.ts";

const human: Context = { actor: "manuel", cwd: "/work" };
const pass = { sha: "a".repeat(40), exitCode: 0, stat: " source.txt | 3 +++\n 1 file changed\n" };
const fail = { sha: "b".repeat(40), exitCode: 7, stat: " notes.txt | 2 --\n 1 file changed\n" };
let home: string;
let elora: Elora;
let server: Server<undefined>;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "elora-serve-"));
  cpSync(join(import.meta.dir, "../registry"), join(home, "registry"), { recursive: true });
  cpSync(join(import.meta.dir, "../kinds"), join(home, "kinds"), { recursive: true });
  const registry = join(home, "registry/projects.json");
  const projects = JSON.parse(readFileSync(registry, "utf8"));
  for (const project of projects) project.path = join(home, "unavailable-checkout", project.id);
  writeFileSync(registry, JSON.stringify(projects));
  elora = new Elora(home);
  server = serve(elora, 0);
});

afterEach(async () => {
  await server.stop(true);
  rmSync(home, { recursive: true, force: true });
});

async function list(query = "") {
  const response = await fetch(new URL(`/api/tickets${query}`, server.url));
  expect(response.status).toBe(200);
  return response.json();
}

function appendStep(dir: string, evidence: typeof pass, ts: string) {
  appendFileSync(join(dir, "events.jsonl"), JSON.stringify({
    ...evidence, ts, type: "step", actor: "agent:test", cwd: join(home, "unavailable-checkout", "elora"),
    check: `touch "${join(home, "check-ran")}"`, outputTail: "private check output",
  }) + "\n");
}

function savedFiles(dir: string) {
  return readdirSync(dir).sort().map(name => [name, readFileSync(join(dir, name))]);
}

function reviewTicket() {
  const ticket = elora.capture({ project: "elora", title: "Ready for review", body: "", next: "Check notes" }, human);
  for (const status of ["todo", "doing", "review"] as const) elora.move(ticket.id, status, {}, human);
  return ticket.id;
}

function post(id: string, action: string, body: object) {
  return fetch(new URL(`/api/tickets/${id}/${action}`, server.url), {
    method: "POST",
    headers: { Origin: server.url.origin, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

test("lists ticket summaries and project IDs; combines project and Show Done filters", async () => {
  const open = elora.capture({ project: "elora", title: "Review notes", body: "", kind: "fix", next: "Read request" }, human);
  const elsewhere = elora.capture({ project: "factoria", title: "Review import", body: "" }, human);
  const done = elora.capture({ project: "elora", title: "Closed request", body: "" }, human);
  elora.move(done.id, "todo", {}, human);
  elora.move(done.id, "done", {}, human);

  const initial = await list();
  expect(initial.projects).toEqual(expect.arrayContaining(["elora", "factoria", "respond-io"]));
  expect(initial.projects.every((project: unknown) => typeof project === "string")).toBe(true);
  expect(initial.tickets).toEqual([
    { id: open.id, project: "elora", title: "Review notes", status: "inbox", kind: "fix", next: "Read request" },
    { id: elsewhere.id, project: "factoria", title: "Review import", status: "inbox", kind: null, next: null },
  ]);
  expect((await list("?project=elora")).tickets.map((ticket: { id: string }) => ticket.id)).toEqual([open.id]);
  expect((await list("?all=1")).tickets.map((ticket: { id: string }) => ticket.id)).toEqual([open.id, elsewhere.id, done.id]);
  expect((await list("?project=elora&all=1")).tickets.map((ticket: { id: string }) => ticket.id)).toEqual([open.id, done.id]);
});

test("reads only saved detail, including latest artifacts and steps in recorded order", async () => {
  const ticket = elora.capture({ project: "elora", title: "Review", body: "Keep <b>this text</b> literal." }, human);
  elora.log(ticket.id, "private event message", {}, human);
  const dir = join(home, "tickets", ticket.id);
  const artifacts = [{ name: "plan-1.md", body: "# Plan\n\nUse <b>literal text</b>." }, { name: "research-10.md", body: "# Research\n" }];
  for (const { name, body } of artifacts) writeFileSync(join(dir, name), body);
  writeFileSync(join(dir, "research-2.md"), "Old research");
  writeFileSync(join(dir, "notes.txt"), "Unrelated file");
  appendStep(dir, pass, "2026-01-02T12:00:00Z");
  appendStep(dir, fail, "2026-01-01T12:00:00Z");
  const before = savedFiles(dir);

  const url = new URL(`/api/tickets/${ticket.id}`, server.url);
  const response = await fetch(url);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    ticket,
    request: "# Review\n\nKeep <b>this text</b> literal.\n",
    artifacts,
    steps: [{ sha: pass.sha, result: "pass", stat: pass.stat }, { sha: fail.sha, result: "fail", stat: fail.stat }],
    allowedMoves: expect.arrayContaining(["todo", "done", "blocked"]),
  });
  expect(savedFiles(dir)).toEqual(before);
  expect(existsSync(join(home, "unavailable-checkout"))).toBe(false);
  expect(existsSync(join(home, "check-ran"))).toBe(false);
  expect((await fetch(new URL("/api/tickets/999-missing", server.url))).status).toBe(404);
  expect((await fetch(new URL(`${url.pathname}/notes.txt`, server.url))).status).toBe(404);
});

test("reads current tickets and steps without restarting the server or writing an empty home", async () => {
  expect((await list()).tickets).toEqual([]);
  expect((await fetch(new URL("/api/tickets/999-missing", server.url))).status).toBe(404);
  expect(existsSync(join(home, "tickets"))).toBe(false);
  const registry = join(home, "registry/projects.json");
  const projects = JSON.parse(readFileSync(registry, "utf8"));
  projects.push({ id: "new-project", name: "New project", client: "personal", path: join(home, "unavailable-checkout") });
  writeFileSync(registry, JSON.stringify(projects));
  const ticket = new Elora(home).capture({ project: "new-project", title: "New ticket", body: "Fresh request" }, human);
  const url = new URL(`/api/tickets/${ticket.id}`, server.url);
  const updatedList = await list();
  expect(updatedList.projects).toContain("new-project");
  expect(updatedList.tickets).toMatchObject([{ id: ticket.id, project: "new-project" }]);
  expect((await list("?project=new-project")).tickets).toMatchObject([{ id: ticket.id }]);
  expect((await (await fetch(url)).json()).steps).toEqual([]);
  appendStep(join(home, "tickets", ticket.id), pass, "2026-01-02T12:00:00Z");
  const updated = await fetch(url);
  expect(updated.headers.get("cache-control")).toBe("no-store");
  expect((await updated.json()).steps).toEqual([{ sha: pass.sha, result: "pass", stat: pass.stat }]);
});

test("lists only complete tickets while another capture is in progress", async () => {
  const saved = elora.capture({ project: "elora", title: "Saved ticket", body: "" }, human);
  // The child pauses when capture asks for the actor of its first history entry.
  const capture = Bun.spawn([process.execPath, "-e", `
    import { readFileSync } from "node:fs";
    import { Elora } from ${JSON.stringify(join(import.meta.dir, "../src/elora.ts"))};
    new Elora(process.env.ELORA_HOME).capture({ project: "elora", title: "New ticket", body: "New request" }, {
      cwd: "/work",
      get actor() {
        console.log("capture paused");
        readFileSync(0);
        return "manuel";
      },
    });
  `], { env: { ...process.env, ELORA_HOME: home }, stdin: "pipe", stdout: "pipe" });
  try {
    const paused = await capture.stdout.getReader().read();
    expect(paused.done).toBe(false);
    expect((await list()).tickets.map((ticket: { id: string }) => ticket.id)).toEqual([saved.id]);
  } finally {
    capture.stdin.end();
    await capture.exited;
  }
  expect(await capture.exited).toBe(0);
  const published = await list();
  expect(published.tickets.map((ticket: { title: string }) => ticket.title)).toEqual(["Saved ticket", "New ticket"]);
  const response = await fetch(new URL(`/api/tickets/${published.tickets[1].id}`, server.url));
  expect(response.status).toBe(200);
  expect((await response.json()).request).toBe("# New ticket\n\nNew request\n");
});

test("rejects foreign Hosts before serving the page or data, and rejects other routes and methods", async () => {
  const ticket = elora.capture({ project: "elora", title: "Private marker", body: "" }, human);
  const paths = ["/", "/api/tickets", `/api/tickets/${ticket.id}`];
  for (const path of paths) {
    const url = new URL(path, server.url);
    const response = await fetch(url, { headers: { Host: "outside.invalid", "X-Forwarded-Host": url.host } });
    expect(response.status).toBe(403);
    expect(await response.text()).not.toMatch(/Private marker|<html/);
  }
  const listUrl = new URL("/api/tickets", server.url);
  const page = await fetch(server.url);
  expect(page.status).toBe(200);
  expect(page.headers.get("content-type")).toMatch(/^text\/html/);
  await page.body?.cancel();
  const foreignOrigin = await fetch(listUrl, { headers: { Origin: "https://outside.invalid" } });
  expect(foreignOrigin.headers.get("access-control-allow-origin")).toBeNull();
  const write = await fetch(listUrl, { method: "POST" });
  expect(write.status).toBe(405);
  expect(await write.text()).not.toContain("Private marker");
  const unrelated = await fetch(new URL("/registry/projects.json", server.url));
  expect(unrelated.status).toBe(404);
  expect(await unrelated.text()).not.toContain("unavailable-checkout");
});

test("detail reports the human's allowed moves from every status", async () => {
  const { id } = elora.capture({ project: "elora", title: "Lifecycle", body: "" }, human);
  const expected: Record<Status, readonly Status[]> = {
    inbox: ["todo", "done", "blocked"],
    todo: ["doing", "done", "blocked"],
    doing: ["review", "blocked"],
    review: ["doing", "done", "blocked"],
    blocked: ["todo", "doing"],
    done: [],
  };
  const url = new URL(`/api/tickets/${id}`, server.url);
  for (const status of ["inbox", "todo", "doing", "review", "blocked", "todo", "done"] as const) {
    if (status !== "inbox") elora.move(id, status, {}, human);
    const response = await fetch(url);
    expect(response.status).toBe(200);
    expect(new Set((await response.json()).allowedMoves)).toEqual(new Set(expected[status]));
  }
});

test("approves a review ticket and attributes exactly one move to Manuel", async () => {
  const id = reviewTicket();
  const before = elora.events(id);

  const response = await post(id, "move", { status: "doing" });

  expect(response.ok).toBe(true);
  expect(elora.get(id).status).toBe("doing");
  expect(elora.events(id)).toEqual([...before, expect.objectContaining({
    type: "move", actor: "manuel", cwd: process.cwd(), from: "review", to: "doing",
  })]);
});

test("refuses a stale approval without changing the saved ticket or history", async () => {
  const id = reviewTicket();
  const detail = await fetch(new URL(`/api/tickets/${id}`, server.url));
  expect((await detail.json()).allowedMoves).toContain("doing");
  elora.move(id, "done", {}, human);
  const dir = join(home, "tickets", id);
  const before = savedFiles(dir);

  const response = await post(id, "move", { status: "doing" });

  expect(response.ok).toBe(false);
  expect(await response.json()).toEqual({ error: "cannot move from done to doing" });
  expect(savedFiles(dir)).toEqual(before);
});

test("logs a note on a Done ticket without changing its status or Next; rejects a blank note", async () => {
  const id = reviewTicket();
  const { status, next } = elora.move(id, "done", {}, human);
  const before = elora.events(id);
  const message = "Reviewed the handoff.";
  const response = await post(id, "log", { message });

  expect(response.ok).toBe(true);
  expect(elora.get(id)).toMatchObject({ status, next });
  expect(elora.events(id)).toEqual([...before, expect.objectContaining({
    type: "log", actor: "manuel", cwd: process.cwd(), message,
  })]);

  const dir = join(home, "tickets", id);
  const saved = savedFiles(dir);
  const blank = await post(id, "log", { message: " \n\t " });
  expect(blank.ok).toBe(false);
  expect(await blank.json()).toEqual({ error: "log message is empty" });
  expect(savedFiles(dir)).toEqual(saved);
});

test("rejects disallowed write requests before changing a ticket or its history", async () => {
  const id = reviewTicket();
  const dir = join(home, "tickets", id);
  const before = savedFiles(dir);
  const move = `/api/tickets/${id}/move`;
  const log = `/api/tickets/${id}/log`;
  const origin = server.url.origin;
  const media = { "Content-Type": "application/json" };
  const headers = { ...media, Origin: origin };
  const valid = '{"status":"doing"}';
  const cases = [
    { path: move, headers: { ...headers, Host: "outside.invalid" }, body: valid, status: 403 },
    { path: move, headers: { ...headers, Origin: "https://outside.invalid" }, body: valid, status: 403 },
    { path: move, headers: media, body: valid, status: 403 },
    { path: move, headers: { ...headers, "Content-Type": "text/plain" }, body: valid, status: 415 },
    { path: move, headers, body: '{"status":', status: 400 },
    { path: "/api/tickets//move", headers, body: valid, status: 405 },
    { path: `/api/tickets/${id.split("-")[0]}/move`, headers, body: valid, status: 404 },
    { path: "/api/tickets/999-missing/log", headers, body: '{"message":"A note"}', status: 404 },
    { path: move, headers, body: '{"status":"unknown"}', status: 400 },
    { path: move, headers, body: '{"status":"doing","actor":"agent:other"}', status: 400 },
    { path: move, headers, body: '{"status":"doing","context":{"actor":"agent:other"}}', status: 400 },
    { path: move, headers, body: '{"status":"doing","next":"Replace next"}', status: 400 },
    { path: log, headers, body: '{"message":"A note","cwd":"/elsewhere"}', status: 400 },
    { path: log, headers, body: '{"message":"A note","status":"done"}', status: 400 },
    { path: log, headers, body: '{"message":7}', status: 400 },
    { path: log, headers, body: '["A note"]', status: 400 },
  ] satisfies { path: string; headers: HeadersInit; body: string; status: number }[];
  for (const { path, headers, body, status } of cases) {
    const response = await fetch(new URL(path, server.url), { method: "POST", headers, body });
    expect(response.status).toBe(status);
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
    await response.body?.cancel();
    expect(savedFiles(dir)).toEqual(before);
  }
  expect((await fetch(new URL(move, server.url))).status).toBe(404);
  expect((await fetch(new URL(log, server.url), { method: "OPTIONS", headers })).status).toBe(405);
  expect(savedFiles(dir)).toEqual(before);
});
