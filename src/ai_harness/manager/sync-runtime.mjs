import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, chown, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { checkDataDirectory } from "../../../agent_loop/node/platform.ts";

const runtimeFiles = [
  "agent_loop/package.json",
  "agent_loop/node",
  "agent_loop/src",
  "agent_loop/skills",
  "src/oneStopAgent/package.json",
  "src/oneStopAgent/agentLoop.ts",
  "src/oneStopAgent/host.ts",
  "src/ai_harness/manager/review_contract/package.json",
  "src/ai_harness/manager/review_contract/protocol.ts",
];

function requireStopped(unit, runtimeRoot) {
  const systemctl = (args) => execFileSync("/usr/bin/systemctl", [...args, "--no-pager"], { encoding: "utf8", timeout: 5_000 }).trim();
  const state = systemctl(["show", "--property=ActiveState", "--value", unit]);
  if (state !== "inactive") throw new Error(`Stop ${unit} before syncing the runtime (state: ${state}).`);
  if (runtimeRoot === "/opt/wealth-farm/agent_loop" && systemctl(["list-units", "wealth-farm-manager*.service", "--type=service",
    "--state=active,activating,deactivating,reloading", "--no-legend", "--plain"])) {
    throw new Error("Stop all Wealth Farm Manager services before replacing the shared runtime.");
  }
}

async function copySource(source, target, root, manifest) {
  const info = await lstat(source);
  if (info.isDirectory()) {
    await mkdir(target, { recursive: true, mode: 0o755 });
    for (const name of (await readdir(source)).sort()) {
      if (name.startsWith(".git") || name === "node_modules" || /^\.env(?:\.|$)|\.(?:key|pem)$/i.test(name)) continue;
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
      !(await lstat(source)).isDirectory() ||
      !["oneStopAgent", "ai_harness/oneStopAgent"].includes((await readdir(source)).sort().join("/")) ||
      !(await lstat(path.join(source, "oneStopAgent"))).isDirectory()) {
    throw new Error(`Refusing to replace a directory not dedicated to the Manager runtime: ${destination}`);
  }
  if ((await readdir(source)).includes("ai_harness")) {
    const contract = "ai_harness/manager/review_contract";
    for (const [relative, entries] of [["ai_harness", "manager"], ["ai_harness/manager", "review_contract"], [contract, "package.json/protocol.ts"]]) {
      if (!(await lstat(path.join(source, relative))).isDirectory() || (await readdir(path.join(source, relative))).sort().join("/") !== entries) {
        throw new Error(`Refusing to replace unexpected runtime files: ${relative}`);
      }
    }
    for (const name of ["package.json", "protocol.ts"]) {
      if (!(await lstat(path.join(source, contract, name))).isFile()) throw new Error("Invalid review protocol in the deployed runtime.");
    }
  }
  return true;
}

async function syncRuntime(source, runtimeRoot, unit, sourceHead, sourceState) {
  if (process.getuid?.() !== 0) throw new Error("Run sync-runtime as WSL root.");
  if (!runtimeRoot || runtimeRoot !== path.resolve(runtimeRoot) || path.basename(runtimeRoot) !== "agent_loop") {
    throw new Error("RuntimeRoot must be an absolute, normalized path ending in /agent_loop.");
  }
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sourceHead) || !["clean", "modified"].includes(sourceState)) {
    throw new Error("Expected the source checkout Git HEAD and state from manager.ps1.");
  }
  const destination = path.dirname(runtimeRoot);
  const parent = path.dirname(destination);
  if (destination === parent || await realpath(parent) !== parent) throw new Error("Use a dedicated runtime directory under a real Linux directory.");
  const parentInfo = await lstat(parent);
  if (parentInfo.uid !== 0 || (parentInfo.mode & 0o022) !== 0) throw new Error("The runtime parent must be root-owned and not writable by other users.");
  await checkDataDirectory(parent);
  requireStopped(unit, runtimeRoot);
  const existing = await hasManagedRuntime(destination);
  const work = await mkdtemp(path.join(parent, ".wealth-farm-runtime-"));
  const staged = path.join(work, "next");
  const previous = path.join(work, "previous");
  let saved = false;
  try {
    const manifest = [];
    for (const relative of runtimeFiles) await copySource(path.join(source, relative), path.join(staged, relative), staged, manifest);
    const sha256 = createHash("sha256").update(JSON.stringify(manifest)).digest("hex");
    await writeFile(path.join(staged, "agent_loop", "wealth-farm-runtime.json"), JSON.stringify({ sha256, sourceHead, sourceState }), { mode: 0o644 });
    execFileSync(process.execPath, ["--experimental-strip-types", path.join(staged, "agent_loop/node/main.ts"), "--help"], { stdio: ["ignore", "ignore", "inherit"] });
    execFileSync(process.execPath, ["--experimental-strip-types", path.join(staged, "src/oneStopAgent/host.ts")], { stdio: ["ignore", "ignore", "inherit"] });
    execFileSync(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", path.join(staged, "agent_loop/node/main.ts"), "manager", "owner-review", "--help"], { stdio: ["ignore", "ignore", "inherit"] });
    requireStopped(unit, runtimeRoot);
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