import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sourceRoot = join(root, "src");

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? sourceFiles(path) : entry.name.endsWith(".ts") ? [path] : [];
  });
}

it("keeps agent_loop self-contained so it can be extracted", () => {
  const violations: string[] = [];
  for (const file of sourceFiles(sourceRoot)) {
    const text = readFileSync(file, "utf8");
    const label = relative(root, file);
    for (const match of text.matchAll(/(?:\bfrom\s+|\bimport\s*\(\s*|\bimport\s+)["']([^"']+)["']/g)) {
      const specifier = match[1] as string;
      if (specifier.startsWith("node:")) continue;
      if (!specifier.startsWith(".")) {
        violations.push(`${label}: imports external module ${specifier}`);
        continue;
      }
      const target = resolve(dirname(file), specifier);
      if (relative(sourceRoot, target).startsWith("..")) violations.push(`${label}: imports outside src: ${specifier}`);
      if (!specifier.endsWith(".ts")) violations.push(`${label}: relative import needs a .ts extension: ${specifier}`);
    }
    if (/\bprocess\.env\b/.test(text)) violations.push(`${label}: reads process.env; configuration must be injected by the host`);
  }
  assert.deepEqual(violations, []);
});

it("keeps the standalone Node host extractable with the runtime", () => {
  const violations: string[] = [];
  for (const file of sourceFiles(join(root, "node"))) {
    const text = readFileSync(file, "utf8");
    const label = relative(root, file);
    for (const match of text.matchAll(/(?:\bfrom\s+|\bimport\s*\(\s*|\bimport\s+)["']([^"']+)["']/g)) {
      const specifier = match[1]!;
      if (specifier.startsWith("node:")) continue;
      if (label === join("node", "run.ts") && match[0].startsWith("import(") && specifier === "../../src/oneStopAgent/host.ts") continue;
      if ([join("node", "owner-review.ts"), join("node", "owner-console.ts")].includes(label) &&
          specifier === "../../src/ai_harness/manager/review_contract/protocol.ts") continue;
      if (!specifier.startsWith(".") || !specifier.endsWith(".ts") || relative(root, resolve(dirname(file), specifier)).startsWith("..")) {
        violations.push(`${label}: non-local import ${specifier}`);
      }
    }
  }
  assert.deepEqual(violations, []);
  const extracted = mkdtempSync(join(tmpdir(), "agent-loop-extracted-"));
  try {
    for (const file of ["package.json", "node", "src"]) cpSync(join(root, file), join(extracted, file), { recursive: true });
    const entry = join(extracted, "node", "main.ts");
    const cli = (...args: string[]) => execFileSync(process.execPath, ["--experimental-strip-types", entry, ...args], { encoding: "utf8", timeout: 10_000 });
    assert.match(cli("--help"), /Usage:/);
    assert.match(cli("manager", "--help"), /Usage:/);
  } finally {
    rmSync(extracted, { recursive: true, force: true });
  }
});
