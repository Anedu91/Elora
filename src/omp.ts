import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// This release restricts the SDK registry and pre-session extension/hook
// discovery. Recheck both and print-mode cost gating before admitting another.
const SUPPORTED_OMP = "omp/19.8.11";
const SANDBOX = "/usr/bin/sandbox-exec";
const PROFILE = String.raw`(version 1)
(allow default)
(deny file-write* (subpath (param "PROJECT")) (subpath (param "TICKETS")))
(deny file-read* (regex (param "STARTUP")) (regex #"/browser-relay/installs\.json$"))
(deny process-exec (require-not (literal (param "OMP"))))`;

export async function runOmp(
  cwd: string, tickets: string, prompt: string, options: { skill?: string; maxCost?: number },
): Promise<Uint8Array> {
  if (!process.execArgv.includes("--no-env-file") || !process.execArgv.includes("--config=/dev/null")) {
    throw new Error("cannot start omp safely: invoke elora or ./bin/elora.ts directly, without plain bun");
  }
  const binary = Bun.which("omp");
  if (!binary) throw new Error("cannot start omp: executable not found on PATH");
  if (process.platform !== "darwin" || !existsSync(SANDBOX)) {
    throw new Error("cannot start omp safely: macOS sandbox-exec is unavailable");
  }
  const omp = realpathSync(binary);
  const project = cwd.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\/$/, "");
  // Deny launch-directory dotenv and Bun preload files at open time, not by
  // checking what happened to be present before the child was started.
  const startup = String.raw`^${project}/(\.env(\.[^/]*)?|bunfig\.toml)$`;
  // The registry denial also prevents OMP's independent startup relay sync
  // from adopting or updating a caller-selected install directory.
  const command = [SANDBOX, "-p", PROFILE,
    "-D", `OMP=${omp}`, "-D", `PROJECT=${cwd}`, "-D", `TICKETS=${realpathSync(tickets)}`, "-D", `STARTUP=${startup}`, omp];
  const scratch = mkdtempSync(join(tmpdir(), "elora-run-"));
  const abort = new AbortController();
  const cancel = () => abort.abort(new Error("omp run cancelled (SIGINT)"));
  process.on("SIGINT", cancel);
  try {
    const version = new TextDecoder().decode(await invoke(command, scratch, ["--version"], abort.signal)).trim();
    if (version !== SUPPORTED_OMP) {
      throw new Error(`unsupported omp runtime (${version || "unknown version"}); read-only runs require ${SUPPORTED_OMP}`);
    }

    if (options.skill !== undefined) {
      const listed = await invoke(command, cwd, ["skill", "list", "--json"], abort.signal);
      const { skills } = JSON.parse(new TextDecoder().decode(listed)) as { skills: { name: string; filePath: string }[] };
      const skill = skills.find(({ name }) => name === options.skill);
      if (!skill) throw new Error(`installed skill not found: ${JSON.stringify(options.skill)}`);
      prompt += `\n\nSelected skill instructions:\n\n${readFileSync(skill.filePath, "utf8")}`;
    }

    // OMP supplies serialized arguments to the interceptor. Match URL syntax
    // inside destination fields, never the contents of a pattern or query.
    const remoteDestination = String.raw`"(?:[^"\\]|\\.)*(?:[a-z][a-z0-9+.-]*:/|\bwww\.)`;
    const localPathsOnly = { flags: "i", message: "Elora read-only runs allow only local filesystem paths." };
    const config = join(scratch, "config.yml");
    writeFileSync(config, JSON.stringify({
      advisor: { enabled: false },
      marketplace: { autoUpdate: "off" },
      find: { enabled: "on" },
      glob: { enabled: true },
      grep: { enabled: true },
      tools: { approval: { read: null, grep: null, glob: null, find: null } },
      toolInterceptor: { enabled: true, rules: [
        { ...localPathsOnly, tools: ["read", "grep", "glob", "find"], pattern: String.raw`(?:\{|,)"path":${remoteDestination}` },
        { ...localPathsOnly, tools: ["glob"], pattern: String.raw`(?:\{|,)"pattern":${remoteDestination}` },
      ] },
    }));
    return await invoke(command, cwd, [
      "-p", "--allow-home", "--no-session", "--no-tools", "--tools=read,grep,glob,find", "--approval-mode=always-ask",
      "--no-extensions", "--no-lsp", "--no-skills", "--no-rules", "--no-context-files", `--config=${config}`,
      ...(options.maxCost === undefined ? [] : [`--max-cost=${options.maxCost}`]),
    ], abort.signal, prompt);
  } finally {
    process.off("SIGINT", cancel);
    rmSync(scratch, { recursive: true, force: true });
  }
}

async function invoke(command: string[], cwd: string, args: string[], signal: AbortSignal, prompt?: string): Promise<Uint8Array> {
  signal.throwIfAborted();
  let proc;
  try {
    proc = Bun.spawn([...command, ...args], {
      cwd, signal, killSignal: "SIGKILL",
      stdin: prompt === undefined ? "ignore" : Buffer.from(prompt), stdout: "pipe", stderr: "pipe",
    });
  } catch (err) {
    throw new Error(`cannot start omp in ${cwd}: ${err instanceof Error ? err.message : err}`);
  }
  const [output, stderr, code] = await Promise.all([
    new Response(proc.stdout).bytes(), new Response(proc.stderr).text(), proc.exited,
  ]);
  signal.throwIfAborted();
  if (code !== 0 || proc.signalCode !== null) {
    const exit = proc.signalCode === null ? `exit ${code}` : `signal ${proc.signalCode}`;
    const diagnostic = stderr.trim();
    throw new Error(`omp ${args[0]} failed (${exit})${diagnostic ? `: ${diagnostic}` : ""}`);
  }
  return output;
}
