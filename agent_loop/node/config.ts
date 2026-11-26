import { readFile } from "node:fs/promises";
import path from "node:path";
import { validateHealthSource, validateTunables, type HealthSource, type ManagerSettings, type ProjectProfile, type RepoDependency } from "../src/index.ts";

// The git repository developer workers copy, and where their result branches go.
export type RepositoryConfig = {
  readonly path: string;
  readonly project?: ProjectProfile;
  // Extra paths kept out of the copy, as regular expressions on repository-relative paths.
  readonly exclude: readonly RegExp[];
  readonly dependencies: readonly RepoDependency[];
};

export type HttpMonitorConfig = Omit<HealthSource, "check"> & { readonly url: string };

export type ManagerConfig = ManagerSettings & {
  // Name recorded for the owner's reviews and merges.
  readonly owner: string;
  readonly workerMaxTurns: number;
  readonly workerMaxToolCalls: number;
  readonly workerMaxMinutes: number;
  readonly stopGraceSec: number;
  readonly calendarReports?: boolean;
  // Repository directories where reviewed test-only changes may land in the working copy.
  readonly landTests: readonly string[];
  // Facts about this deployment for the manager's instructions, one per line.
  readonly environment: readonly string[];
  readonly monitors: readonly HttpMonitorConfig[];
};

export type HostConfig = {
  readonly model: {
    readonly api: "responses" | "chat";
    readonly baseUrl: string;
    readonly model: string;
    readonly apiKeyEnv?: string;
    readonly headersEnv: Readonly<Record<string, string>>;
    readonly reasoningEffort?: string;
  };
  readonly dataDir: string;
  readonly skills: readonly string[];
  readonly network: boolean;
  readonly instructions: string;
  readonly repository?: RepositoryConfig;
  readonly manager?: ManagerConfig;
};

function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError(`${label} must be an object`);
  return value as Record<string, unknown>;
}

function keys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  if (Object.keys(value).some((key) => !allowed.includes(key))) throw new TypeError(`${label} contains an unsupported field`);
}

function text(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim() || value.includes("\0")) throw new TypeError(`${label} must be a non-empty string`);
  return value;
}

function envName(value: unknown, label: string): string {
  const name = text(value, label);
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new TypeError(`${label} must name an environment variable`);
  return name;
}

function linuxPath(value: unknown, base: string, label: string): string {
  const input = text(value, label);
  if (input.includes("\\") || /^[A-Za-z]:/.test(input)) throw new TypeError(`${label} must use a Linux path inside WSL2`);
  return path.resolve(base, input);
}

export function parseHostConfig(value: unknown, configDirectory: string): HostConfig {
  const config = record(value, "config");
  keys(config, ["model", "dataDir", "skills", "network", "instructions", "repository", "manager"], "config");
  const model = record(config.model, "model");
  keys(model, ["api", "baseUrl", "model", "apiKeyEnv", "headersEnv", "reasoningEffort"], "model");
  const api = model.api ?? "responses";
  if (api !== "responses" && api !== "chat") throw new TypeError("model.api must be responses or chat");
  let url: URL;
  try {
    url = new URL(text(model.baseUrl, "model.baseUrl"));
  } catch {
    throw new TypeError("model.baseUrl must be an HTTP(S) URL without credentials, query or fragment");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new TypeError("model.baseUrl must be an HTTP(S) URL without credentials, query or fragment");
  }
  const headersEnv: Record<string, string> = {};
  for (const [header, variable] of Object.entries(model.headersEnv === undefined ? {} : record(model.headersEnv, "model.headersEnv"))) {
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(header)) throw new TypeError("model.headersEnv contains an invalid header name");
    headersEnv[header] = envName(variable, "model.headersEnv value");
  }
  const dataDir = linuxPath(config.dataDir ?? ".agent-loop", configDirectory, "dataDir");
  if (/^\/mnt\/[a-z](?:\/|$)/i.test(dataDir)) throw new TypeError("dataDir must be on the WSL2 Linux filesystem, not a Windows drive under /mnt");
  if (config.skills !== undefined && !Array.isArray(config.skills)) throw new TypeError("skills must be an array of Linux paths");
  if (config.network !== undefined && typeof config.network !== "boolean") throw new TypeError("network must be a boolean");
  if (config.instructions !== undefined && typeof config.instructions !== "string") throw new TypeError("instructions must be a string");
  const manager = config.manager === undefined ? undefined : parseManager(config.manager);
  if (manager?.calendarReports && (manager.run || manager.discovery || config.network || config.repository !== undefined || manager.monitors.length)) {
    throw new TypeError("manager.calendarReports requires a dedicated stopped configuration without discovery, network, repository or monitors");
  }
  return {
    model: {
      api,
      baseUrl: url.href.replace(/\/$/, ""),
      model: text(model.model, "model.model"),
      ...(model.apiKeyEnv === undefined ? {} : { apiKeyEnv: envName(model.apiKeyEnv, "model.apiKeyEnv") }),
      headersEnv,
      ...(model.reasoningEffort === undefined ? {} : { reasoningEffort: text(model.reasoningEffort, "model.reasoningEffort") }),
    },
    dataDir,
    skills: ((config.skills ?? []) as unknown[]).map((entry) => linuxPath(entry, configDirectory, "skills entry")),
    network: config.network ?? false,
    instructions: config.instructions ?? "",
    ...(config.repository === undefined ? {} : { repository: parseRepository(config.repository, configDirectory) }),
    ...(manager ? { manager } : {}),
  };
}

function textList(value: unknown, label: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new TypeError(`${label} must be an array of strings`);
  return value.map((item) => text(item, `${label} entry`));
}

function parseRepository(value: unknown, configDirectory: string): RepositoryConfig {
  const repository = record(value, "repository");
  keys(repository, ["path", "project", "exclude", "dependencies"], "repository");
  let project: ProjectProfile | undefined;
  if (repository.project !== undefined) {
    const raw = record(repository.project, "repository.project");
    keys(raw, ["name", "layout", "unreachable", "absent", "toolchain"], "repository.project");
    const optional = (key: string) => (raw[key] === undefined ? {} : { [key]: text(raw[key], `repository.project.${key}`) });
    project = { name: text(raw.name, "repository.project.name"), ...optional("layout"), ...optional("unreachable"), ...optional("absent"), ...optional("toolchain") };
  }
  const exclude = textList(repository.exclude, "repository.exclude").map((source) => {
    try {
      return new RegExp(source);
    } catch {
      throw new TypeError(`repository.exclude has an invalid regular expression: ${source}`);
    }
  });
  if (repository.dependencies !== undefined && !Array.isArray(repository.dependencies)) throw new TypeError("repository.dependencies must be an array");
  const dependencies = ((repository.dependencies ?? []) as unknown[]).map((item) => {
    const dependency = record(item, "repository.dependencies entry");
    keys(dependency, ["source", "target", "link"], "repository.dependencies entry");
    const target = text(dependency.target, "dependency target");
    if (!path.posix.isAbsolute(target)) throw new TypeError("dependency target must be an absolute path inside the sandbox");
    const link = dependency.link === undefined ? undefined : text(dependency.link, "dependency link");
    if (link !== undefined && (link.includes("/") || link === "." || link === "..")) throw new TypeError("dependency link must be a file name in repo/");
    return { source: linuxPath(dependency.source, configDirectory, "dependency source"), target, ...(link ? { link } : {}) };
  });
  return { path: linuxPath(repository.path, configDirectory, "repository.path"), ...(project ? { project } : {}), exclude, dependencies };
}

const MANAGER_DEFAULTS = {
  run: true,
  wakeIntervalMin: 60,
  discovery: true,
  concurrency: 2,
  pauseAbovePendingReports: 5,
  maxNotificationsPerDay: 3,
  explorationShare: 0.2,
  workerMaxTurns: 200,
  workerMaxToolCalls: 2000,
  workerMaxMinutes: 120,
  stopGraceSec: 90,
};

function parseMonitors(value: unknown): HttpMonitorConfig[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new TypeError("manager.monitors must be an array");
  const seen = new Set<string>();
  return value.map((entry) => {
    const raw = record(entry, "manager.monitors entry");
    keys(raw, ["id", "url", "intervalMs", "timeoutMs", "staleAfterMs"], "manager.monitors entry");
    const id = text(raw.id, "monitor id");
    const source = { id, intervalMs: raw.intervalMs as number, timeoutMs: raw.timeoutMs as number, staleAfterMs: raw.staleAfterMs as number };
    validateHealthSource(source);
    if (seen.has(id)) throw new TypeError(`duplicate monitor id: ${id}`);
    seen.add(id);
    const urlError = "monitor url must be an HTTP(S) URL without credentials, query or fragment";
    let url: URL;
    try { url = new URL(text(raw.url, "monitor url")); } catch { throw new TypeError(urlError); }
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new TypeError(urlError);
    return { ...source, url: url.href };
  });
}

function parseManager(value: unknown): ManagerConfig {
  const manager = record(value, "manager");
  keys(manager, ["owner", "landTests", "environment", "monitors", "calendarReports", ...Object.keys(MANAGER_DEFAULTS)], "manager");
  if (manager.calendarReports !== undefined && typeof manager.calendarReports !== "boolean") throw new TypeError("manager.calendarReports must be true or false");
  const settings: Record<string, unknown> = { ...MANAGER_DEFAULTS, ...manager };
  for (const key of ["run", "discovery"]) if (typeof settings[key] !== "boolean") throw new TypeError(`manager.${key} must be true or false`);
  for (const key of ["wakeIntervalMin", "concurrency", "pauseAbovePendingReports", "maxNotificationsPerDay", "workerMaxTurns", "workerMaxToolCalls", "workerMaxMinutes", "stopGraceSec"]) {
    if (!Number.isInteger(settings[key]) || (settings[key] as number) < 1) throw new TypeError(`manager.${key} must be a positive integer`);
  }
  const share = settings.explorationShare;
  if (typeof share !== "number" || !(share >= 0 && share <= 1)) throw new TypeError("manager.explorationShare must be a number from 0 to 1");
  validateTunables({ wakeIntervalMin: settings.wakeIntervalMin as number, concurrency: settings.concurrency as number });
  const landTests = textList(manager.landTests, "manager.landTests");
  if (landTests.some((directory) => !directory.endsWith("/") || directory.startsWith("/") || directory.split("/").includes(".."))) {
    throw new TypeError("manager.landTests entries must be repository-relative directories ending in /");
  }
  return {
    ...(settings as typeof MANAGER_DEFAULTS),
    owner: text(manager.owner ?? "owner", "manager.owner"),
    ...(manager.calendarReports === true ? { calendarReports: true } : {}),
    landTests,
    environment: textList(manager.environment, "manager.environment"),
    monitors: parseMonitors(manager.monitors),
  };
}

export async function readHostConfig(file: string): Promise<HostConfig> {
  let value: unknown;
  try {
    value = JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    if (error instanceof SyntaxError) throw new TypeError("config must contain valid JSON");
    throw error;
  }
  return parseHostConfig(value, path.dirname(path.resolve(file)));
}

export function modelCredentials(config: HostConfig, env: Readonly<Record<string, string | undefined>>): { apiKey?: string; headers: Record<string, string> } {
  const required = (name: string): string => {
    const value = env[name];
    if (!value?.trim()) throw new TypeError(`required environment variable is missing: ${name}`);
    if (/[\r\n]/.test(value)) throw new TypeError(`environment variable contains a newline: ${name}`);
    return value;
  };
  return {
    ...(config.model.apiKeyEnv ? { apiKey: required(config.model.apiKeyEnv) } : {}),
    headers: Object.fromEntries(Object.entries(config.model.headersEnv).map(([header, name]) => [header, required(name)])),
  };
}