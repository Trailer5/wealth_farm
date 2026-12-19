import { lstat, mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseHostConfig as parseAgentConfig, type HostConfig as AgentConfig, type ManagerConfig as AgentManagerConfig } from "../../../../agent_loop/node/config.ts";
import { ManagerStore, writeFileAtomic } from "../../../../agent_loop/src/index.ts";

export const PILOT_CONFIG = "/etc/wealth-farm/manager.json";
export const PROJECT_ROOT = path.resolve(fileURLToPath(new URL("../../../../", import.meta.url)));
export const FORMAL_CONFIG = path.join(PROJECT_ROOT, ".manager/manager.json");
export type ManagerConfig = AgentManagerConfig & { readonly calendarReports?: boolean; readonly calendarWork?: boolean; readonly localResearch?: boolean;
  readonly publicGitHub?: boolean; readonly localNotices?: boolean; readonly workProgram?: boolean; readonly minInfoReportGapMinutes?: number };
export type HostConfig = Omit<AgentConfig, "manager"> & { readonly manager?: ManagerConfig };

export function parseHostConfig(value: unknown, directory: string): HostConfig {
  if (!value || typeof value !== "object" || Array.isArray(value) || !("manager" in value) ||
      !value.manager || typeof value.manager !== "object" || Array.isArray(value.manager)) return parseAgentConfig(value, directory);
  const { calendarReports, calendarWork, localResearch, publicGitHub, localNotices, workProgram, minInfoReportGapMinutes, ...manager } = value.manager as Record<string, unknown>;
  if (localResearch !== undefined && typeof localResearch !== "boolean") throw new TypeError("manager.localResearch must be true or false");
  if (calendarReports !== undefined && typeof calendarReports !== "boolean") throw new TypeError("manager.calendarReports must be true or false");
  if (calendarWork !== undefined && typeof calendarWork !== "boolean") throw new TypeError("manager.calendarWork must be true or false");
  if (publicGitHub !== undefined && typeof publicGitHub !== "boolean") throw new TypeError("manager.publicGitHub must be true or false");
  if (localNotices !== undefined && typeof localNotices !== "boolean") throw new TypeError("manager.localNotices must be true or false");
  if (workProgram !== undefined && typeof workProgram !== "boolean") throw new TypeError("manager.workProgram must be true or false");
  if (minInfoReportGapMinutes !== undefined && (typeof minInfoReportGapMinutes !== "number" ||
      !Number.isInteger(minInfoReportGapMinutes) || minInfoReportGapMinutes < 0 || minInfoReportGapMinutes > 1440)) {
    throw new TypeError("manager.minInfoReportGapMinutes must be an integer from 0 to 1440");
  }
  const config = parseAgentConfig({ ...value, manager }, directory);
  if (!config.manager) return config;
  if (workProgram && !config.repository) throw new TypeError("manager.workProgram requires an isolated delivery repository");
  if (calendarReports && (calendarWork || localResearch || publicGitHub || localNotices || config.manager.run || config.manager.discovery || config.network || config.repository || config.manager.monitors.length)) {
    throw new TypeError("manager.calendarReports requires a dedicated stopped configuration without discovery, network, repository or monitors");
  }
  return { ...config, manager: { ...config.manager, ...(calendarReports && { calendarReports }),
    ...(calendarWork && { calendarWork }), ...(localResearch && { localResearch }), ...(publicGitHub && { publicGitHub }), ...(localNotices && { localNotices }),
    ...(workProgram && { workProgram }),
    ...(minInfoReportGapMinutes !== undefined && { minInfoReportGapMinutes }) } };
}

async function readConfigJson(file: string): Promise<unknown> {
  const text = await readFile(file, "utf8");
  try { return JSON.parse(text); }
  catch { throw new TypeError("config must contain valid JSON"); }
}

export async function readHostConfig(file: string): Promise<HostConfig> {
  return parseHostConfig(await readConfigJson(file), path.dirname(path.resolve(file)));
}

async function resolvedLocation(location: string): Promise<string> {
  try { return await realpath(location); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const info = await lstat(location).catch((failure: NodeJS.ErrnoException) => {
      if (failure.code !== "ENOENT") throw failure;
    });
    const parent = path.dirname(location);
    if (parent === location || info?.isSymbolicLink()) throw error;
    return path.join(await resolvedLocation(parent), path.basename(location));
  }
}

export async function initializeManagerBrief(config: HostConfig) {
  if (requireManager(config).calendarReports) throw new Error("Calendar-only state cannot host research duties");
  const store = new ManagerStore(path.join(config.dataDir, "manager"));
  if (await resolvedLocation(store.root) !== store.root) throw new Error("Refusing linked Manager state");
  await mkdir(store.root, { recursive: true, mode: 0o700 });
  const created: string[] = [];
  for (const file of [store.paths.objectives, store.paths.duties]) {
    const template = new URL(`../defaults/${path.basename(file)}`, import.meta.url);
    try {
      await writeFile(file, await readFile(template), { flag: "wx", mode: 0o600 });
      created.push(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (!(await lstat(file)).isFile()) throw new Error(`Expected a regular Manager file: ${file}`);
    }
  }
  await store.readDuties();
  return created;
}

function includesPath(directory: string, location: string): boolean {
  const relative = path.relative(directory, location);
  return !path.isAbsolute(relative) && relative.split(path.sep)[0] !== "..";
}

export async function inspectUpgradeLayout(file: string, runtimeRoot = fileURLToPath(new URL("../../../../agent_loop", import.meta.url))) {
  if (runtimeRoot !== path.resolve(runtimeRoot) || path.basename(runtimeRoot) !== "agent_loop") {
    throw new TypeError("runtime root must be an absolute normalized path ending in /agent_loop");
  }
  const deployment = path.dirname(runtimeRoot);
  if (deployment === path.dirname(deployment)) throw new TypeError("use a dedicated deployment directory");
  const resolvedDeployment = await resolvedLocation(deployment);
  const config = await readHostConfig(file);
  const fields = [
    { field: "config", location: path.resolve(file) },
    { field: "dataDir", location: config.dataDir },
    ...config.skills.map((location) => ({ field: "skills", location })),
    ...(config.sandbox?.runcBinary ? [{ field: "sandbox.runcBinary", location: config.sandbox.runcBinary }] : []),
    ...(config.repository ? [{ field: "repository.path", location: config.repository.path },
      ...config.repository.dependencies.map(({ source: location }) => ({ field: "repository.dependencies", location }))] : []),
  ];
  const issues: typeof fields = [];
  for (const entry of fields) {
    const resolved = await resolvedLocation(entry.location);
    const privateRoot = path.dirname(FORMAL_CONFIG);
    if (deployment === PROJECT_ROOT && path.resolve(file) === FORMAL_CONFIG &&
      (entry.field === "config" || entry.field === "dataDir") && includesPath(privateRoot, entry.location) && includesPath(privateRoot, resolved)) continue;
    const bundled = entry.field === "skills" && entry.location === path.join(runtimeRoot, "skills") &&
      resolved === path.join(resolvedDeployment, "agent_loop", "skills");
    if (!bundled && (includesPath(deployment, entry.location) || includesPath(resolvedDeployment, resolved))) issues.push(entry);
  }
  return { ok: !issues.length, runtime: runtimeRoot, deployment, issues };
}

export function requireManager(config: HostConfig): ManagerConfig {
  if (!config.manager) throw new TypeError("the config has no manager section");
  return config.manager;
}

export async function updateManagerConfig(file: string, patch: Readonly<Record<string, unknown>>): Promise<HostConfig> {
  const raw = await readConfigJson(file) as { manager?: Record<string, unknown> };
  raw.manager = { ...raw.manager, ...patch };
  const updated = parseHostConfig(raw, path.dirname(path.resolve(file)));
  await writeFileAtomic(file, `${JSON.stringify(raw, null, 2)}\n`, (await stat(file)).mode & 0o777);
  return updated;
}