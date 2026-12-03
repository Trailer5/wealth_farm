import { once } from "node:events";
import { appendFile, readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { runStream, runTerminalTrace } from "../../../../agent_loop/src/index.ts";
import { main as agentMain, parseArguments } from "../../../../agent_loop/node/main.ts";
import { diagnoseHost } from "../../../../agent_loop/node/platform.ts";
import { inspectUpgradeLayout, readHostConfig } from "./config.ts";
import { managerMain } from "./manager.ts";
import { parseRunRequest, startLocalRun } from "./run.ts";

async function writeLine(value: unknown) {
  if (!process.stdout.write(`${JSON.stringify(value)}\n`)) await once(process.stdout, "drain");
}

export async function main(args: readonly string[]): Promise<number> {
  if (args[0] === "upgrade-check") {
    if (args[1] === "--help" && args.length === 2) {
      process.stdout.write("Usage: upgrade-check --config FILE [--runtime-root /absolute/path/agent_loop]\nRead-only check that configuration, data, skills and delivery paths survive replacement of the full Wealth Farm deployment.\n");
      return 0;
    }
    if ((args.length !== 3 && args.length !== 5) || args[1] !== "--config" || !args[2] || args[2].startsWith("--") ||
      (args.length === 5 && (args[3] !== "--runtime-root" || !args[4] || args[4].startsWith("--")))) {
      throw new TypeError("upgrade-check requires --config FILE [--runtime-root DIRECTORY]");
    }
    const report = await inspectUpgradeLayout(args[2], args[4]);
    await writeLine(report);
    return report.ok ? 0 : 2;
  }
  if (args[0] === "manager") return managerMain(args.slice(1), {
    env: process.env, out: (text) => process.stdout.write(text),
    log: (level, message) => process.stderr.write(`${new Date().toISOString()} [${level}] ${message}\n`),
  });
  if (args[0] !== "run" && args[0] !== "doctor") return agentMain(args);
  const options = parseArguments(args);
  const controller = new AbortController();
  const stop = () => controller.abort(new Error("cancelled by host signal"));
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    const config = options.config ? await readHostConfig(options.config) : undefined;
    if (options.command === "run" && config?.manager?.calendarReports) throw new Error("calendar-only configurations cannot run a Worker");
    const diagnosis = await diagnoseHost(config, options.wsl2, controller.signal);
    if (options.command === "doctor") {
      await writeLine(diagnosis);
      return diagnosis.ok ? 0 : 2;
    }
    if (!diagnosis.ok) {
      await writeLine({ kind: "error", status: 503, error: "host preflight failed", checks: diagnosis.checks.filter(({ ok }) => !ok) });
      return 2;
    }
    if (!options.request && process.stdin.isTTY) throw new TypeError("run needs a JSON request via --request FILE or stdin");
    let text: string;
    if (options.request) text = await readFile(options.request, "utf8");
    else {
      const chunks: Buffer[] = [];
      for await (const chunk of process.stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      text = Buffer.concat(chunks).toString("utf8");
    }
    const run = await startLocalRun(config!, parseRunRequest(JSON.parse(text)), { signal: controller.signal, env: process.env });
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
  } finally { process.removeListener("SIGINT", stop); process.removeListener("SIGTERM", stop); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }).catch(async (error: unknown) => {
    await writeLine({ kind: "error", status: 400, error: error instanceof Error ? error.message : "host failed" });
    process.exitCode = 2;
  });
}