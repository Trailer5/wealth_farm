import { createReadStream } from "node:fs";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { UsageObserver, type UsageObservationOptions } from "./usage.ts";

export type ReadUsageOptions = UsageObservationOptions & { readonly directories: readonly string[] };

async function* traceFiles(directory: string): AsyncGenerator<string> {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) yield* traceFiles(file);
    else if (entry.isFile() && entry.name.endsWith(".jsonl")) yield file;
  }
}

export async function readUsageObservations(options: ReadUsageOptions) {
  const observer = new UsageObserver(options);
  const seen = new Set<string>();
  let files = 0;
  let invalidLines = 0;
  for (const directory of options.directories) {
    for await (const file of traceFiles(directory)) {
      const absolute = path.resolve(file);
      if (seen.has(absolute)) continue;
      seen.add(absolute);
      files += 1;
      const input = createReadStream(file, { encoding: "utf8" });
      const lines = createInterface({ input, crlfDelay: Infinity });
      try {
        for await (const line of lines) {
          if (!line.trim()) continue;
          let record: unknown;
          try {
            record = JSON.parse(line);
          } catch {
            invalidLines += 1;
            continue;
          }
          observer.observe(record);
        }
      } finally {
        lines.close();
        input.destroy();
      }
    }
  }
  return { ...observer.snapshot(), files, invalidLines };
}