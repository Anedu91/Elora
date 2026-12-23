import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
    const proc = Bun.spawnSync([process.execPath, join(REPO, "bin/elora.ts"), ...args], {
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
    const fixture = () => {
      const { id } = capture("Investigate the project", "Investigate the issue.\n--hook @surprise.md\nKeep {artifacts} literal.");
      const cwd = join(home, "project");
      const caller = join(home, "caller");
      const bin = join(home, "bin");
      const record = join(home, "launch.json");
      const skill = join(home, "SKILL.md");
      const dir = join(home, "tickets", id);
      for (const path of [cwd, caller, bin]) mkdirSync(path);
      writeFileSync(join(home, "registry/projects.json"), JSON.stringify([
        { id: "respond-io", name: "Fixture", client: "simple-seguros", path: "./project" },
      ]));
      writeFileSync(skill, "---\nname: guide\n---\nGuide instructions: --extension @file\n");
      const fake = join(bin, "omp");
      writeFileSync(fake, `#!${process.execPath}
        import { readFileSync, writeFileSync } from "node:fs";
        const args = process.argv.slice(2);
        if (args.join(" ") === "--version") {
          console.log(process.env.FAKE_VERSION ?? "omp/19.8.11");
        } else if (args.join(" ") === "skill list --json") {
          console.log(JSON.stringify({ skills: [{ name: "guide", filePath: ${JSON.stringify(skill)} }] }));
        } else if (args.includes("-p")) {
          const prompt = await Bun.stdin.text();
          const config = args.find(arg => arg.startsWith("--config="));
          const overlay = config ? Bun.YAML.parse(readFileSync(config.slice(9), "utf8")) : null;
          writeFileSync(${JSON.stringify(record)}, JSON.stringify({ args, cwd: process.cwd(), prompt, overlay }));
          if (process.env.FAKE_MOVE) {
            for (const status of process.env.FAKE_MOVE.split(",")) {
              const move = Bun.spawnSync([process.execPath, ${JSON.stringify(join(REPO, "bin/elora.ts"))},
                "move", "1", status], { env: { ...process.env, ELORA_ACTOR: "manuel" } });
              if (move.exitCode !== 0) throw new Error(move.stderr.toString());
            }
          }
          process.stdout.write(process.env.FAKE_RESULT ?? "Result\\n");
          if (process.env.FAKE_SIGNAL) process.kill(process.pid, "SIGKILL");
          if (process.env.FAKE_ERROR) {
            process.stderr.write(process.env.FAKE_ERROR);
            process.exitCode = 7;
          }
        } else {
          throw new Error("unexpected invocation");
        }
      `, { mode: 0o755 });
      elora.move(id, "todo", {}, human);
      elora.move(id, "doing", { next: "Keep this next action" }, human);

      const run = (args: string[], env: Record<string, string> = {}) => cli(["run", ...args], {
        PATH: `${bin}:${process.env.PATH}`, ELORA_ACTOR: agent.actor, HOME: home, ...env,
      }, undefined, caller);
      const read = (name: string) => readFileSync(join(dir, name), "utf8");
      const launch = () => JSON.parse(readFileSync(record, "utf8"));
      return { id, cwd, caller, record, run, read, launch, artifactNames: () => elora.artifacts(id) };
    };

    test("rejects unsupported kinds and invalid costs as usage errors before launching", () => {
      const f = fixture();
      const previous = f.read("events.jsonl");
      for (const args of [["publish"], ...["0", "-1", "Infinity", "NaN", "", "nope", "0x10"].map(
        (value) => ["research", `--max-cost=${value}`],
      )]) {
        expect(f.run(["1", ...args]).code).toBe(2);
      }
      expect(existsSync(f.record)).toBe(false);
      expect(f.read("events.jsonl")).toBe(previous);
    });

    test("uses each template and includes the latest research first for plans", () => {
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

    test("passes prompt and named skill as data and locks down OMP in the registered project", () => {
      const f = fixture();
      mkdirSync(join(f.cwd, ".omp"));
      writeFileSync(join(f.cwd, ".omp", "config.yml"), `extensions: [./editor.ts]
bash: {enabled: true}
marketplace: {autoUpdate: auto}
find: {enabled: 'off'}
`);
      expect(f.run(["1", "plan", "--skill", "guide", "--max-cost", "0.25"]).code).toBe(0);
      const { cwd, args, prompt, overlay } = f.launch();
      expect(cwd).toBe(realpathSync(f.cwd));
      expect(args).toEqual([
        "-p", "--allow-home", "--no-session", "--no-tools", "--tools=read,grep,glob,find",
        "--no-extensions", "--no-lsp", "--no-skills", "--no-rules", "--no-context-files",
        expect.stringMatching(/^--config=.+\/config\.yml$/), "--max-cost=0.25",
      ]);
      expect(overlay).toMatchObject({ marketplace: { autoUpdate: "off" }, find: { enabled: "on" } });
      expect(prompt).toContain("Guide instructions: --extension @file");
      expect(prompt).toContain("--hook @surprise.md");
    });

    test("preserves prior artifacts and records both attributable review outcomes", () => {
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
      rmSync(f.record);
      expect(f.run(["1", "plan"])).toMatchObject({ code: 1, err: expect.stringContaining("in done") });
      expect(existsSync(f.record)).toBe(false);
      expect(f.read("ticket.json")).toBe(done);
      expect(f.read("events.jsonl")).toBe(history);
    });

    test.each([
      ["unsupported runtime", { FAKE_VERSION: "omp/18.0.0" }, [], /unsupported omp runtime/, false],
      ["unavailable literal skill", {}, ["--skill", "guide*"], /installed skill not found/, false],
      ["missing executable", { PATH: "/nonexistent" }, [], /cannot start omp.*not found/, false],
      ["nonzero exit", { FAKE_ERROR: "fixture diagnostic", FAKE_RESULT: "partial output" }, [], /exit 7.*fixture diagnostic/, true],
      ["termination signal", { FAKE_SIGNAL: "1" }, [], /signal (SIGKILL|9)/, true],
    ] as const)("records %s without changing state or saving partial output", (_, env, args, reason, started) => {
      const f = fixture();
      const original = f.read("ticket.json");
      const before = f.read("events.jsonl");
      const result = f.run(["1", "plan", ...args], env);
      expect(result).toMatchObject({ code: 1, err: expect.stringMatching(reason), out: "" });
      expect(existsSync(f.record)).toBe(started);
      expect(f.read("ticket.json")).toBe(original);
      expect(f.artifactNames()).toEqual([]);
      expect(f.read("events.jsonl")).toBe(before + JSON.stringify(elora.events(f.id).at(-1)) + "\n");
      expect(elora.events(f.id).at(-1)).toMatchObject({
        type: "run", actor: agent.actor, cwd: realpathSync(f.caller), message: expect.stringMatching(reason),
      });
    });

    test("refuses startup hazards without allowing an OMP project configuration rewrite", () => {
      const f = fixture();
      const dotenv = join(f.cwd, ".env");
      const config = join(f.cwd, ".omp", "config.yml");
      const original = f.read("ticket.json");
      writeFileSync(dotenv, "PI_CONFIG_DIR=./project-settings\n");
      expect(f.run(["1", "plan"]).err).toContain("project startup file .env");
      rmSync(dotenv);
      mkdirSync(join(f.cwd, ".omp"));
      writeFileSync(config, "[not a mapping]\n");
      expect(f.run(["1", "plan"]).err).toContain("expected a settings mapping");
      expect(readFileSync(config, "utf8")).toBe("[not a mapping]\n");
      expect(existsSync(f.record)).toBe(false);
      expect(f.read("ticket.json")).toBe(original);
    });

    test("discards a result after intervening moves even if the status returns to doing", () => {
      const f = fixture();
      expect(f.run(["1", "plan"], { FAKE_MOVE: "blocked,doing" })).toMatchObject({
        code: 1, err: expect.stringContaining("moved during the run"),
      });
      expect(f.artifactNames()).toEqual([]);
      expect(elora.get(f.id)).toMatchObject({ status: "doing", kind: null, next: "Keep this next action" });
      expect(elora.events(f.id).slice(3)).toMatchObject([
        { type: "move", from: "doing", to: "blocked" },
        { type: "move", from: "blocked", to: "doing" },
        { type: "run", message: expect.stringContaining("result discarded") },
      ]);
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
