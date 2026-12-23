import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Elora, Refused, type Context } from "../src/elora.ts";

const REPO = resolve(import.meta.dir, "..");
const human: Context = { actor: "manuel", cwd: "/work" };
const agent: Context = { actor: "agent:omp", cwd: "/work/repo" };

let home: string;
let elora: Elora;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "elora-"));
  cpSync(join(REPO, "registry"), join(home, "registry"), { recursive: true });
  cpSync(join(REPO, "kinds"), join(home, "kinds"), { recursive: true });
  elora = new Elora(home);
});

afterEach(() => rmSync(home, { recursive: true, force: true }));

const capture = (title = "Subir tarifas a respond", body = "Cliente pidió subir el archivo.") =>
  elora.capture({ project: "respond-io", title, body }, human);

describe("capture", () => {
  test("allocates sequential ids with a slug and starts in inbox", () => {
    const first = capture("Subir tarifas: ¡Ñandú 2027!");
    const second = capture("Otra cosa");
    expect(second.id).toBe("002-otra-cosa");
    const long = capture("Subir tabla de formas de pago permitidas para ventas en México");
    expect(first.id).toBe("001-subir-tarifas-nandu-2027");
    expect(long.id).toBe("003-subir-tabla-de-formas-de-pago-permitidas");
    expect(first.status).toBe("inbox");
    expect(elora.request("1")).toBe("# Subir tarifas: ¡Ñandú 2027!\n\nCliente pidió subir el archivo.\n");
    expect(elora.events("1")).toMatchObject([{ actor: "manuel", type: "capture", to: "inbox", cwd: "/work" }]);
  });

  test("refuses unknown projects and kinds", () => {
    expect(() => elora.capture({ project: "nope", title: "x", body: "" }, human)).toThrow(Refused);
    expect(() => elora.capture({ project: "respond-io", title: "x", body: "", kind: "implement" }, human)).toThrow(
      /unknown kind implement/,
    );
  });
});

describe("lifecycle", () => {
  test("human walks a ticket to done; each move is an event", () => {
    const { id } = capture();
    for (const to of ["todo", "doing", "review", "doing", "review", "done"] as const) elora.move(id, to, {}, human);
    expect(elora.get(id).status).toBe("done");
    expect(elora.events(id).filter((e) => e.type === "move").map((e) => `${e.from}>${e.to}`)).toEqual([
      "inbox>todo",
      "todo>doing",
      "doing>review",
      "review>doing",
      "doing>review",
      "review>done",
    ]);
  });

  test("refuses moves outside the transition table", () => {
    const { id } = capture();
    expect(() => elora.move(id, "review", {}, human)).toThrow(/cannot move from inbox to review/);
    expect(() => elora.move(id, "inbox", {}, human)).toThrow(/already inbox/);
    elora.move(id, "done", {}, human);
    expect(() => elora.move(id, "blocked", {}, human)).toThrow(/cannot move from done to blocked/);
  });

  test("blocked is reachable from any open status and returns to todo or doing", () => {
    const { id } = capture();
    elora.move(id, "blocked", {}, agent);
    expect(() => elora.move(id, "review", {}, human)).toThrow(Refused);
    elora.move(id, "doing", {}, human);
    expect(elora.get(id).status).toBe("doing");
  });

  test("agents cannot approve or close", () => {
    const { id } = capture();
    elora.move(id, "todo", {}, human);
    expect(() => elora.move(id, "doing", {}, agent)).toThrow(/agent:omp cannot move a ticket to doing/);
    elora.move(id, "doing", {}, human);
    elora.log(id, "Subí el archivo a respond.io", { status: "review", next: "Revisar en respond" }, agent);
    expect(() => elora.move(id, "doing", {}, agent)).toThrow(/only manuel approves/);
    expect(() => elora.move(id, "done", {}, agent)).toThrow(/only manuel approves/);
    expect(elora.get(id)).toMatchObject({ status: "review", next: "Revisar en respond" });
  });
});

describe("log", () => {
  test("records work done elsewhere without touching the request", () => {
    const { id } = capture();
    const request = elora.request(id);
    elora.log(id, "Cambié la tabla de tarifas", { next: "Validar con el cliente" }, agent);
    expect(elora.get(id)).toMatchObject({ status: "inbox", next: "Validar con el cliente" });
    expect(elora.events(id).at(-1)).toMatchObject({
      actor: "agent:omp",
      type: "log",
      message: "Cambié la tabla de tarifas",
      cwd: "/work/repo",
    });
    expect(elora.request(id)).toBe(request);
  });

  test("refuses an empty message and unknown tickets", () => {
    const { id } = capture();
    expect(() => elora.log(id, "  ", {}, human)).toThrow(/empty/);
    expect(() => elora.log("99", "x", {}, human)).toThrow(/no ticket 99/);
  });
});

test("list filters by status and project and hides done by default", () => {
  const a = capture("Uno");
  const b = capture("Dos");
  elora.capture({ project: "gnp-home", title: "Tres", body: "" }, human);
  elora.move(a.id, "done", {}, human);
  elora.move(b.id, "todo", {}, human);
  expect(elora.list().map((t) => t.title)).toEqual(["Dos", "Tres"]);
  expect(elora.list({ includeDone: true })).toHaveLength(3);
  expect(elora.list({ status: "done" }).map((t) => t.title)).toEqual(["Uno"]);
  expect(elora.list({ project: "respond-io" }).map((t) => t.title)).toEqual(["Dos"]);
});

describe("cli", () => {
  const cli = (args: string[], env: Record<string, string> = {}, stdin?: string) => {
    const proc = Bun.spawnSync(["bun", join(REPO, "bin/elora.ts"), ...args], {
      env: { ...process.env, ELORA_HOME: home, ELORA_ACTOR: "", ...env },
      stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin),
    });
    return { code: proc.exitCode, out: proc.stdout.toString(), err: proc.stderr.toString() };
  };

  test("captures from stdin, and agents are refused with exit 1", () => {
    const captured = cli(["capture", "respond-io", "Subir tarifas", "--body", "-"], {}, "Desde el correo.\n");
    expect(captured).toMatchObject({ code: 0, out: "001-subir-tarifas\n" });
    expect(readFileSync(join(home, "tickets/001-subir-tarifas/request.md"), "utf8")).toContain("Desde el correo.");
    expect(cli(["move", "1", "todo"]).code).toBe(0);
    const refused = cli(["move", "1", "doing"], { ELORA_ACTOR: "agent:omp" });
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("only manuel approves");
    expect(cli(["show", "1"]).out).toContain("manuel  move inbox→todo");
  });

  test("usage errors exit 2", () => {
    expect(cli(["move", "1"]).code).toBe(2);
    expect(cli(["list", "--status", "nope"]).code).toBe(2);
    expect(cli(["frobnicate"]).code).toBe(2);
  });
});
