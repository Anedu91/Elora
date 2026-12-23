import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { YAML } from "bun";

// This release restricts both the SDK tool registry and the CLI's pre-session
// extension/hook loader. Recheck those paths and print-mode cost gating before
// admitting another release; the presence of flag names alone is not enough.
const SUPPORTED_OMP = "omp/19.8.11";

export async function runOmp(cwd: string, prompt: string, options: { skill?: string; maxCost?: number }): Promise<Uint8Array> {
  checkProjectStartup(cwd);
  const binary = Bun.which("omp");
  if (!binary) throw new Error("cannot start omp: executable not found on PATH");
  const omp = realpathSync(binary);
  const scratch = mkdtempSync(join(tmpdir(), "elora-run-"));
  try {
    const version = new TextDecoder().decode(await invoke(omp, scratch, ["--version"])).trim();
    if (version !== SUPPORTED_OMP) {
      throw new Error(`unsupported omp runtime (${version || "unknown version"}); read-only runs require ${SUPPORTED_OMP}`);
    }

    if (options.skill !== undefined) {
      const listed = await invoke(omp, cwd, ["skill", "list", "--json"]);
      const { skills } = JSON.parse(new TextDecoder().decode(listed)) as { skills: { name: string; filePath: string }[] };
      const skill = skills.find(({ name }) => name === options.skill);
      if (!skill) throw new Error(`installed skill not found: ${JSON.stringify(options.skill)}`);
      prompt += `\n\nSelected skill instructions:\n\n${readFileSync(skill.filePath, "utf8")}`;
    }

    // Auto-update runs outside the tool registry and can rewrite project files.
    // Explicitly enable all four tools even if project settings disable them.
    const config = join(scratch, "config.yml");
    writeFileSync(config, JSON.stringify({
      marketplace: { autoUpdate: "off" },
      find: { enabled: "on" },
      glob: { enabled: true },
      grep: { enabled: true },
    }));
    return await invoke(omp, cwd, [
      "-p", "--allow-home", "--no-session", "--no-tools", "--tools=read,grep,glob,find",
      "--no-extensions", "--no-lsp", "--no-skills", "--no-rules", "--no-context-files", `--config=${config}`,
      ...(options.maxCost === undefined ? [] : [`--max-cost=${options.maxCost}`]),
    ], prompt);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function checkProjectStartup(cwd: string): void {
  // Project dotenv and Bun preloads can take effect before OMP parses options.
  const mode = process.env.NODE_ENV || "development";
  for (const file of [".env", ".env.local", `.env.${mode}`, `.env.${mode}.local`, "bunfig.toml"]) {
    if (statSync(join(cwd, file), { throwIfNoEntry: false })) {
      throw new Error(`cannot start omp safely with project startup file ${file}`);
    }
  }

  // OMP quarantines malformed project YAML on startup. Refuse it without
  // letting OMP rename it; use the same parser and root shape as OMP.
  const file = join(cwd, ".omp", "config.yml");
  const stat = statSync(file, { throwIfNoEntry: false });
  if (!stat) return;
  try {
    if (stat.isFile()) {
      const value: unknown = YAML.parse(readFileSync(file, "utf8"));
      if (value == null || (typeof value === "object" && !Array.isArray(value))) return;
    }
  } catch (err) {
    throw new Error(`cannot start omp safely: invalid project configuration ${file}`, { cause: err });
  }
  throw new Error(`cannot start omp safely: expected a settings mapping in ${file}`);
}

async function invoke(omp: string, cwd: string, args: string[], prompt?: string): Promise<Uint8Array> {
  let proc;
  try {
    proc = Bun.spawn([omp, ...args], {
      cwd, stdin: prompt === undefined ? "ignore" : Buffer.from(prompt), stdout: "pipe", stderr: "pipe",
    });
  } catch (err) {
    throw new Error(`cannot start omp in ${cwd}: ${err instanceof Error ? err.message : err}`);
  }
  const [output, stderr, code] = await Promise.all([
    new Response(proc.stdout).bytes(), new Response(proc.stderr).text(), proc.exited,
  ]);
  if (code !== 0 || proc.signalCode !== null) {
    const exit = proc.signalCode === null ? `exit ${code}` : `signal ${proc.signalCode}`;
    const diagnostic = stderr.trim();
    throw new Error(`omp ${args[0]} failed (${exit})${diagnostic ? `: ${diagnostic}` : ""}`);
  }
  return output;
}
