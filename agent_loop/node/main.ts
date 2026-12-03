import { appendFile, readFile } from "node:fs/promises";
import { once } from "node:events";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { readUsageObservations, runStream, runTerminalTrace } from "../src/index.ts";
import { inspectUpgradeLayout, readHostConfig } from "./config.ts";
import { managerMain } from "./manager.ts";
import { diagnoseHost } from "./platform.ts";
import { parseRunRequest, startLocalRun } from "./run.ts";

const HELP = `Usage:
  node --experimental-strip-types node/main.ts doctor [--config FILE] [--wsl2]
  node --experimental-strip-types node/main.ts run --config FILE [--request FILE] [--wsl2]
  node --experimental-strip-types node/main.ts manager <command> --config FILE   (see manager --help)
  node --experimental-strip-types node/main.ts observe --config FILE [--since ISO_DATE] [--until ISO_DATE]
  node --experimental-strip-types node/main.ts upgrade-check --config FILE

doctor checks Linux/WSL2 and runs an offline sandbox probe without calling a model.
run reads one JSON request from FILE or stdin and writes NDJSON events and a result.
observe reads recorded usage observations without starting a sandbox or calling a model.
upgrade-check verifies that host configuration and data are outside the replaceable directory.
Request: {"input":"task", "agent":"workspace|developer", "sessionId":"optional-session", "base":"agent/... (developer)", "files":[{"source":"/absolute/file", "target":"file.txt"}]}
Use the same sessionId to continue the workspace and conversation. Omit it for a temporary run.
The config contains model connection settings and Linux data/skill paths; secrets come from named environment variables.
Windows entry: node/windows.ps1 -Distribution Ubuntu -LinuxRoot /home/me/agent_loop -Command doctor
`;

export function parseArguments(args: readonly string[]): { command: "doctor" | "run" | "help"; config?: string; request?: string; wsl2: boolean } {
  if (args.length === 0 || args[0] === "--help" || args[0] === "-h") return { command: "help", wsl2: false };
  const command = args[0];
  if (command !== "doctor" && command !== "run") throw new TypeError("command must be doctor or run; use --help");
  const values = new Map<string, string>();
  let wsl2 = false;
  for (let index = 1; index < args.length; index += 1) {
    const option = args[index]!;
    if (option === "--wsl2" && !wsl2) {
      wsl2 = true;
      continue;
    }
    if (!["--config", "--request"].includes(option) || values.has(option)) throw new TypeError("unknown or repeated option; use --help");
    const value = args[++index];
    if (!value || value.startsWith("--")) throw new TypeError(`${option} needs a file path`);
    values.set(option, value);
  }
  if (command === "run" && !values.has("--config")) throw new TypeError("run requires --config FILE");
  if (command === "doctor" && values.has("--request")) throw new TypeError("--request is only valid for run");
  return { command, config: values.get("--config"), request: values.get("--request"), wsl2 };
}

async function writeLine(line: unknown): Promise<void> {
  if (!process.stdout.write(`${JSON.stringify(line)}\n`)) await once(process.stdout, "drain");
}

async function observe(args: readonly string[]): Promise<number> {
  if (args.includes("--help")) {
    process.stdout.write("Usage: node --experimental-strip-types node/main.ts observe (--config FILE | --dir PATH) [--since ISO_DATE] [--until ISO_DATE]\n\nRead recorded model usage and cache observations as JSON. No model calls, credentials, sandbox, or running manager are needed.\n--config selects the host's run and manager-cycle records. Repeat --dir to select other trace directories instead. Dates use an inclusive start and exclusive end.\n\nExamples:\n  node --experimental-strip-types node/main.ts observe --config /home/me/local-agent.json --since 2026-11-19\n  node --experimental-strip-types node/main.ts observe --dir /path/to/records\n");
    return 0;
  }
  const values = new Map<string, string>();
  const directories: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const option = args[index]!;
    if (!["--config", "--dir", "--since", "--until"].includes(option) || (option !== "--dir" && values.has(option))) throw new TypeError("unknown or repeated observe option; use observe --help");
    const value = args[++index];
    if (!value || value.startsWith("--")) throw new TypeError(`${option} needs a value`);
    if (option === "--dir") directories.push(value);
    else values.set(option, value);
  }
  if (!directories.length) {
    const configFile = values.get("--config");
    if (!configFile) throw new TypeError("observe requires --config FILE or --dir PATH");
    const config = await readHostConfig(configFile);
    directories.push(path.join(config.dataDir, "runs"), path.join(config.dataDir, "manager", "cycles"));
  }
  const report = await readUsageObservations({ directories, since: values.get("--since"), until: values.get("--until") });
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  return 0;
}

export async function main(args: readonly string[]): Promise<number> {
  if (args[0] === "observe") return observe(args.slice(1));
  if (args[0] === "upgrade-check") {
    const file = args[2];
    if (args.length !== 3 || args[1] !== "--config" || !file || file.startsWith("--")) throw new TypeError("upgrade-check requires --config FILE");
    const report = await inspectUpgradeLayout(file);
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return report.ok ? 0 : 2;
  }
  if (args[0] === "manager") {
    const log = (level: string, message: string) => process.stderr.write(`${new Date().toISOString()} [${level}] ${message}\n`);
    return managerMain(args.slice(1), { env: process.env, out: (text) => process.stdout.write(text), log });
  }
  const options = parseArguments(args);
  if (options.command === "help") {
    process.stdout.write(HELP);
    return 0;
  }
  const controller = new AbortController();
  const stop = () => controller.abort(new Error("cancelled by host signal"));
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    const config = options.config ? await readHostConfig(options.config) : undefined;
    const diagnosis = await diagnoseHost(config, options.wsl2, controller.signal);
    if (options.command === "doctor") {
      await writeLine(diagnosis);
      return diagnosis.ok ? 0 : 2;
    }
    if (!diagnosis.ok) {
      await writeLine({ kind: "error", status: 503, error: "host preflight failed", checks: diagnosis.checks.filter((check) => !check.ok) });
      return 2;
    }
    let text: string;
    if (options.request) text = await readFile(options.request, "utf8");
    else {
      if (process.stdin.isTTY) throw new TypeError("run needs a JSON request via --request FILE or stdin");
      const chunks: Buffer[] = [];
      for await (const chunk of process.stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      text = Buffer.concat(chunks).toString("utf8");
    }
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      throw new TypeError("request must contain valid JSON");
    }
    const run = await startLocalRun(config!, parseRunRequest(value), { signal: controller.signal, env: process.env });
    process.stderr.write(`run=${run.runId} trace=${run.traceFile} workspace=${run.workspacePath}\n`);
    let code = 1;
    for await (const line of runStream(run, run.runId)) {
      if (line.kind === "result") {
        await appendFile(run.traceFile, `${JSON.stringify(runTerminalTrace(line))}\n`, { mode: 0o600 }).catch(() => undefined);
        code = line.status === "completed" ? 0 : line.status === "cancelled" ? 130 : 1;
      }
      await writeLine(line);
    }
    return code;
  } finally {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }).catch(async (error: unknown) => {
    await writeLine({ kind: "error", status: 400, error: error instanceof Error ? error.message : "host failed" });
    process.exitCode = 2;
  });
}