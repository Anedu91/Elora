import { existsSync, readFileSync, realpathSync } from "node:fs";

const SANDBOX = "/usr/bin/sandbox-exec";
const PROFILE = `(version 1)
(allow default)
(deny file-write*
  (subpath (param "PROJECT")) (subpath (param "PROJECT_REAL"))
  (subpath (param "TICKETS")) (subpath (param "TICKETS_REAL")))`;

export async function runOmp(
  project: string, tickets: string, prompt: string, options: { skill?: string; maxCost?: number },
): Promise<Uint8Array> {
  if (!process.execArgv.includes("--no-env-file") || !process.execArgv.includes("--config=/dev/null")) {
    throw new Error("cannot start omp safely: invoke elora or ./bin/elora.ts directly, without plain bun");
  }
  const binary = Bun.which("omp");
  if (!binary) throw new Error("cannot start omp: executable not found on PATH");
  if (process.platform !== "darwin" || !existsSync(SANDBOX)) {
    throw new Error("cannot start omp safely: macOS sandbox-exec is unavailable");
  }
  const cwd = realpathSync(project);
  const command = [SANDBOX, "-p", PROFILE,
    "-D", `PROJECT=${project}`, "-D", `PROJECT_REAL=${cwd}`,
    "-D", `TICKETS=${tickets}`, "-D", `TICKETS_REAL=${realpathSync(tickets)}`, binary];
  const abort = new AbortController();
  const cancel = () => abort.abort(new Error("omp run cancelled (SIGINT)"));
  process.on("SIGINT", cancel);
  try {
    if (options.skill !== undefined) {
      const listed = await invoke(command, cwd, ["skill", "list", "--json"], abort.signal);
      const { skills } = JSON.parse(new TextDecoder().decode(listed)) as { skills: { name: string; filePath: string }[] };
      const skill = skills.find(({ name }) => name === options.skill);
      if (!skill) throw new Error(`installed skill not found: ${JSON.stringify(options.skill)}`);
      prompt += `\n\nSelected skill instructions:\n\n${readFileSync(skill.filePath, "utf8")}`;
    }

    const result = await invoke(command, cwd, [
      "-p", "--allow-home", "--no-session",
      ...(options.maxCost === undefined ? [] : [`--max-cost=${options.maxCost}`]),
    ], abort.signal, prompt);
    if (!/\S/u.test(new TextDecoder().decode(result))) throw new Error("omp returned no result");
    return result;
  } finally {
    process.off("SIGINT", cancel);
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
