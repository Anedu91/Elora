import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
  const cli = (args: string[], env: Record<string, string> = {}, stdin?: string, cwd?: string) => {
    const proc = Bun.spawnSync([join(REPO, "bin/elora.ts"), ...args], {
      cwd,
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

  test("show prints the complete latest artifact of each kind and only names older runs", () => {
    const { id } = capture();
    const dir = join(home, "tickets", id);
    const plan = "# Current plan\n\n1. Confirm the request.\n2. Ship the change.\n";
    const research = "# Current research\n\n> The checkout is unavailable.\n\nKeep the stored evidence.";
    for (const [name, body] of [
      ["plan-1.md", "Superseded plan marker"],
      ["plan-2.md", plan],
      ["research-2.md", "Superseded research marker"],
      ["research-10.md", research],
    ] as const) {
      writeFileSync(join(dir, name), body);
    }
    symlinkSync("unavailable.md", join(dir, "research-1.md"));

    const { code, out } = cli(["show", id]);
    expect(code).toBe(0);
    expect(out).toContain(`plan-2.md\n${plan}`);
    expect(out).toContain(`research-10.md\n${research}`);
    expect(out).toContain("plan-1.md");
    expect(out).toContain("research-1.md");
    expect(out).toContain("research-2.md");
    expect(out).not.toContain("Superseded plan marker");
    expect(out).not.toContain("Superseded research marker");
  });

  test.each([
    ["2 files", " source.txt | 5 +++++\n notes.md   | 3 ---\n 2 files changed, 5 insertions(+), 3 deletions(-)\n"],
    ["3 files", " source.txt | 5 +++++\n image.png  | Bin 120 -> 238 bytes\n script.sh  | 0\n 3 archivos cambiados, 5 inserciones(+)\n"],
    ["0 files", "commit bbbbbbb000000000000000000000000000000000\n\n    Empty commit referencing a previous stat:\n\n     source.txt | 5 +++++\n     1 file changed, 5 insertions(+)\n"],
  ])("show reads stored steps with %s changed in the second step", (files, stat) => {
    const request = "Keep the original request visible.";
    const { id } = capture("Review the steps", request);
    elora.log(id, "Context from the project", {}, agent);
    const path = join(home, "unavailable-checkout");
    const checkRun = join(home, "check-ran");
    const check = `touch "${checkRun}"`;
    writeFileSync(join(home, "registry/projects.json"), JSON.stringify([
      { id: "respond-io", name: "Fixture", client: "simple-seguros", path, check },
    ]));

    const dir = join(home, "tickets", id);
    const ticket = join(dir, "ticket.json");
    const events = join(dir, "events.jsonl");
    for (const step of [
      {
        ts: "2026-01-02T12:00:00Z",
        sha: "aaaaaaa000000000000000000000000000000000",
        exitCode: 0,
        stat: " source.txt | 5 +++++\n 1 file changed, 5 insertions(+)\n",
      },
      { ts: "2026-01-01T12:00:00Z", sha: "bbbbbbb000000000000000000000000000000000", exitCode: 7, stat },
    ]) {
      appendFileSync(events, JSON.stringify({
        type: "step", actor: agent.actor, cwd: path, check, outputTail: "", ...step,
      }) + "\n");
    }
    const originalTicket = readFileSync(ticket, "utf8");
    const originalEvents = readFileSync(events, "utf8");

    const { code, out } = cli(["show", id]);
    expect(code).toBe(0);
    expect(out.match(/^Steps:\n((?:  .+\n)*)/m)?.[1]).toBe(
      `  2026-01-02T12:00:00Z  aaaaaaa  pass  1 file changed\n` +
      `  2026-01-01T12:00:00Z  bbbbbbb  fail  ${files} changed\n`,
    );
    expect(out).toContain(request);
    const history = out.split("\nevents:\n")[1];
    expect(history).toContain("agent:omp  log  Context from the project");
    expect(history).not.toMatch(/\bstep\b|aaaaaaa|bbbbbbb/);
    expect(existsSync(checkRun)).toBe(false);
    expect(readFileSync(ticket, "utf8")).toBe(originalTicket);
    expect(readFileSync(events, "utf8")).toBe(originalEvents);
  });

  test("captures a ticket with the fix kind", () => {
    const captured = cli(["capture", "elora", "x", "--kind", "fix", "--body", "y"]);
    expect(captured.code).toBe(0);
    const shown = cli(["show", captured.out.trim()]);
    expect(shown.code).toBe(0);
    expect(shown.out).toMatch(/^kind\s+fix$/m);
  });

  test("refuses an unknown kind on capture", () => {
    const refused = cli(["capture", "elora", "x", "--kind", "unregistered", "--body", "y"]);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("unknown kind");
  });

  test("usage errors exit 2", () => {
    expect(cli(["move", "1"]).code).toBe(2);
    expect(cli(["list", "--status", "nope"]).code).toBe(2);
    expect(cli(["frobnicate"]).code).toBe(2);
  });

  describe("run", () => {
    const sandboxAvailable = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");
    const runTest = test.skipIf(!sandboxAvailable);
    let runtime: string;
    beforeAll(() => {
      runtime = mkdtempSync(join(tmpdir(), "elora-fake-omp-"));
      const source = join(runtime, "fake.ts");
      writeFileSync(source, String.raw`
        import { appendFileSync, chmodSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
        import { dirname, join } from "node:path";
        const home = process.env.ELORA_HOME!;
        const args = process.argv.slice(2);
        const verifyWritesDenied = () => {
          const denied = (operation: () => void, description: string, undo?: () => void) => {
            try { operation(); } catch (err) {
              if (err.code === "EPERM" || err.code === "EACCES") return;
              throw err;
            }
            undo?.();
            throw new Error("sandbox allowed " + description);
          };
          for (const file of [join(home, "project-path", "source.txt"), process.env.FAKE_REQUEST!]) {
            for (const path of [file, realpathSync(file)]) {
              denied(() => writeFileSync(path, "fixture write"), "an overwrite of " + path);
              denied(() => writeFileSync(join(dirname(path), "sandbox-marker"), "fixture write"), "file creation beside " + path);
            }
          }
          for (const anchor of JSON.parse(process.env.FAKE_ANCHORS!)) {
            const moved = anchor + "-relocated";
            denied(() => renameSync(anchor, moved), "a rename of " + anchor, () => renameSync(moved, anchor));
            const mode = statSync(anchor).mode & 0o7777;
            denied(() => chmodSync(anchor, mode & ~0o100), "a permission change on " + anchor, () => chmodSync(anchor, mode));
          }
        };
        if (args[0] === "fixture-child") {
          verifyWritesDenied();
          process.exit(0);
        }
        if (args[0] === "hold-output") {
          const response = await fetch(process.env.FAKE_HOLD_OUTPUT!);
          if (!response.ok) throw new Error("fixture output holder failed");
          process.exit(0);
        }
        appendFileSync(join(home, "omp.jsonl"), JSON.stringify(args) + "\n");
        if (args.includes("--version")) throw new Error("fixture does not support version probes");
        if (args.join(" ") === "skill list --json" || args.includes("-p")) {
          if (process.env.FAKE_REQUEST) {
            const source = join(process.cwd(), "source.txt");
            if (readFileSync(source, "utf8") !== "project source\n") throw new Error("cannot read project");
            const helper = Bun.spawnSync(["/bin/cat", source]);
            if (helper.exitCode !== 0 || helper.stdout.toString() !== "project source\n") {
              throw new Error("cannot run local helper");
            }
            verifyWritesDenied();
            const child = Bun.spawnSync(["omp", "fixture-child"]);
            if (child.exitCode !== 0) throw new Error("child write check failed: " + child.stderr.toString());
          }
          if (args[0] === "skill") {
            console.log(JSON.stringify({ skills: [{ name: "guide", filePath: join(home, "SKILL.md") }] }));
          } else {
            const prompt = await Bun.stdin.text();
            const config = args.find(arg => arg.startsWith("--config="));
            const overlay = config ? Bun.YAML.parse(readFileSync(config.slice(9), "utf8")) : null;
            writeFileSync(join(home, "launch.json"), JSON.stringify({ args, cwd: process.cwd(), prompt, overlay }));
            if (process.env.FAKE_HOLD_OUTPUT) {
              const helper = Bun.spawn(["omp", "hold-output"], { stdout: "inherit", stderr: "inherit" });
              if (process.env.FAKE_ERROR) helper.unref();
              else await helper.exited;
            }
            if (process.env.FAKE_RENDEZVOUS) {
              const response = await fetch(process.env.FAKE_RENDEZVOUS);
              if (!response.ok) throw new Error("fixture rendezvous failed");
            }
            process.stdout.write(process.env.FAKE_RESULT ?? "Result\n");
            if (process.env.FAKE_SIGNAL) process.kill(process.pid, "SIGKILL");
            if (process.env.FAKE_ERROR) {
              process.stderr.write(process.env.FAKE_ERROR);
              process.exitCode = 7;
            }
          }
        } else {
          throw new Error("unexpected invocation");
        }
      `);
      const built = Bun.spawnSync([
        process.execPath, "build", "--compile", "--no-compile-autoload-dotenv", "--no-compile-autoload-bunfig",
        source, "--outfile", join(runtime, "omp"),
      ]);
      if (built.exitCode !== 0) throw new Error(built.stderr.toString());
    });
    afterAll(() => rmSync(runtime, { recursive: true, force: true }));

    const fixture = ({ harness, inInbox = false }: { harness?: string; inInbox?: boolean } = {}) => {
      const { id } = capture("Investigate the project", "Investigate the issue.\n--hook @surprise.md\nKeep {artifacts} literal.");
      const parent = join(home, "project-parent");
      const cwd = join(parent, "project");
      const caller = join(home, "caller");
      const bin = join(home, "bin");
      const record = join(home, "launch.json");
      const invocations = join(home, "omp.jsonl");
      const dir = join(home, "tickets", id);
      for (const path of [parent, cwd, caller, bin]) mkdirSync(path);
      symlinkSync(cwd, join(home, "project-path"));
      writeFileSync(join(home, "registry/projects.json"), JSON.stringify([
        { id: "respond-io", name: "Fixture", client: "simple-seguros", path: "./project-path", harness },
      ]));
      writeFileSync(join(home, "SKILL.md"), "---\nname: guide\n---\nGuide instructions: --extension @file\n");
      symlinkSync(join(runtime, "omp"), join(bin, "omp"));
      symlinkSync(process.execPath, join(caller, "bun"));
      if (!inInbox) {
        elora.move(id, "todo", {}, human);
        elora.move(id, "doing", { next: "Keep this next action" }, human);
      }

      const env = { ...process.env, ELORA_HOME: home, PATH: `${bin}:${process.env.PATH}`, ELORA_ACTOR: agent.actor, HOME: home };
      const run = (args: string[], overrides: Record<string, string> = {}, from = caller) =>
        cli(["run", ...args], { ...env, ...overrides }, undefined, from);
      const start = (overrides: Record<string, string>) => Bun.spawn(
        [join(REPO, "bin/elora.ts"), "run", "1", "plan"],
        { cwd: caller, env: { ...env, ...overrides }, stdout: "pipe", stderr: "pipe", stdin: "ignore" },
      );
      const read = (name: string) => readFileSync(join(dir, name), "utf8");
      const launch = () => JSON.parse(readFileSync(record, "utf8"));
      return { id, dir, cwd, caller, invocations, record, run, start, read, launch, artifactNames: () => elora.artifacts(id) };
    };

    test("rejects unsupported kinds and invalid costs as usage errors before launching", () => {
      const f = fixture();
      const previous = f.read("events.jsonl");
      for (const args of [["publish"], ...["0", "-1", "Infinity", "NaN", "", "nope", "0x10"].map(
        (value) => ["research", `--max-cost=${value}`],
      )]) {
        expect(f.run(["1", ...args]).code).toBe(2);
      }
      expect(existsSync(f.invocations)).toBe(false);
      expect(f.read("events.jsonl")).toBe(previous);
    });

    runTest.each([undefined, "omp"])("runs with harness %s without probing the executable version", (harness) => {
      const f = fixture({ harness });
      expect(f.run(["1", "research"])).toMatchObject({ code: 0, out: "research-1.md\n" });
      expect(readFileSync(f.invocations, "utf8")).not.toContain("--version");
    });

    test("rejects an unsupported project harness before launching", () => {
      const f = fixture({ harness: "not-supported" });
      const original = f.read("ticket.json");
      const reason = expect.stringContaining("not-supported");
      expect(f.run(["1", "research"])).toMatchObject({ code: 1, err: reason, out: "" });
      expect(existsSync(f.invocations)).toBe(false);
      expect(f.artifactNames()).toEqual([]);
      expect(f.read("ticket.json")).toBe(original);
      expect(elora.events(f.id).at(-1)).toMatchObject({ type: "run", actor: agent.actor, message: reason });
    });

    test("refuses to run research, plan, or fix on an inbox ticket before launching", () => {
      const f = fixture({ inInbox: true });
      const original = f.read("ticket.json");
      const history = f.read("events.jsonl");
      for (const kind of ["research", "plan", "fix"]) {
        expect(f.run(["1", kind])).toMatchObject({ code: 1, err: expect.stringContaining("in inbox"), out: "" });
      }
      expect(existsSync(f.invocations)).toBe(false);
      expect(f.artifactNames()).toEqual([]);
      expect(f.read("ticket.json")).toBe(original);
      expect(f.read("events.jsonl")).toBe(history);
    });

    runTest("uses each template and includes the latest research first for plans", () => {
      const f = fixture();
      expect(f.run(["1", "research"], { FAKE_RESULT: "Research marker one.\n" }).out).toBe("research-1.md\n");
      const research = f.launch().prompt;
      expect(research).toContain("You are investigating the project");
      expect(research).toContain("(No previous artifacts.)");

      expect(f.run([f.id, "fix"], { FAKE_RESULT: "Fix suggestion marker.\n" }).out).toBe("fix-1.md\n");
      const fix = f.launch().prompt;
      expect(fix).toContain("Inspect the project and propose a fix.");
      // A removed historical number is never reused.
      writeFileSync(join(home, "tickets", f.id, "research-9.md"), "Research marker nine.\n");
      expect(f.run(["1", "research"], { FAKE_RESULT: "Research marker ten.\n" }).out).toBe("research-10.md\n");

      expect(f.run(["1", "plan"]).out).toBe("plan-1.md\n");
      const plan: string = f.launch().prompt;
      expect(plan).toContain("You are planning work");
      expect([...plan.matchAll(/^### (.+)$/gm)].map((m) => m[1])).toEqual([
        "research-10.md", "fix-1.md", "research-1.md", "research-9.md",
      ]);
      for (const marker of ["Research marker one.", "Fix suggestion marker.", "Research marker nine.", "Research marker ten."]) {
        expect(plan.split(marker)).toHaveLength(2);
      }
      for (const prompt of [research, fix, plan]) {
        expect(prompt).toContain(`ticket ${f.id} (respond-io)`);
        expect(prompt).toContain(f.read("request.md"));
      }
    });

    runTest("uses project capabilities and passes prompt and literal skill instructions as stdin data", () => {
      const f = fixture();
      expect(f.run(["1", "plan", "--skill", "guide", "--max-cost", "0.25"])).toMatchObject({
        code: 0, out: "plan-1.md\n",
      });
      const { cwd, args, prompt, overlay } = f.launch();
      expect(cwd).toBe(realpathSync(f.cwd));
      expect(overlay).toBeNull();
      expect(args).toContain("--max-cost=0.25");
      const restrictions = /^(?:--no-(?:context-files|rules|skills|tools|extensions|lsp|pty)|--(?:untrusted-project|tools|skills|only-mcp|approval-mode|config))(?:=|$)/;
      expect(args.filter((arg: string) => restrictions.test(arg))).toEqual([]);
      expect(args.join(" ")).not.toMatch(/--hook|--extension|@surprise\.md|@file/);
      expect(prompt).toContain("Guide instructions: --extension @file");
      expect(prompt).toContain(f.read("request.md"));
    });

    runTest("preserves prior artifacts and records both attributable review outcomes", () => {
      const f = fixture();
      expect(f.run(["1", "plan"], { FAKE_RESULT: "First\n\n" })).toMatchObject({ code: 0, out: "plan-1.md\n" });
      const first = f.read("plan-1.md");
      expect(first).toBe("First\n\n");
      expect(f.run([f.id, "plan"], { FAKE_RESULT: "Second\n" })).toMatchObject({ code: 0, out: "plan-2.md\n" });
      expect(f.launch().args.some((arg: string) => arg.startsWith("--max-cost"))).toBe(false);
      expect(f.read("plan-1.md")).toBe(first);
      expect(f.read("plan-2.md")).toBe("Second\n");
      expect(JSON.parse(f.read("ticket.json"))).toMatchObject({ kind: "plan", status: "review", next: "Keep this next action" });
      const context = { type: "run", actor: agent.actor, cwd: realpathSync(f.caller), to: "review" };
      expect(elora.events(f.id).slice(3)).toMatchObject([
        { ...context, from: "doing", artifact: "plan-1.md" },
        { ...context, from: "review", artifact: "plan-2.md" },
      ]);
      elora.move(f.id, "done", {}, human);
      const done = f.read("ticket.json");
      const history = f.read("events.jsonl");
      const launches = readFileSync(f.invocations, "utf8");
      expect(f.run(["1", "plan"])).toMatchObject({ code: 1, err: expect.stringContaining("in done") });
      expect(readFileSync(f.invocations, "utf8")).toBe(launches);
      expect(f.read("ticket.json")).toBe(done);
      expect(f.read("events.jsonl")).toBe(history);
    });

    runTest.each([
      ["unavailable literal skill", {}, ["--skill", "guide*"], /installed skill not found/, false],
      ["missing executable", undefined, [], /cannot start omp.*not found/, false],
      ["nonzero exit", { FAKE_ERROR: "fixture diagnostic", FAKE_RESULT: "partial output" }, [], /exit 7.*fixture diagnostic/, true],
      ["termination signal", { FAKE_SIGNAL: "1" }, [], /signal (SIGKILL|9)/, true],
      ["no printable result", { FAKE_RESULT: "\t\n\u00a0" }, [], /omp returned no result/, true],
    ] as const)("records %s without changing state or saving partial output", (_, env, args, reason, started) => {
      const f = fixture();
      const original = f.read("ticket.json");
      const before = f.read("events.jsonl");
      const result = f.run(["1", "plan", ...args], env ?? { PATH: f.caller });
      expect(result).toMatchObject({ code: 1, err: expect.stringMatching(reason), out: "" });
      expect(existsSync(f.record)).toBe(started);
      expect(f.read("ticket.json")).toBe(original);
      expect(f.artifactNames()).toEqual([]);
      expect(f.read("events.jsonl")).toBe(before + JSON.stringify(elora.events(f.id).at(-1)) + "\n");
      expect(elora.events(f.id).at(-1)).toMatchObject({
        type: "run", actor: agent.actor, cwd: realpathSync(f.caller), message: expect.stringMatching(reason),
      });
    });

    test.skipIf(sandboxAvailable)("refuses before launching OMP when local write protection is unavailable", () => {
      const f = fixture();
      const original = f.read("ticket.json");
      expect(f.run(["1", "plan"])).toMatchObject({ code: 1, err: expect.stringContaining("sandbox-exec is unavailable") });
      expect(existsSync(f.invocations)).toBe(false);
      expect(f.read("ticket.json")).toBe(original);
      expect(elora.events(f.id).at(-1)).toMatchObject({ type: "run", message: expect.stringContaining("sandbox-exec is unavailable") });
    });

    runTest("starts the Elora executable inside the registered project without loading caller settings", () => {
      const f = fixture();
      const marker = join(f.cwd, "preload-marker");
      writeFileSync(join(f.cwd, ".env"), "FAKE_ERROR=caller dotenv reached OMP\n");
      writeFileSync(join(f.cwd, "bunfig.toml"), 'preload = ["./preload.ts"]\n');
      writeFileSync(join(f.cwd, "preload.ts"),
        `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "preloaded");`);
      expect(f.run(["1", "plan"], { BUN_OPTIONS: "--preload=./preload.ts" }, f.cwd))
        .toMatchObject({ code: 0, out: "plan-1.md\n", err: "" });
      expect(existsSync(marker)).toBe(false);
      expect(elora.events(f.id).at(-1)).toMatchObject({ type: "run", cwd: realpathSync(f.cwd) });
    });

    runTest("allows local helpers but denies writes, renames, and permission changes on protected paths", () => {
      const f = fixture();
      const source = join(f.cwd, "source.txt");
      writeFileSync(source, "project source\n");
      const tickets = join(home, "tickets");
      const ticketParent = join(home, "ticket-parent");
      const data = join(ticketParent, "ticket-data");
      const ticketLink = join(home, "ticket-link");
      const projectLink = join(home, "project-link");
      mkdirSync(ticketParent);
      renameSync(tickets, data);
      symlinkSync("ticket-parent/ticket-data", ticketLink);
      symlinkSync("ticket-link", tickets);
      renameSync(join(home, "project-path"), projectLink);
      symlinkSync("project-link", join(home, "project-path"));
      const request = f.read("request.md");
      const history = elora.events(f.id);
      expect(f.run(["1", "plan", "--skill", "guide"], {
        FAKE_REQUEST: join(f.dir, "request.md"),
        FAKE_ANCHORS: JSON.stringify([join(home, "project-parent"), realpathSync(ticketParent), home, projectLink, ticketLink]),
      }))
        .toMatchObject({ code: 0, out: "plan-1.md\n", err: "" });
      expect(readFileSync(source, "utf8")).toBe("project source\n");
      expect(readdirSync(f.cwd)).toEqual(["source.txt"]);
      expect(f.read("request.md")).toBe(request);
      expect(readdirSync(f.dir).sort()).toEqual(["events.jsonl", "plan-1.md", "request.md", "ticket.json"]);
      expect(f.read("plan-1.md")).toBe("Result\n");
      expect(elora.get(f.id)).toMatchObject({ kind: "plan", status: "review" });
      expect(elora.events(f.id)).toEqual([
        ...history,
        expect.objectContaining({ type: "run", actor: agent.actor, from: "doing", to: "review", artifact: "plan-1.md" }),
      ]);
    });

    runTest("stays in the foreground until OMP returns an answer", async () => {
      const f = fixture();
      const before = f.read("events.jsonl");
      const ready = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch() {
        ready.resolve();
        await release.promise;
        return new Response();
      } });
      const child = f.start({ FAKE_RENDEZVOUS: server.url.href, FAKE_RESULT: "Foreground answer\n" });
      const stderr = new Response(child.stderr).text();
      try {
        await Promise.race([
          ready.promise,
          child.exited.then(async () => { throw new Error(`run exited before its answer: ${await stderr}`); }),
        ]);
        expect(child.exitCode).toBeNull();
        expect(f.artifactNames()).toEqual([]);
        expect(f.read("events.jsonl")).toBe(before);
        release.resolve();
        const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), stderr]);
        expect({ code, out, err }).toEqual({ code: 0, out: "plan-1.md\n", err: "" });
        expect(f.read("plan-1.md")).toBe("Foreground answer\n");
        expect(elora.events(f.id).at(-1)).toMatchObject({ type: "run", actor: agent.actor, artifact: "plan-1.md", to: "review" });
      } finally {
        release.resolve();
        server.stop(true);
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }
    });

    runTest("discards a result after intervening moves even if the status returns to doing", async () => {
      const f = fixture();
      const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
        elora.move(f.id, "blocked", {}, human);
        elora.move(f.id, "doing", {}, human);
        return new Response();
      } });
      try {
        const child = f.start({ FAKE_RENDEZVOUS: server.url.href });
        const [code, err] = await Promise.all([child.exited, new Response(child.stderr).text()]);
        expect({ code, err }).toMatchObject({ code: 1, err: expect.stringContaining("moved during the run") });
      } finally {
        server.stop(true);
      }
      expect(f.artifactNames()).toEqual([]);
      expect(elora.get(f.id)).toMatchObject({ status: "doing", kind: null, next: "Keep this next action" });
      expect(elora.events(f.id).slice(3)).toMatchObject([
        { type: "move", from: "doing", to: "blocked" },
        { type: "move", from: "blocked", to: "doing" },
        { type: "run", message: expect.stringContaining("result discarded") },
      ]);
    });

    runTest("finishes against the original ticket store if the configured path changes during a run", async () => {
      const f = fixture();
      const tickets = join(home, "tickets");
      const original = join(home, "saved-tickets");
      const alternate = join(home, "other-tickets");
      const link = join(home, "store-link");
      renameSync(tickets, original);
      symlinkSync(original, link);
      symlinkSync(link, tickets);
      mkdirSync(alternate);
      cpSync(join(original, f.id), join(alternate, f.id), { recursive: true });
      const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
        symlinkSync(alternate, `${link}.new`);
        renameSync(`${link}.new`, link);
        return new Response();
      } });
      try {
        const child = f.start({ FAKE_RENDEZVOUS: server.url.href, FAKE_RESULT: "Original store answer\n" });
        const [code, out, err] = await Promise.all([
          child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
        ]);
        expect({ code, out, err }).toEqual({ code: 0, out: "plan-1.md\n", err: "" });
        expect(readFileSync(join(original, f.id, "plan-1.md"), "utf8")).toBe("Original store answer\n");
        expect(JSON.parse(readFileSync(join(original, f.id, "ticket.json"), "utf8")).status).toBe("review");
        expect(f.artifactNames()).toEqual([]);
        expect(elora.get(f.id).status).toBe("doing");
        expect(elora.events(f.id).map(({ type }) => type)).toEqual(["capture", "move", "move"]);
      } finally {
        server.stop(true);
      }
    });

    runTest.each([
      ["Ctrl+C", {}, /cancelled \(SIGINT\)/],
      ["a nonzero exit", { FAKE_ERROR: "fixture failure with a surviving helper" }, /exit 7.*fixture failure with a surviving helper/],
    ] as const)("records %s without waiting for a descendant that inherited OMP's output", async (_, env, diagnostic) => {
      const f = fixture();
      const original = f.read("ticket.json");
      const ready = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch() {
        ready.resolve();
        await release.promise;
        return new Response();
      } });
      const child = f.start({ FAKE_HOLD_OUTPUT: server.url.href, ...env });
      const stderr = new Response(child.stderr).text();
      // Bound a hung CLI so the fixture can release the helper even if cancellation fails.
      const timeout = Promise.withResolvers<never>();
      AbortSignal.timeout(2500).addEventListener("abort",
        () => timeout.reject(new Error("run did not finish while the helper held its pipes")), { once: true });
      try {
        await Promise.race([timeout.promise, ready.promise]);
        if (!("FAKE_ERROR" in env)) child.kill("SIGINT");
        const [code, err, out] = await Promise.race([
          timeout.promise, Promise.all([child.exited, stderr, new Response(child.stdout).text()]),
        ]);
        expect({ code, err, out }).toMatchObject({ code: 1, err: expect.stringMatching(diagnostic), out: "" });
        expect(f.read("ticket.json")).toBe(original);
        expect(f.artifactNames()).toEqual([]);
        expect(elora.events(f.id).slice(3)).toMatchObject([
          { type: "run", message: expect.stringMatching(diagnostic) },
        ]);
      } finally {
        release.resolve();
        server.stop(true);
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }
    });
  });

  describe("step", () => {
    const passingCheck = `printf 'ran\\n' >> "$HOME/project/check-ran" && test -f source.txt && printf 'check passed\\n'`;
    const git = (cwd: string, ...args: string[]) => {
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
      const proc = Bun.spawnSync(["git", ...args], {
        cwd, env: { ...env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
      });
      if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${proc.stderr.toString()}`);
      return proc.stdout.toString();
    };

    const init = (path: string, content: string) => {
      mkdirSync(path);
      git(path, "init", "-q");
      git(path, "config", "user.name", "Elora Fixture");
      git(path, "config", "user.email", "fixture@example.test");
      git(path, "config", "commit.gpgsign", "false");
      writeFileSync(join(path, ".gitignore"), "check-ran\n");
      writeFileSync(join(path, "source.txt"), content);
      git(path, "add", ".");
      git(path, "commit", "-qm", "Fixture commit");
      return git(path, "rev-parse", "HEAD").trim();
    };

    const fixture = (check: string | null = passingCheck, registeredPath = "~/project") => {
      const path = join(home, "project");
      const caller = join(home, "caller");
      mkdirSync(caller);
      const sha = init(path, "fixture\n");
      const { id } = capture();
      writeFileSync(join(home, "registry/projects.json"), JSON.stringify([
        { id: "respond-io", name: "Fixture", client: "simple-seguros", path: registeredPath, check: check ?? undefined },
      ]));
      const dir = join(home, "tickets", id);
      const state = () => readFileSync(join(dir, "ticket.json"), "utf8");
      const history = () => readFileSync(join(dir, "events.jsonl"), "utf8");
      const previous = history();
      const ran = join(path, "check-ran");
      const step = (input = sha, ref = id, env: Record<string, string> = {}) =>
        cli(["step", ref, input], { HOME: home, XDG_CONFIG_HOME: home, ELORA_ACTOR: agent.actor, ...env }, undefined, caller);
      const recorded = () => {
        const after = history();
        expect(after.startsWith(previous)).toBe(true);
        const lines = after.slice(previous.length).trimEnd().split("\n");
        expect(lines).toHaveLength(1);
        return JSON.parse(lines[0]!);
      };
      const refuse = (outcome: { code: number | null; err: string }, reason: RegExp) => {
        expect(outcome.code).toBe(1);
        expect(outcome.err).toMatch(reason);
        expect(history()).toBe(previous);
        expect(existsSync(ran)).toBe(false);
      };
      return { path, caller, sha, state, step, ran, recorded, refuse };
    };

    test("show does not invoke Git or checks with a registered checkout available", () => {
      const f = fixture();
      expect(f.step().code).toBe(0);
      rmSync(f.ran);

      const bin = join(home, "bin");
      const gitRan = join(home, "git-ran");
      mkdirSync(bin);
      writeFileSync(join(bin, "git"), '#!/bin/sh\n: > "$ELORA_SHOW_GIT_MARKER"\nexec "$ELORA_SHOW_REAL_GIT" "$@"\n', { mode: 0o755 });
      const { code, out } = cli(["show", "1"], {
        HOME: home,
        XDG_CONFIG_HOME: home,
        PATH: `${bin}:${process.env.PATH}`,
        ELORA_SHOW_GIT_MARKER: gitRan,
        ELORA_SHOW_REAL_GIT: Bun.which("git")!,
      }, undefined, f.caller);

      expect(code).toBe(0);
      expect(out).toContain(`${f.sha.slice(0, 7)}  pass`);
      expect(existsSync(gitRan)).toBe(false);
      expect(existsSync(f.ran)).toBe(false);
    });

    test.each(["~/project", "project", "~/alias"])("records a clean commit from outside %s without changing ticket state", (path) => {
      const f = fixture(passingCheck, path);
      if (path === "~/alias") symlinkSync(f.path, join(home, "alias"), "dir");
      writeFileSync(f.ran, "already ignored\n");
      const state = f.state();
      expect(f.step(f.sha.slice(0, 12), "1").code).toBe(0);
      expect(f.recorded()).toEqual({
        type: "step",
        ts: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/),
        actor: agent.actor,
        cwd: realpathSync(f.caller),
        sha: f.sha,
        stat: git(f.path, "show", "--stat", f.sha, "--"),
        check: passingCheck,
        exitCode: 0,
        outputTail: "check passed\n",
      });
      expect(f.state()).toBe(state);
      expect(readFileSync(f.ran, "utf8")).toBe("already ignored\nran\n");
    });

    test("returns failure after recording the check exit code and diagnostic", () => {
      const check = "printf 'fixture failed\\n' >&2; exit 7";
      const f = fixture(check);
      expect(f.step().code).toBeGreaterThan(0);
      expect(f.recorded()).toMatchObject({ type: "step", sha: f.sha, check, exitCode: 7, outputTail: "fixture failed\n" });
    });

    test("retains only the bounded combined stdout and stderr tail", () => {
      const f = fixture(
        `printf 'early marker\\n'; awk 'BEGIN {for (i=0; i<50000; i++) printf "☃"}'; ` +
        `printf '\\nfinal stdout\\n'; printf 'final stderr\\n' >&2`,
      );
      expect(f.step().code).toBe(0);
      const finalLines = "\nfinal stdout\nfinal stderr\n";
      const snowmen = Math.floor((8192 - Buffer.byteLength(finalLines)) / Buffer.byteLength("☃"));
      expect(f.recorded().outputTail).toBe("☃".repeat(snowmen) + finalLines);
    });

    test.each(["staged", "unstaged", "untracked"])("refuses a %s change without running the check", (kind) => {
      const f = fixture();
      if (kind === "untracked") writeFileSync(join(f.path, "untracked.txt"), "new\n");
      else {
        writeFileSync(join(f.path, "source.txt"), "edited\n");
        if (kind === "staged") {
          git(f.path, "add", "source.txt");
          writeFileSync(join(f.path, "source.txt"), "fixture\n");
        }
      }
      f.refuse(f.step(), /dirty working tree/);
    });

    test("refuses older, absent, and non-SHA revisions without running the check", () => {
      const f = fixture();
      writeFileSync(join(f.path, "source.txt"), "second\n");
      git(f.path, "commit", "-qam", "Second fixture commit");
      f.refuse(f.step(), /not HEAD/);
      f.refuse(f.step("0".repeat(f.sha.length)), /no commit matches/);
      f.refuse(f.step("HEAD"), /hexadecimal commit SHA/);
    });

    test("refuses an unknown ticket", () => {
      const f = fixture();
      f.refuse(f.step(f.sha, "99"), /no ticket 99/);
    });

    test.each([null, " \t "])("refuses an absent or blank check (%j)", (check) => {
      const f = fixture(check);
      f.refuse(f.step(), /no configured check/);
    });

    test("refuses a project directory where Git cannot verify the commit", () => {
      const f = fixture(passingCheck, "~/not-a-repo");
      mkdirSync(join(home, "not-a-repo"));
      f.refuse(f.step(), /git rev-parse.*failed/);
    });

    test("refuses a registered subdirectory of a different worktree", () => {
      const f = fixture(passingCheck, "~/project/nested");
      mkdirSync(join(f.path, "nested"));
      f.refuse(f.step(), /not the Git worktree root/);
    });

    test("refuses a configured worktree root outside the registered directory", () => {
      const f = fixture();
      const other = join(home, "other");
      mkdirSync(other);
      cpSync(join(f.path, "source.txt"), join(other, "source.txt"));
      cpSync(join(f.path, ".gitignore"), join(other, ".gitignore"));
      git(f.path, "config", "core.worktree", other);
      f.refuse(f.step(), /not the Git worktree root/);
    });

    test("verifies the registered HEAD despite caller repository overrides", () => {
      const f = fixture();
      const other = join(home, "other");
      init(other, "other fixture\n");
      expect(f.step(f.sha, undefined, {
        GIT_DIR: join(other, ".git"),
        GIT_WORK_TREE: other,
        GIT_INDEX_FILE: join(other, ".git/index"),
      }).code).toBe(0);
      expect(f.recorded()).toMatchObject({ type: "step", sha: f.sha, exitCode: 0 });
    });

    test("still refuses a staged change when the caller supplies a clean index", () => {
      const f = fixture();
      const cleanIndex = join(home, "clean-index");
      cpSync(join(f.path, ".git/index"), cleanIndex);
      writeFileSync(join(f.path, "source.txt"), "staged elsewhere\n");
      git(f.path, "add", "source.txt");
      writeFileSync(join(f.path, "source.txt"), "fixture\n");
      f.refuse(f.step(f.sha, undefined, { GIT_INDEX_FILE: cleanIndex }), /dirty working tree/);
    });
  });
});
