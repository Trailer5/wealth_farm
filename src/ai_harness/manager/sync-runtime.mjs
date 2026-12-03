import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, chown, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { checkDataDirectory } from "../../../agent_loop/node/platform.ts";
import { inspectUpgradeLayout } from "./runtime/config.ts";

const runtimeFiles = [
  "agent_loop",
  "src/ai_harness/manager/review_contract/package.json",
  "src/ai_harness/manager/review_contract/protocol.ts",
  "src/ai_harness/manager/runtime",
];

function requireStopped(unit, runtimeRoot) {
  const systemctl = (args) => execFileSync("/usr/bin/systemctl", [...args, "--no-pager"], { encoding: "utf8", timeout: 5_000 }).trim();
  const state = systemctl(["show", "--property=ActiveState", "--value", unit]);
  if (state !== "inactive") throw new Error(`Stop ${unit} before syncing the runtime (state: ${state}).`);
  const units = new Set([unit]);
  const configs = new Set();
  const projectEntry = path.join(path.dirname(runtimeRoot), "src/ai_harness/manager/runtime/main.ts");
  if (runtimeRoot === "/opt/wealth-farm/agent_loop") {
    if (systemctl(["list-units", "wealth-farm-manager*.service", "--type=service", "--state=active,activating,deactivating,reloading", "--no-legend", "--plain"])) {
      throw new Error("Stop all Wealth Farm Manager services before replacing the shared runtime.");
    }
    for (const line of systemctl(["list-unit-files", "wealth-farm-manager*.service", "--no-legend", "--plain"]).split("\n")) {
      const name = line.trim().split(/\s+/, 1)[0];
      if (/^wealth-farm-manager[\w.-]*\.service$/.test(name)) units.add(name);
    }
  }
  for (const name of units) {
    const binding = systemctl(["show", "--property=ExecStart", "--value", name]);
    if (binding.includes(`${runtimeRoot}/node/main.ts`)) throw new Error(`Update the stopped unit ${name} to the Wealth Farm host entry before syncing.`);
    if (binding.includes(projectEntry)) {
      const expected = binding.match(/ manager serve --config (\/[\w./-]+) ; ignore_errors=no ; /);
      if (!expected) throw new Error(`Cannot verify the config of the bound unit ${name}; sync stopped.`);
      configs.add(expected[1]);
    }
  }
  return configs;
}

async function copySource(source, target, root, manifest) {
  const info = await lstat(source);
  if (info.isDirectory()) {
    await mkdir(target, { recursive: true, mode: 0o755 });
    for (const name of (await readdir(source)).sort()) {
      if (name === ".git" || name === "node_modules" || /^\.env(?:\.|$)|\.(?:key|pem)$/i.test(name)) {
        throw new Error(`Refusing to deploy a checkout, installed dependency or possible credential: ${path.join(source, name)}`);
      }
      await copySource(path.join(source, name), path.join(target, name), root, manifest);
    }
  } else if (info.isFile()) {
    await mkdir(path.dirname(target), { recursive: true, mode: 0o755 });
    await copyFile(source, target);
    await chown(target, 0, 0);
    await chmod(target, 0o644 | (info.mode & 0o111));
    manifest.push([path.relative(root, target), createHash("sha256").update(await readFile(target)).digest("hex")]);
  } else {
    throw new Error(`Refusing to deploy a link or special file: ${source}`);
  }
}

async function hasManagedRuntime(destination) {
  const info = await lstat(destination).catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (!info) return false;
  const source = path.join(destination, "src");
  if (!info.isDirectory() || (await readdir(destination)).sort().join("/") !== "agent_loop/src" ||
      !(await lstat(path.join(destination, "agent_loop"))).isDirectory() ||
      !(await lstat(source)).isDirectory()) {
    throw new Error(`Refusing to replace a directory not dedicated to the Manager runtime: ${destination}`);
  }
  const contents = (await readdir(source)).sort().join("/");
  if (!["ai_harness", "oneStopAgent", "ai_harness/oneStopAgent"].includes(contents) ||
      (contents.includes("oneStopAgent") && !(await lstat(path.join(source, "oneStopAgent"))).isDirectory())) {
    throw new Error(`Refusing to replace a directory not dedicated to the Manager runtime: ${destination}`);
  }
  if (contents.includes("ai_harness")) {
    const contract = "ai_harness/manager/review_contract";
    const managerContents = contents === "ai_harness" ? ["review_contract/runtime"] : ["review_contract", "review_contract/runtime"];
    for (const [relative, allowed] of [["ai_harness", ["manager"]], ["ai_harness/manager", managerContents], [contract, ["package.json/protocol.ts"]]]) {
      if (!(await lstat(path.join(source, relative))).isDirectory() || !allowed.includes((await readdir(path.join(source, relative))).sort().join("/"))) {
        throw new Error(`Refusing to replace unexpected runtime files: ${relative}`);
      }
    }
    for (const name of ["package.json", "protocol.ts"]) {
      if (!(await lstat(path.join(source, contract, name))).isFile()) throw new Error("Invalid review protocol in the deployed runtime.");
    }
    if ((await readdir(path.join(source, "ai_harness/manager"))).includes("runtime")) {
      const runtime = path.join(source, "ai_harness/manager/runtime");
      if (!(await lstat(runtime)).isDirectory() || !(await lstat(path.join(runtime, "wealth-farm-runtime.json"))).isFile()) {
        throw new Error("Missing project runtime manifest in the deployed runtime.");
      }
    }
  }
  return true;
}

async function checkExternalLayout(config, boundConfigs, runtimeRoot) {
  const candidates = new Set([config, ...boundConfigs]);
  if (runtimeRoot === "/opt/wealth-farm/agent_loop") {
    candidates.add("/etc/wealth-farm/manager.json");
    candidates.add("/etc/wealth-farm/manager-formal/manager.json");
    candidates.add("/etc/wealth-farm/manager-calendar/manager.json");
  }
  for (const file of candidates) {
    const exists = await lstat(file).catch((error) => {
      if (error.code !== "ENOENT" || boundConfigs.has(file)) throw error;
    });
    if (!exists) continue;
    const layout = await inspectUpgradeLayout(file, runtimeRoot);
    if (!layout.ok) throw new Error(`Move the configured paths out of the deployment before syncing ${file}: ${layout.issues.map(({ field }) => field).join(", ")}`);
  }
}

async function syncRuntime(source, runtimeRoot, unit, sourceHead, sourceState, config) {
  if (process.getuid?.() !== 0) throw new Error("Run sync-runtime as WSL root.");
  if (!runtimeRoot || runtimeRoot !== path.resolve(runtimeRoot) || path.basename(runtimeRoot) !== "agent_loop") {
    throw new Error("RuntimeRoot must be an absolute, normalized path ending in /agent_loop.");
  }
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sourceHead) || !["clean", "modified"].includes(sourceState)) {
    throw new Error("Expected the source checkout Git HEAD and state from manager.ps1.");
  }
  if (!config || !path.isAbsolute(config)) throw new Error("Expected the absolute Linux configuration path from manager.ps1.");
  const destination = path.dirname(runtimeRoot);
  const parent = path.dirname(destination);
  if (destination === parent || await realpath(parent) !== parent) throw new Error("Use a dedicated runtime directory under a real Linux directory.");
  const parentInfo = await lstat(parent);
  if (parentInfo.uid !== 0 || (parentInfo.mode & 0o022) !== 0) throw new Error("The runtime parent must be root-owned and not writable by other users.");
  await checkDataDirectory(parent);
  await checkExternalLayout(config, requireStopped(unit, runtimeRoot), runtimeRoot);
  const existing = await hasManagedRuntime(destination);
  const work = await mkdtemp(path.join(parent, ".wealth-farm-runtime-"));
  const staged = path.join(work, "next");
  const previous = path.join(work, "previous");
  let saved = false;
  try {
    const manifest = [];
    for (const relative of runtimeFiles) await copySource(path.join(source, relative), path.join(staged, relative), staged, manifest);
    const sha256 = createHash("sha256").update(JSON.stringify(manifest)).digest("hex");
    const adapter = path.join(staged, "src/ai_harness/manager/runtime");
    await writeFile(path.join(adapter, "wealth-farm-runtime.json"), JSON.stringify({ sha256, sourceHead, sourceState }), { flag: "wx", mode: 0o644 });
    execFileSync(process.execPath, ["--experimental-strip-types", path.join(staged, "agent_loop/node/main.ts"), "--help"], { stdio: ["ignore", "ignore", "inherit"] });
    execFileSync(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", path.join(adapter, "main.ts"), "manager", "owner-review", "--help"], { stdio: ["ignore", "ignore", "inherit"] });
    await checkExternalLayout(config, requireStopped(unit, runtimeRoot), runtimeRoot);
    if (existing) {
      await rename(destination, previous);
      saved = true;
    }
    try {
      await rename(staged, destination);
    } catch (error) {
      if (saved) {
        await rename(previous, destination);
        saved = false;
      }
      throw error;
    }
    console.log(`Synced runtime: ${runtimeRoot}`);
    console.log(`Runtime SHA-256: ${sha256}; source HEAD: ${sourceHead} (${sourceState})`);
    if (saved) console.log(`Previous runtime: ${previous}`);
  } finally {
    if (!saved) await rm(work, { recursive: true, force: true });
  }
}

try {
  await syncRuntime(...process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}