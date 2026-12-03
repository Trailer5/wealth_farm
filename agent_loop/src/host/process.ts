import { addAbortSignal } from "node:stream";
import type { HostedRunnerLine } from "./execute.ts";

const MAX_REQUEST_BYTES = 1024 * 1024;

async function readRequest(signal: AbortSignal): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of addAbortSignal(signal, process.stdin)) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > MAX_REQUEST_BYTES) return undefined;
    chunks.push(bytes);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return undefined;
  }
}

function writeLine(value: HostedRunnerLine): Promise<void> {
  return new Promise((resolve, reject) => {
    process.stdout.write(`${JSON.stringify(value)}\n`, (error) => error ? reject(error) : resolve());
  });
}

export async function runProcessEntry(options: {
  initialize?(): void | Promise<void>;
  execute(request: unknown, signal: AbortSignal): AsyncIterable<HostedRunnerLine>;
}): Promise<number> {
  const controller = new AbortController();
  const terminate = () => controller.abort(new Error("received SIGTERM"));
  const interrupt = () => controller.abort(new Error("received SIGINT"));
  const outputFailed = (error: Error) => controller.abort(error);
  const { log, info } = console;
  console.log = console.error;
  console.info = console.error;
  process.on("SIGTERM", terminate);
  process.on("SIGINT", interrupt);
  process.stdout.on("error", outputFailed);
  try {
    await options.initialize?.();
    const request = await readRequest(controller.signal);
    if (request === undefined) {
      await writeLine({ kind: "error", status: 400, error: `stdin must contain one JSON request of at most ${MAX_REQUEST_BYTES} bytes` });
      return 2;
    }
    if (controller.signal.aborted) return 1;
    let rejected = false;
    for await (const line of options.execute(request, controller.signal)) {
      if (line.kind === "error") rejected = true;
      await writeLine(line);
    }
    return rejected ? 2 : 0;
  } catch (error) {
    if (!controller.signal.aborted) throw error;
    return 1;
  } finally {
    process.stdout.removeListener("error", outputFailed);
    process.removeListener("SIGTERM", terminate);
    process.removeListener("SIGINT", interrupt);
    console.log = log;
    console.info = info;
  }
}