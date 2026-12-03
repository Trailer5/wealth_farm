import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertContextBudget, DEFAULT_SANDBOX_USER, validateHealthSource, validateTunables, type BubblewrapExecutorOptions, type ContextBudget, type EgressProxyOptions, type HealthSource, type HistoryLimits, type ManagerDevelopmentPolicy, type ManagerSettings, type ProjectProfile, type RepoDependency, type RepoSnapshotOptions, type RunLimits } from "../src/index.ts";

// The git repository developer workers copy, and where their result branches go.
export type RepositoryConfig = Pick<RepoSnapshotOptions, "identity" | "maxFileBytes" | "maxTotalBytes"> & {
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
  readonly cycleLimits?: Partial<RunLimits>;
  readonly developmentPolicy?: ManagerDevelopmentPolicy;
  readonly stopGraceSec: number;
  // Repository directories where reviewed test-only changes may land in the working copy.
  readonly landTests: readonly string[];
  // Facts about this deployment for the manager's instructions, one per line.
  readonly environment: readonly string[];
  readonly monitors: readonly HttpMonitorConfig[];
};

export type ModelConfig = {
  readonly api: "responses" | "chat";
  readonly baseUrl: string;
  readonly model: string;
  readonly apiKeyEnv?: string;
  readonly headersEnv: Readonly<Record<string, string>>;
  readonly reasoningEffort?: string;
  readonly requestTimeoutMs?: number;
  readonly maxRetries?: number;
  readonly maxOutputTokens?: number;
};

const SANDBOX_BINARIES = { bwrapBinary: "/usr/bin/bwrap", systemdRunBinary: "/usr/bin/systemd-run", systemctlBinary: "/usr/bin/systemctl" };
const SANDBOX_BINARY_FIELDS = Object.keys(SANDBOX_BINARIES) as (keyof typeof SANDBOX_BINARIES)[];
const SANDBOX_RESOURCES = ["memoryMb", "tasksMax", "cpuQuotaPercent", "tmpfsMb", "maxFileMb"] as const;
type SandboxConfig = Pick<BubblewrapExecutorOptions, keyof typeof SANDBOX_BINARIES | (typeof SANDBOX_RESOURCES)[number]> & { readonly user: typeof DEFAULT_SANDBOX_USER };
type EgressConfig = Pick<EgressProxyOptions, "denyCidrs" | "connectTimeoutMs" | "idleTimeoutMs">;

export type HostConfig = {
  readonly model: ModelConfig;
  readonly lightModel?: ModelConfig;
  readonly dataDir: string;
  readonly skills: readonly string[];
  readonly network: boolean;
  readonly sandbox?: SandboxConfig;
  readonly egress?: EgressConfig;
  readonly instructions: string;
  readonly contextBudget?: ContextBudget | null;
  readonly historyLimits?: Partial<HistoryLimits>;
  readonly maxStoredAnswerChars?: number;
  readonly maxConversationMessages?: number;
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

function integers<Key extends string>(value: Record<string, unknown>, fields: readonly Key[], label: string, min = 1): Partial<Record<Key, number>> {
  const parsed: Partial<Record<Key, number>> = {};
  for (const field of fields) {
    const option = value[field];
    if (option === undefined) continue;
    if (typeof option !== "number" || !Number.isSafeInteger(option) || option < min) throw new TypeError(`${label}.${field} must be an integer of at least ${min}`);
    parsed[field] = option;
  }
  return parsed;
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

function parseModelConfig(value: unknown, label: string): ModelConfig {
  const model = record(value, label);
  keys(model, ["api", "baseUrl", "model", "apiKeyEnv", "headersEnv", "reasoningEffort", "requestTimeoutMs", "maxRetries", "maxOutputTokens"], label);
  const api = model.api ?? "responses";
  if (api !== "responses" && api !== "chat") throw new TypeError(`${label}.api must be responses or chat`);
  let url: URL;
  try {
    url = new URL(text(model.baseUrl, `${label}.baseUrl`));
  } catch {
    throw new TypeError(`${label}.baseUrl must be an HTTP(S) URL without credentials, query or fragment`);
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new TypeError(`${label}.baseUrl must be an HTTP(S) URL without credentials, query or fragment`);
  }
  const headersEnv: Record<string, string> = {};
  for (const [header, variable] of Object.entries(model.headersEnv === undefined ? {} : record(model.headersEnv, `${label}.headersEnv`))) {
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(header)) throw new TypeError(`${label}.headersEnv contains an invalid header name`);
    headersEnv[header] = envName(variable, `${label}.headersEnv value`);
  }
  return {
    api, baseUrl: url.href.replace(/\/$/, ""), model: text(model.model, `${label}.model`), headersEnv,
    ...integers(model, ["requestTimeoutMs", "maxOutputTokens"], label),
    ...integers(model, ["maxRetries"], label, 0),
    ...(model.apiKeyEnv === undefined ? {} : { apiKeyEnv: envName(model.apiKeyEnv, `${label}.apiKeyEnv`) }),
    ...(model.reasoningEffort === undefined ? {} : { reasoningEffort: text(model.reasoningEffort, `${label}.reasoningEffort`) }),
  };
}

export function parseHostConfig(value: unknown, configDirectory: string): HostConfig {
  const config = record(value, "config");
  keys(config, ["model", "lightModel", "dataDir", "skills", "network", "sandbox", "egress", "instructions", "contextBudget", "historyLimits", "maxStoredAnswerChars", "maxConversationMessages", "repository", "manager"], "config");
  const model = parseModelConfig(config.model, "model");
  const dataDir = linuxPath(config.dataDir ?? ".agent-loop", configDirectory, "dataDir");
  if (/^\/mnt\/[a-z](?:\/|$)/i.test(dataDir)) throw new TypeError("dataDir must be on the WSL2 Linux filesystem, not a Windows drive under /mnt");
  if (config.skills !== undefined && !Array.isArray(config.skills)) throw new TypeError("skills must be an array of Linux paths");
  if (config.network !== undefined && typeof config.network !== "boolean") throw new TypeError("network must be a boolean");
  if (config.instructions !== undefined && typeof config.instructions !== "string") throw new TypeError("instructions must be a string");
  const historyLimits = config.historyLimits === undefined ? undefined : record(config.historyLimits, "historyLimits");
  if (historyLimits) keys(historyLimits, ["maxChars", "maxMessages"], "historyLimits");
  const retention = integers(config, ["maxStoredAnswerChars", "maxConversationMessages"], "config");
  if (retention.maxConversationMessages !== undefined && retention.maxConversationMessages % 2 !== 0) throw new TypeError("maxConversationMessages must be even");
  return {
    model,
    ...(config.lightModel === undefined ? {} : { lightModel: parseModelConfig(config.lightModel, "lightModel") }),
    dataDir,
    skills: ((config.skills ?? []) as unknown[]).map((entry) => linuxPath(entry, configDirectory, "skills entry")),
    network: config.network ?? false,
    ...(config.sandbox === undefined ? {} : { sandbox: parseSandbox(config.sandbox, configDirectory) }),
    ...(config.egress === undefined ? {} : { egress: parseEgress(config.egress) }),
    instructions: config.instructions ?? "",
    ...(config.contextBudget === undefined ? {} : { contextBudget: parseContextBudget(config.contextBudget) }),
    ...(historyLimits ? { historyLimits: integers(historyLimits, ["maxChars", "maxMessages"], "historyLimits", 0) } : {}),
    ...retention,
    ...(config.repository === undefined ? {} : { repository: parseRepository(config.repository, configDirectory) }),
    ...(config.manager === undefined ? {} : { manager: parseManager(config.manager) }),
  };
}

export function sandboxOptions(config?: HostConfig): SandboxConfig {
  return { ...SANDBOX_BINARIES, user: DEFAULT_SANDBOX_USER, ...config?.sandbox };
}

function parseSandbox(value: unknown, directory: string): SandboxConfig {
  const raw = record(value, "sandbox");
  keys(raw, [...SANDBOX_BINARY_FIELDS, ...SANDBOX_RESOURCES, "uid", "gid"], "sandbox");
  const user = { ...DEFAULT_SANDBOX_USER, ...integers(raw, ["uid", "gid"], "sandbox") };
  if (user.uid >= 0xffffffff || user.gid >= 0xffffffff) throw new TypeError("sandbox uid and gid must be valid unprivileged Linux IDs");
  return {
    user, ...integers(raw, SANDBOX_RESOURCES, "sandbox"),
    ...Object.fromEntries(SANDBOX_BINARY_FIELDS.filter((binary) => raw[binary] !== undefined).map((binary) => [binary, linuxPath(raw[binary], directory, `sandbox.${binary}`)])),
  };
}

function parseEgress(value: unknown): EgressConfig {
  const raw = record(value, "egress");
  keys(raw, ["denyCidrs", "connectTimeoutMs", "idleTimeoutMs"], "egress");
  return { denyCidrs: textList(raw.denyCidrs, "egress.denyCidrs"), ...integers(raw, ["connectTimeoutMs", "idleTimeoutMs"], "egress") };
}

function parseContextBudget(value: unknown): ContextBudget | null {
  if (value === null) return null;
  const budget = record(value, "contextBudget");
  keys(budget, ["maxChars", "keepRecentToolResults", "summarizeAtChars", "keepRecentChars", "maxSummaryChars"], "contextBudget");
  const parsed = budget as ContextBudget;
  assertContextBudget(parsed);
  return parsed;
}

function textList(value: unknown, label: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new TypeError(`${label} must be an array of strings`);
  return value.map((item) => text(item, `${label} entry`));
}

function parseRepository(value: unknown, configDirectory: string): RepositoryConfig {
  const repository = record(value, "repository");
  keys(repository, ["path", "project", "exclude", "dependencies", "identity", "maxFileBytes", "maxTotalBytes"], "repository");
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
  const identity = repository.identity === undefined ? undefined : record(repository.identity, "repository.identity");
  if (identity) keys(identity, ["name", "email"], "repository.identity");
  return {
    path: linuxPath(repository.path, configDirectory, "repository.path"), ...(project ? { project } : {}), exclude, dependencies,
    ...integers(repository, ["maxFileBytes", "maxTotalBytes"], "repository"),
    ...(identity ? { identity: { name: text(identity.name, "repository.identity.name"), email: text(identity.email, "repository.identity.email") } } : {}),
  };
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
  keys(manager, ["owner", "landTests", "environment", "monitors", "cycleLimits", "developmentPolicy", ...Object.keys(MANAGER_DEFAULTS)], "manager");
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
    ...(manager.cycleLimits === undefined ? {} : { cycleLimits: parseRunLimits(manager.cycleLimits, "manager.cycleLimits") }),
    ...(manager.developmentPolicy === undefined ? {} : { developmentPolicy: parseDevelopmentPolicy(manager.developmentPolicy) }),
    landTests,
    environment: textList(manager.environment, "manager.environment"),
    monitors: parseMonitors(manager.monitors),
  };
}

function parseDevelopmentPolicy(value: unknown): ManagerDevelopmentPolicy {
  const label = "manager.developmentPolicy";
  const raw = record(value, label);
  keys(raw, ["failureAssessment", "maxReviewRounds"], label);
  return {
    ...integers(raw, ["maxReviewRounds"], label),
    ...(raw.failureAssessment === undefined ? {} : { failureAssessment: textList(raw.failureAssessment, `${label}.failureAssessment`) }),
  };
}

export function parseRunLimits(value: unknown, label: string): Partial<RunLimits> {
  const raw = record(value, label);
  const fields = ["maxTurns", "maxToolCalls", "maxMinutes"] as const;
  keys(raw, fields, label);
  const { maxMinutes, ...limits } = integers(raw, fields, label);
  if (maxMinutes !== undefined && maxMinutes * 60_000 > 2 ** 31 - 1) throw new TypeError(`${label}.maxMinutes exceeds the Node.js timer range`);
  return { ...limits, ...(maxMinutes === undefined ? {} : { maxDurationMs: maxMinutes * 60_000 }) };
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

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

async function realLocation(location: string): Promise<string> {
  try {
    return await realpath(location);
  } catch (error) {
    if (!missing(error)) throw error;
    const stat = await lstat(location).catch((failure: unknown) => {
      if (!missing(failure)) throw failure;
    });
    const parent = path.dirname(location);
    if (parent === location || stat?.isSymbolicLink()) throw error;
    return path.join(await realLocation(parent), path.basename(location));
  }
}

function isWithin(directory: string, candidate: string): boolean {
  const relative = path.relative(directory, candidate);
  return !path.isAbsolute(relative) && relative.split(path.sep)[0] !== "..";
}

export async function inspectUpgradeLayout(file: string, runtime = fileURLToPath(new URL("../", import.meta.url))) {
  const config = await readHostConfig(file);
  const runtimePath = path.resolve(runtime);
  const resolvedRuntime = await realpath(runtimePath);
  const fields = [
    { field: "config", location: path.resolve(file) },
    { field: "dataDir", location: config.dataDir },
    ...config.skills.map((location) => ({ field: "skills", location })),
    ...SANDBOX_BINARY_FIELDS.flatMap((field) => {
      const location = config.sandbox?.[field];
      return location ? [{ field: `sandbox.${field}`, location }] : [];
    }),
    ...(config.repository ? [
      { field: "repository.path", location: config.repository.path },
      ...config.repository.dependencies.map(({ source: location }) => ({ field: "repository.dependencies", location })),
    ] : []),
  ];
  const issues: typeof fields = [];
  for (const entry of fields) {
    const resolved = await realLocation(entry.location);
    const bundled = entry.field === "skills" && entry.location === path.join(runtimePath, "skills") && resolved === path.join(resolvedRuntime, "skills");
    if (!bundled && (isWithin(runtimePath, entry.location) || isWithin(resolvedRuntime, resolved))) issues.push(entry);
  }
  return { ok: issues.length === 0, runtime: runtimePath, issues };
}

export function modelCredentials(config: HostConfig, env: Readonly<Record<string, string | undefined>>, model = config.model): { apiKey?: string; headers: Record<string, string> } {
  const required = (name: string): string => {
    const value = env[name];
    if (!value?.trim()) throw new TypeError(`required environment variable is missing: ${name}`);
    if (/[\r\n]/.test(value)) throw new TypeError(`environment variable contains a newline: ${name}`);
    return value;
  };
  return {
    ...(model.apiKeyEnv ? { apiKey: required(model.apiKeyEnv) } : {}),
    headers: Object.fromEntries(Object.entries(model.headersEnv).map(([header, name]) => [header, required(name)])),
  };
}