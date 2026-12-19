import { execFileSync } from "node:child_process";
import { constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: { ref: { type: "string" }, previous: { type: "string" }, output: { type: "string" } } });
if (!values.ref || !values.previous || !values.output) throw new TypeError("Usage: npm run release:directory -- --ref COMMIT --previous PREVIOUS_COMMIT --output DIRECTORY");

const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8" }).trim();
const repository = git("rev-parse", "--show-toplevel");
const commit = (ref: string) => git("rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`);
const source = commit(values.ref);
const previous = commit(values.previous);
if (source === previous) throw new TypeError("The source and previous release must be different commits");
const output = resolve(values.output);
const temporary = mkdtempSync(join(tmpdir(), "agent-loop-release-"));

function unpack(ref: string, directory: string) {
  const archive = join(temporary, `${ref}.tar`);
  mkdirSync(directory);
  execFileSync("git", ["archive", "--format=tar", `--output=${archive}`, ref, "agent_loop"], { cwd: repository });
  execFileSync("tar", ["-xf", archive, "-C", directory]);
  return join(directory, "agent_loop");
}

function node(cwd: string, ...args: string[]) {
  execFileSync(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", ...args], { cwd, stdio: "inherit" });
}

try {
  const candidate = unpack(source, join(temporary, "candidate"));
  const required = ["src/index.ts", "src/host/chat.ts", "src/host/http.ts", "node/backend.ts", "node/release.ts", "tests/upgrade-fixture.ts",
    "onboarding/README.md", "onboarding/wsl2/README.md", "onboarding/wsl2/windows.ps1",
    ...["README.md", "package.json", "package-lock.json", "server.ts", "instructions.ts", "chat.html", "manager.html", "client.js", "common.js", "chat.js", "manager.js", "style.css", "icons.svg"].map((file) => `onboarding/web/${file}`)];
  const missing = required.filter((file) => !existsSync(join(candidate, file)));
  if (missing.length) throw new Error(`Commit ${source} is missing release files: ${missing.join(", ")}`);
  if (existsSync(join(candidate, "RELEASE.json"))) throw new Error("RELEASE.json must be generated from the source commit, not tracked in it");
  const versionOf = (directory: string) => JSON.parse(readFileSync(join(directory, "package.json"), "utf8")).version as string;
  const version = versionOf(candidate);
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) throw new TypeError("The selected commit must have a valid package version");
  const host = join(temporary, "host");
  const installed = unpack(previous, host);
  if (version === versionOf(installed)) throw new TypeError("Bump the package version relative to the previous release before packaging");

  node(candidate, "--test", "tests/boundary.test.ts", "tests/host.test.ts", "tests/node-host.test.ts", "tests/node-manager.test.ts");
  const fixture = join(host, "upgrade-fixture.ts");
  copyFileSync(join(candidate, "tests", "upgrade-fixture.ts"), fixture);
  node(host, fixture, "seed");
  renameSync(installed, join(temporary, "previous-runtime"));
  renameSync(candidate, installed);
  node(host, fixture, "verify");

  const manifest = join(temporary, "RELEASE.json");
  writeFileSync(manifest, `${JSON.stringify({ version, sourceCommit: source }, null, 2)}\n`);
  const filename = `agent-loop-${version}-${source.slice(0, 12)}.tar.gz`;
  const packed = join(temporary, filename);
  execFileSync("git", ["archive", "--format=tar.gz", `--output=${packed}`, "--prefix=agent_loop/", `--add-file=${manifest}`, "--prefix=", source, "agent_loop"], { cwd: repository });
  mkdirSync(output, { recursive: true });
  const destination = join(output, filename);
  copyFileSync(packed, destination, constants.COPYFILE_EXCL);
  console.log(`Release ${version} (${source}): ${destination}`);
} finally {
  rmSync(temporary, { recursive: true, force: true });
}