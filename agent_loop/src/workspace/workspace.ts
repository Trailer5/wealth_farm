import { constants } from "node:fs";
import { createHash } from "node:crypto";
import { chown, lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { isOrphanName, isProcessAlive } from "../core/ownership.ts";
import { mountWorkspaceVolume } from "./volume.ts";

export type FileOwner = { readonly uid: number; readonly gid: number };

export type WorkspaceOptions = {
  readonly owner?: FileOwner;
  // Where sandboxed commands see the workspace; absolute tool paths under it are accepted.
  readonly mountPath?: string;
};

export class WorkspacePathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkspacePathError";
  }
}

export const DEFAULT_MOUNT_PATH = "/workspace";

function isWithin(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (relative.split(path.sep)[0] !== ".." && !path.isAbsolute(relative));
}

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null ? (error as { code?: string }).code : undefined;
}

export class Workspace {
  readonly root: string;
  readonly mountPath: string;
  readonly owner: FileOwner | undefined;

  private constructor(root: string, options: WorkspaceOptions) {
    this.root = root;
    this.mountPath = options.mountPath ?? DEFAULT_MOUNT_PATH;
    this.owner = options.owner;
  }

  static async open(root: string, options: WorkspaceOptions = {}): Promise<Workspace> {
    if (!path.isAbsolute(root)) throw new TypeError("workspace root must be an absolute path");
    const real = await realpath(root);
    if (!(await stat(real)).isDirectory()) throw new TypeError("workspace root must be a directory");
    if (options.mountPath !== undefined && !path.posix.isAbsolute(options.mountPath)) {
      throw new TypeError("workspace mountPath must be absolute");
    }
    return new Workspace(real, options);
  }

  toRelative(absolute: string): string {
    return path.relative(this.root, absolute).split(path.sep).join("/") || ".";
  }

  // Lexical and symlink-aware confinement; the final component may not exist yet.
  async resolve(input: string): Promise<string> {
    if (typeof input !== "string" || input.includes("\0")) throw new WorkspacePathError("invalid path");
    let relative = input.trim() === "" ? "." : input.trim();
    if (path.posix.isAbsolute(relative)) {
      const fromMount = path.posix.relative(this.mountPath, path.posix.normalize(relative));
      if (fromMount.split("/")[0] === ".." || path.posix.isAbsolute(fromMount)) {
        throw new WorkspacePathError(`absolute paths must be inside ${this.mountPath}`);
      }
      relative = fromMount || ".";
    }
    const candidate = path.resolve(this.root, relative);
    if (!isWithin(this.root, candidate)) throw new WorkspacePathError("path escapes the workspace");

    let existing = candidate;
    for (;;) {
      try {
        const real = await realpath(existing);
        if (!isWithin(this.root, real)) throw new WorkspacePathError("path resolves outside the workspace through a symbolic link");
        return candidate;
      } catch (error) {
        if (error instanceof WorkspacePathError) throw error;
        const code = errorCode(error);
        if ((code === "ENOENT" || code === "ENOTDIR") && existing !== this.root) {
          existing = path.dirname(existing);
          continue;
        }
        throw error;
      }
    }
  }

  async ensureDirectory(absoluteDirectory: string): Promise<void> {
    if (!isWithin(this.root, absoluteDirectory)) throw new WorkspacePathError("path escapes the workspace");
    const firstCreated = await mkdir(absoluteDirectory, { recursive: true, mode: 0o755 });
    if (!firstCreated || !this.owner) return;
    let current = absoluteDirectory;
    for (;;) {
      await chown(current, this.owner.uid, this.owner.gid);
      if (current === firstCreated || current === this.root) break;
      current = path.dirname(current);
    }
  }

  async writeText(absolute: string, content: string): Promise<void> {
    await this.ensureDirectory(path.dirname(absolute));
    let handle;
    try {
      handle = await open(absolute, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o644);
    } catch (error) {
      if (errorCode(error) === "ELOOP") throw new WorkspacePathError("refusing to write through a symbolic link");
      throw error;
    }
    try {
      await handle.writeFile(content, "utf8");
      if (this.owner) await handle.chown(this.owner.uid, this.owner.gid);
    } finally {
      await handle.close();
    }
  }

  async #openReadableFile(absolute: string) {
    let handle;
    try {
      handle = await open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      if (errorCode(error) === "ELOOP") throw new WorkspacePathError("refusing to read through a symbolic link");
      throw error;
    }
    try {
      const info = await handle.stat();
      if (!info.isFile()) throw new WorkspacePathError(`${this.toRelative(absolute)} is not a regular file`);
      return { handle, info };
    } catch (error) {
      await handle.close();
      throw error;
    }
  }

  async *readTextLineChunks(absolute: string, signal?: AbortSignal): AsyncGenerator<readonly string[]> {
    signal?.throwIfAborted();
    const { handle } = await this.#openReadableFile(absolute);
    const stream = handle.createReadStream({ autoClose: false, encoding: "utf8", signal });
    let pending = "";
    try {
      for await (const chunk of stream as AsyncIterable<string>) {
        if (chunk.includes("\0")) throw new WorkspacePathError(`${this.toRelative(absolute)} looks like a binary file`);
        const lines = chunk.split("\n");
        lines[0] = pending + lines[0];
        pending = lines.pop()!;
        if (lines.length > 0) yield lines;
      }
      yield [pending];
    } finally {
      stream.destroy();
      await handle.close();
    }
  }

  async readText(absolute: string, maxBytes: number): Promise<string> {
    const { handle, info } = await this.#openReadableFile(absolute);
    try {
      if (info.size > maxBytes) throw new WorkspacePathError(`${this.toRelative(absolute)} is larger than ${maxBytes} bytes`);
      const buffer = await handle.readFile();
      if (buffer.subarray(0, 8192).includes(0)) throw new WorkspacePathError(`${this.toRelative(absolute)} looks like a binary file`);
      return buffer.toString("utf8");
    } finally {
      await handle.close();
    }
  }

  async copyTextFile(absolute: string, destination: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const source = await this.resolve(this.toRelative(absolute));
    const { handle } = await this.#openReadableFile(source);
    let created = false;
    try {
      const output = await open(destination, "wx", 0o600);
      created = true;
      const stream = handle.createReadStream({ autoClose: false, signal });
      const decoder = new TextDecoder("utf-8", { fatal: true });
      try {
        for await (const chunk of stream as AsyncIterable<Buffer>) {
          if (chunk.includes(0)) throw new WorkspacePathError(`${this.toRelative(source)} looks like a binary file`);
          decoder.decode(chunk, { stream: true });
          await output.writeFile(chunk);
        }
        decoder.decode();
        signal?.throwIfAborted();
      } finally {
        stream.destroy();
        await output.close();
      }
    } catch (error) {
      if (created) await rm(destination, { force: true });
      throw error;
    } finally {
      await handle.close();
    }
  }

  async readTextPreview(absolute: string, maxBytes: number): Promise<{ content: string; truncated: boolean }> {
    const { handle } = await this.#openReadableFile(absolute);
    try {
      const buffer = Buffer.alloc(maxBytes + 1);
      let end = 0;
      while (end < buffer.length) {
        const { bytesRead } = await handle.read(buffer, end, buffer.length - end, end);
        if (bytesRead === 0) break;
        end += bytesRead;
      }
      if (buffer.subarray(0, end).includes(0)) throw new WorkspacePathError(`${this.toRelative(absolute)} looks like a binary file`);
      const truncated = end > maxBytes;
      const content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, Math.min(end, maxBytes)), { stream: truncated });
      return { content, truncated };
    } finally {
      await handle.close();
    }
  }
}

export type WorkspaceManagerOptions = WorkspaceOptions & {
  readonly root: string;
  // A persistent workspace that has grown beyond this cannot be opened again until it is removed.
  readonly maxPersistentBytes?: number;
  readonly volumeBytes?: number;
};

export type ManagedWorkspace = {
  readonly workspace: Workspace;
  dispose(): Promise<void>;
};

// Kept across runs under a host-chosen key. dispose() releases it and records its size; it is not deleted.
export type PersistentWorkspace = ManagedWorkspace & {
  readonly id: string;
  readonly created: boolean;
  // Host-owned notes kept outside the workspace, so the agent cannot change them.
  readonly data: Readonly<Record<string, unknown>>;
  setData(data: Record<string, unknown>): Promise<void>;
};

export class WorkspaceBusyError extends Error {
  constructor() {
    super("another run is using this workspace");
    this.name = "WorkspaceBusyError";
  }
}

export class WorkspaceQuotaError extends Error {
  constructor(size: number, limit: number) {
    super(`workspace uses ${size} bytes, more than the ${limit} byte limit; remove it or start a new one`);
    this.name = "WorkspaceQuotaError";
  }
}

type PersistentMetadata = { createdAt: string; lastUsedAt: string; sizeBytes: number; volumeBytes?: number; data: Record<string, unknown> };

const PERSISTENT_DIRECTORY = "persistent";

export async function directorySize(root: string): Promise<number> {
  let total = 0;
  const pending = [root];
  while (pending.length > 0) {
    const directory = pending.pop() as string;
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) pending.push(absolute);
      else if (entry.isFile()) total += (await lstat(absolute).catch(() => ({ size: 0 }))).size;
    }
  }
  return total;
}

export class WorkspaceManager {
  readonly #options: WorkspaceManagerOptions;

  constructor(options: WorkspaceManagerOptions) {
    if (!path.isAbsolute(options.root)) throw new TypeError("workspace manager root must be an absolute path");
    this.#options = options;
  }

  async #open(directory: string, created: boolean) {
    const { owner, volumeBytes } = this.#options;
    const existing = created ? undefined : await lstat(directory).catch(error => {
      if (errorCode(error) !== "ENOENT") throw error;
    });
    if (!created && !existing?.isDirectory()) throw new Error("Workspace directory is missing or invalid; restore it or start a new conversation");
    if (volumeBytes === undefined && existing?.uid === 0 &&
        await lstat(path.join(directory, "disk.ext4")).catch(error => {
          if (errorCode(error) !== "ENOENT") throw error;
        })) {
      throw new Error("Workspace requires a host with bounded volumes enabled");
    }
    const volume = volumeBytes === undefined ? undefined : await mountWorkspaceVolume(directory, volumeBytes, created, owner);
    try {
      if (!volume && created && owner) await chown(directory, owner.uid, owner.gid);
      const workspace = await Workspace.open(volume?.root ?? directory, this.#options);
      return { workspace, volume };
    } catch (error) {
      await volume?.unmount();
      throw error;
    }
  }

  async create(label = "ws"): Promise<ManagedWorkspace> {
    const safeLabel = label.toLowerCase().replace(/[^a-z0-9-]/g, "-").slice(0, 32) || "ws";
    await mkdir(this.#options.root, { recursive: true, mode: 0o700 });
    const parent = await realpath(this.#options.root);
    // The owning pid in the name lets cleanupOrphans tell live sessions from leftovers.
    const directory = await mkdtemp(path.join(parent, `${safeLabel}-p${process.pid}-`));
    const { workspace, volume } = await this.#open(directory, true).catch(async error => {
      await rm(directory, { recursive: true, force: true });
      throw error;
    });
    let disposed = false;
    return {
      workspace,
      async dispose() {
        if (disposed) return;
        disposed = true;
        if (path.dirname(directory) !== parent) throw new Error("refusing to remove a directory outside the workspace root");
        await volume?.unmount();
        await rm(directory, { recursive: true, force: true });
      },
    };
  }

  // Removes workspaces whose creating process no longer exists; returns the removed directory names.
  async cleanupOrphans(): Promise<string[]> {
    let entries;
    try {
      entries = await readdir(this.#options.root, { withFileTypes: true });
    } catch (error) {
      if (errorCode(error) === "ENOENT") return [];
      throw error;
    }
    const removed: string[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !isOrphanName(entry.name)) continue;
      await rm(path.join(this.#options.root, entry.name), { recursive: true, force: true });
      removed.push(entry.name);
    }
    return removed;
  }

  static persistentId(key: string): string {
    if (typeof key !== "string" || key.trim() === "") throw new TypeError("workspace key is required");
    return `k-${createHash("sha256").update(key).digest("hex").slice(0, 32)}`;
  }

  #persistentPaths(id: string) {
    const base = path.join(this.#options.root, PERSISTENT_DIRECTORY);
    return { base, directory: path.join(base, id), metadata: path.join(base, `${id}.json`), lock: path.join(base, `${id}.lock`) };
  }

  async #readMetadata(file: string): Promise<PersistentMetadata | null> {
    try {
      return JSON.parse(await readFile(file, "utf8")) as PersistentMetadata;
    } catch {
      return null;
    }
  }

  async inspectPersistent(key: string) {
    const paths = this.#persistentPaths(WorkspaceManager.persistentId(key));
    const metadata = await this.#readMetadata(paths.metadata);
    if (!metadata || !(await lstat(paths.directory).catch(() => null))?.isDirectory()) return undefined;
    const holder = Number(await readFile(paths.lock, "utf8").catch(() => ""));
    const busy = Number.isInteger(holder) && holder > 0 && isProcessAlive(holder);
    const overQuota = this.#options.maxPersistentBytes !== undefined && metadata.sizeBytes > this.#options.maxPersistentBytes;
    return { data: metadata.data, busy, overQuota };
  }

  // Takes the single-run lock; a lock left by a process that no longer exists is taken over.
  async #lock(file: string): Promise<void> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await writeFile(file, String(process.pid), { flag: "wx", mode: 0o600 });
        return;
      } catch (error) {
        if (errorCode(error) !== "EEXIST") throw error;
        const holder = Number((await readFile(file, "utf8").catch(() => "")).trim());
        if (Number.isInteger(holder) && holder > 0 && isProcessAlive(holder)) throw new WorkspaceBusyError();
        await rm(file, { force: true });
      }
    }
    throw new WorkspaceBusyError();
  }

  async openPersistent(key: string, now: Date = new Date()): Promise<PersistentWorkspace> {
    const id = WorkspaceManager.persistentId(key);
    const paths = this.#persistentPaths(id);
    await mkdir(paths.base, { recursive: true, mode: 0o700 });
    await this.#lock(paths.lock);
    let volume: Awaited<ReturnType<typeof mountWorkspaceVolume>> | undefined;
    try {
      const previous = await this.#readMetadata(paths.metadata);
      if (previous && previous.volumeBytes !== this.#options.volumeBytes) {
        throw new Error("Workspace storage configuration changed; start a new conversation or migrate it offline");
      }
      const limit = this.#options.maxPersistentBytes;
      if (previous && limit !== undefined && previous.sizeBytes > limit) throw new WorkspaceQuotaError(previous.sizeBytes, limit);
      const created = !previous && await mkdir(paths.directory, { mode: 0o755 }).then(
        () => true,
        (error: unknown) => {
          if (errorCode(error) === "EEXIST") return false;
          throw error;
        },
      );
      const opened = await this.#open(paths.directory, created).catch(async error => {
        if (created) await rm(paths.directory, { recursive: true, force: true });
        throw error;
      });
      const workspace = opened.workspace;
      volume = opened.volume;
      const metadata: PersistentMetadata = previous ?? { createdAt: now.toISOString(), lastUsedAt: now.toISOString(), sizeBytes: 0, data: {} };
      if (volume) metadata.volumeBytes = this.#options.volumeBytes!;
      metadata.lastUsedAt = now.toISOString();
      await writeFile(paths.metadata, JSON.stringify(metadata), { mode: 0o600 });
      let released = false;
      return {
        id,
        created,
        workspace,
        data: metadata.data,
        async setData(data) {
          metadata.data = data;
          await writeFile(paths.metadata, JSON.stringify(metadata), { mode: 0o600 });
        },
        async dispose() {
          if (released) return;
          released = true;
          try {
            await volume?.unmount();
            metadata.sizeBytes = volume ? await volume.allocatedBytes() : await directorySize(paths.directory);
            metadata.lastUsedAt = new Date().toISOString();
            await writeFile(paths.metadata, JSON.stringify(metadata), { mode: 0o600 });
          } finally {
            await rm(paths.lock, { force: true });
          }
        },
      };
    } catch (error) {
      await volume?.unmount();
      await rm(paths.lock, { force: true });
      throw error;
    }
  }

  // Returns false when there was nothing to remove; throws WorkspaceBusyError while a run uses it.
  async removePersistent(key: string): Promise<boolean> {
    const paths = this.#persistentPaths(WorkspaceManager.persistentId(key));
    await mkdir(paths.base, { recursive: true, mode: 0o700 });
    await this.#lock(paths.lock);
    try {
      const existed = (await lstat(paths.directory).catch(() => null)) !== null;
      await rm(paths.directory, { recursive: true, force: true });
      await rm(paths.metadata, { force: true });
      return existed;
    } finally {
      await rm(paths.lock, { force: true });
    }
  }

  // Removes persistent workspaces idle for longer than maxIdleMs, then the least recently used until the total fits.
  async cleanupPersistent(limits: { maxIdleMs: number; maxTotalBytes?: number; now?: Date }): Promise<string[]> {
    const base = this.#persistentPaths("x").base;
    const now = (limits.now ?? new Date()).getTime();
    let names: string[];
    try {
      names = (await readdir(base)).filter((name) => /^k-[0-9a-f]{32}\.json$/.test(name));
    } catch (error) {
      if (errorCode(error) === "ENOENT") return [];
      throw error;
    }
    const entries = [];
    for (const name of names) {
      const id = name.slice(0, -5);
      const metadata = await this.#readMetadata(path.join(base, name));
      const disk = metadata?.volumeBytes ? await lstat(path.join(base, id, "disk.ext4")).catch(() => undefined) : undefined;
      entries.push({ id, lastUsed: metadata ? Date.parse(metadata.lastUsedAt) : 0, size: disk ? disk.blocks * 512 : metadata?.sizeBytes ?? 0 });
    }
    entries.sort((a, b) => a.lastUsed - b.lastUsed);
    let total = entries.reduce((sum, entry) => sum + entry.size, 0);
    const removed: string[] = [];
    for (const entry of entries) {
      const expired = now - entry.lastUsed > limits.maxIdleMs;
      const overTotal = limits.maxTotalBytes !== undefined && total > limits.maxTotalBytes;
      if (!expired && !overTotal) continue;
      const paths = this.#persistentPaths(entry.id);
      try {
        await this.#lock(paths.lock);
      } catch (error) {
        if (error instanceof WorkspaceBusyError) continue;
        throw error;
      }
      try {
        await rm(paths.directory, { recursive: true, force: true });
        await rm(paths.metadata, { force: true });
      } finally {
        await rm(paths.lock, { force: true });
      }
      total -= entry.size;
      removed.push(entry.id);
    }
    return removed;
  }
}
