import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { gitSucceeds, hostGit, HOST_GIT_ARGS, MERGED_ARCHIVE_PREFIX } from "./git.ts";
import { DEFAULT_SNAPSHOT_EXCLUDES, selectSnapshotFiles } from "./snapshot.ts";
import type { ToolDefinition } from "../tools/tool.ts";

export type RepositoryReadOptions = {
  readonly commit?: string;
  readonly exclude?: readonly RegExp[];
  readonly signal?: AbortSignal;
};

async function selectedCommit(projectRoot: string, options: RepositoryReadOptions): Promise<string> {
  if (options.commit !== undefined && !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(options.commit)) throw new Error("invalid repository commit ID");
  return (await hostGit(projectRoot, ["--no-replace-objects", "rev-parse", "--verify", `${options.commit ?? "HEAD"}^{commit}`], options)).trim();
}

function allowedRepositoryPath(file: string, options: RepositoryReadOptions): boolean {
  const exclude = [...DEFAULT_SNAPSHOT_EXCLUDES, ...(options.exclude ?? [])];
  return !file.split("/").some((part) => !part || part === "." || part === ".git") && !file.includes("\0") && selectSnapshotFiles([file], exclude).length > 0;
}

function assertRepositoryPath(file: string, options: RepositoryReadOptions): void {
  if (!allowedRepositoryPath(file, options)) throw new Error("path is not an allowed committed file");
}

async function selectedFile(projectRoot: string, commit: string, file: string, options: RepositoryReadOptions) {
  assertRepositoryPath(file, options);
  const tree = await hostGit(projectRoot, ["--no-replace-objects", "ls-tree", "--full-tree", "-z", commit, "--", file], options);
  const entry = /^(?:100644|100755) blob ([0-9a-f]+)\t([^]+)\0$/.exec(tree);
  if (!entry || entry[2] !== file) throw new Error("path is not an allowed regular committed file");
  return entry[1]!;
}

function pageNumber(value: number, min: number, max: number): number {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error("invalid repository page range");
  return value;
}

function textPage(text: string, offset: number, maxChars: number) {
  if (offset > text.length) throw new Error("offset is past the end of the text");
  let end = Math.min(text.length, offset + maxChars);
  if (text.charCodeAt(end - 1) >= 0xd800 && text.charCodeAt(end - 1) <= 0xdbff && text.charCodeAt(end) >= 0xdc00 && text.charCodeAt(end) <= 0xdfff) end += 1;
  return { content: text.slice(offset, end), totalChars: text.length, nextOffset: end < text.length ? end : null };
}

async function* gitOutput(projectRoot: string, args: readonly string[], signal?: AbortSignal, noMatches = false) {
  signal?.throwIfAborted();
  const child = spawn("git", [...HOST_GIT_ARGS, ...args], { cwd: projectRoot, signal, stdio: ["ignore", "pipe", "pipe"] });
  let processError: Error | undefined;
  let stderr = "";
  const closed = new Promise<number | null>((resolve) => {
    child.on("error", (error) => { processError = error; });
    child.on("close", resolve);
  });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk.slice(0, 500 - stderr.length); });
  try {
    for await (const chunk of child.stdout.setEncoding("utf8") as AsyncIterable<string>) {
      signal?.throwIfAborted();
      yield chunk;
    }
    const code = await closed;
    if (processError) throw processError;
    if (code !== 0 && !(noMatches && code === 1)) throw new Error(stderr.trim() || "Git text read failed");
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  }
}

async function gitTextPage(projectRoot: string, args: readonly string[], options: { offset: number; maxChars: number; signal?: AbortSignal; validateBlob?: boolean }) {
  const { offset, maxChars, signal } = options;
  let text = "";
  let totalChars = 0;
  for await (const chunk of gitOutput(projectRoot, args, signal)) {
    if (options.validateBlob && /[\x00-\x08\x0e-\x1f\uFFFD]/.test(chunk)) throw new Error("committed file is not UTF-8 text");
    if (totalChars + chunk.length > offset && totalChars - offset <= maxChars) {
      text += chunk.slice(Math.max(0, offset - totalChars), offset - totalChars + maxChars + 1);
    }
    totalChars += chunk.length;
  }
  if (offset > totalChars) throw new Error("offset is past the end of the text");
  const { content } = textPage(text, 0, maxChars);
  const end = offset + content.length;
  return { content, totalChars, nextOffset: end < totalChars ? end : null };
}

async function* gitRecords(chunks: AsyncIterable<string>, separators: readonly string[], discardLastField = false) {
  let fields: string[] = [];
  let field = "";
  for await (const chunk of chunks) {
    let start = 0;
    while (start < chunk.length) {
      const end = chunk.indexOf(separators[fields.length]!, start);
      const discard = discardLastField && fields.length === separators.length - 1;
      if (end === -1) {
        if (!discard) field += chunk.slice(start);
        break;
      }
      if (!discard) fields.push(field + chunk.slice(start, end));
      field = "";
      start = end + 1;
      if (discard || fields.length === separators.length) {
        yield fields;
        fields = [];
      }
    }
  }
  if (fields.length || field) throw new Error("incomplete Git output record");
}

type CommitPageOptions = RepositoryReadOptions & { readonly file?: string; readonly offset?: number; readonly limit?: number };

async function commitPage(projectRoot: string, tips: readonly string[], options: CommitPageOptions) {
  const offset = pageNumber(options.offset ?? 0, 0, Number.MAX_SAFE_INTEGER);
  const limit = pageNumber(options.limit ?? 20, 1, 50);
  if (options.file !== undefined) assertRepositoryPath(options.file, options);
  const raw = await hostGit(projectRoot, ["--no-replace-objects", "log", "--full-history", "--no-show-signature", "-z", "--format=%H%x00%aI%x00%s", `--skip=${offset}`, `--max-count=${limit + 1}`, "--stdin", "--", ...(options.file === undefined ? [] : [options.file])], { ...options, input: `${[...new Set(tips)].join("\n")}\n` });
  const fields = raw.split("\0");
  const commits = [];
  for (let index = 0; index + 2 < fields.length; index += 3) {
    commits.push({ id: fields[index]!, date: fields[index + 1]!, subject: fields[index + 2]!.slice(0, 250).replace(/[\x00-\x1f\x7f]/g, " ") });
  }
  return { commits: commits.slice(0, limit), nextOffset: commits.length > limit ? offset + limit : null };
}

export async function listRepositoryCommits(projectRoot: string, options: CommitPageOptions = {}) {
  const commit = await selectedCommit(projectRoot, options);
  return { commit, ...await commitPage(projectRoot, [commit], options) };
}

export async function readRepositoryFile(projectRoot: string, options: RepositoryReadOptions & { readonly file: string; readonly offset?: number; readonly maxChars?: number }) {
  const offset = pageNumber(options.offset ?? 0, 0, Number.MAX_SAFE_INTEGER);
  const maxChars = pageNumber(options.maxChars ?? 8_000, 1, 12_000);
  const commit = await selectedCommit(projectRoot, options);
  const object = await selectedFile(projectRoot, commit, options.file, options);
  return { commit, file: options.file, ...await gitTextPage(projectRoot, ["--no-replace-objects", "cat-file", "blob", object], { offset, maxChars, signal: options.signal, validateBlob: true }) };
}

export type RepositoryReadScope = Omit<RepositoryReadOptions, "signal"> & {
  readonly projectRoot: string;
  readonly includeRepositoryRefs?: boolean;
};

const HISTORY_REF_PREFIXES = ["refs/heads/", "refs/remotes/", "refs/tags/", MERGED_ARCHIVE_PREFIX];
const HISTORY_PAGE_CHARS = 20_000;

function renderListPage<Item>(key: string, items: readonly Item[], offset: number, header: object, origin = 0): string {
  const entries = [];
  let end = offset;
  for (const item of items.slice(offset, offset + 50)) {
    entries.push(item);
    end += 1;
    if (JSON.stringify({ ...header, [key]: entries, nextOffset: end < items.length ? end + origin : null }).length > HISTORY_PAGE_CHARS) {
      entries.pop();
      end -= 1;
      break;
    }
  }
  if (!entries.length && offset < items.length) throw new Error("a single Git metadata entry exceeds the tool output budget");
  return JSON.stringify({ ...header, [key]: entries, nextOffset: end < items.length ? end + origin : null });
}

async function browseCommit(scope: RepositoryReadScope, commit: string, input: Record<string, unknown>, signal: AbortSignal, query?: string) {
  const directory = input.path as string | undefined;
  if (directory !== undefined) assertRepositoryPath(directory, scope);
  const pathspec = directory === undefined ? [] : [directory];
  const start = pageNumber((input.offset as number | undefined) ?? 0, 0, Number.MAX_SAFE_INTEGER);
  const args = query === undefined
    ? ["ls-tree", "-r", "--full-tree", "-z", commit, "--", ...pathspec]
    : ["grep", "--no-textconv", "--no-recurse-submodules", "--no-color", "--no-heading", "--no-break", "--full-name", "--threads=1", "-I", "-F", "-n", "--column", "-z", "-e", query, commit, "--", ...pathspec];
  const chunks = gitOutput(scope.projectRoot, ["--no-replace-objects", ...args], signal, query !== undefined);
  const entries = [];
  let remaining = start;
  for await (const [name, line, column] of gitRecords(chunks, query === undefined ? ["\0"] : ["\0", "\0", "\0", "\n"], query !== undefined)) {
    const path = query === undefined
      ? /^(?:100644|100755) blob [0-9a-f]+\t([^]+)$/.exec(name!)?.[1]
      : name?.startsWith(`${commit}:`) ? name.slice(commit.length + 1) : undefined;
    if (!path || !allowedRepositoryPath(path, scope)) continue;
    if (remaining > 0) {
      remaining -= 1;
      continue;
    }
    entries.push(query === undefined ? path : { path, line: Number(line), byteColumn: Number(column) });
    if (entries.length > 50) break;
  }
  return renderListPage(query === undefined ? "files" : "matches", entries, 0, { commit }, start);
}

async function repositoryRefs(scope: RepositoryReadScope, signal: AbortSignal) {
  const { projectRoot } = scope;
  const gitOptions = { signal };
  const commit = await selectedCommit(projectRoot, { ...scope, signal });
  const refs = [{ ref: "HEAD", commit }];
  if (scope.includeRepositoryRefs) {
    const raw = await hostGit(projectRoot, ["--no-replace-objects", "for-each-ref", "--sort=refname", "--format=%(refname)%09%(objecttype)%09%(objectname)%09%(*objecttype)%09%(*objectname)", ...HISTORY_REF_PREFIXES], gitOptions);
    for (const line of raw.trimEnd().split("\n")) {
      const [ref, type, id, peeledType, peeledId] = line.split("\t");
      if (!ref || !id) continue;
      if (type === "commit") refs.push({ ref, commit: id });
      else if (peeledType === "commit" && peeledId) refs.push({ ref, commit: peeledId });
      else if (peeledType === "tag" && peeledId) {
        const peeled = await hostGit(projectRoot, ["--no-replace-objects", "rev-parse", "--verify", "--quiet", `${peeledId}^{commit}`], gitOptions).catch(() => undefined);
        if (peeled) refs.push({ ref, commit: peeled.trim() });
      }
    }
  }
  return { commit, refs, revision: createHash("sha256").update(JSON.stringify(refs)).digest("hex") };
}

function assertHistoryRevision(input: Record<string, unknown>, revision: string): void {
  if (input.expectedRevision !== undefined && input.expectedRevision !== revision) throw new Error("repository refs changed; restart from offset 0");
}

async function grantedCommit(scope: RepositoryReadScope, id: string, signal: AbortSignal): Promise<string> {
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(id)) throw new Error("expected a full commit ID");
  const { projectRoot } = scope;
  const options = { signal };
  const resolved = await hostGit(projectRoot, ["--no-replace-objects", "rev-parse", "--verify", "--quiet", `${id}^{commit}`], options).then((value) => value.trim(), () => undefined);
  if (resolved === id) {
    const tip = await selectedCommit(projectRoot, { ...scope, signal });
    if (await gitSucceeds(projectRoot, ["--no-replace-objects", "merge-base", "--is-ancestor", id, tip], options)) return id;
    if (scope.includeRepositoryRefs) {
      const containing = await hostGit(projectRoot, ["--no-replace-objects", "for-each-ref", `--contains=${id}`, "--count=1", "--format=%(objectname)", ...HISTORY_REF_PREFIXES], options);
      if (containing.trim()) return id;
    }
  }
  signal.throwIfAborted();
  throw new Error("commit is not reachable from the granted repository history");
}

async function commitDetails(projectRoot: string, id: string, signal: AbortSignal) {
  const raw = await hostGit(projectRoot, ["--no-replace-objects", "log", "-1", "--no-show-signature", "--encoding=UTF-8", "--format=format:%H%x00%P%x00%aI%x00%cI%x00%B", id, "--"], { signal });
  const [commit, parentIds, authorDate, commitDate, ...message] = raw.split("\0");
  if (commit !== id || parentIds === undefined) throw new Error("Git did not return commit metadata");
  return { commit, parents: parentIds ? parentIds.split(" ") : [], authorDate, commitDate, message: message.join("\0") };
}

async function comparison(scope: RepositoryReadScope, input: Record<string, unknown>, signal: AbortSignal) {
  const commit = await grantedCommit(scope, input.commit as string, signal);
  const base = input.base === undefined
    ? (await commitDetails(scope.projectRoot, commit, signal)).parents[0] ?? null
    : await grantedCommit(scope, input.base as string, signal);
  return { commit, base };
}

function treeDiffArgs(base: string | null, head: string, args: readonly string[], file?: string) {
  return ["--no-replace-objects", "diff-tree", "--root", "--no-commit-id", "-r", "--no-ext-diff", "--no-textconv", "--no-renames", "--ignore-submodules=none", ...args, ...(base ? [base, head] : [head]), "--", ...(file === undefined ? [] : [file])];
}

export function createRepositoryReadTools<Context = unknown>(scope: RepositoryReadScope): readonly ToolDefinition<Context>[] {
  const { projectRoot } = scope;
  const offset = { type: "integer", minimum: 0 } as const;
  const file = { type: "string", minLength: 1, maxLength: 4096 } as const;
  const expectedCommit = { type: "string", description: "The commit returned on the previous page; fails if the repository has since changed." } as const;
  const expectedRevision = { type: "string", description: "Use the revision from the previous page to reject changes to the set of repository refs." } as const;
  const ref = { type: "string", minLength: 1, description: "Optional full name from list_git_refs, or HEAD. Omit to include the full granted history." } as const;
  const commitId = { type: "string", minLength: 40, maxLength: 64, description: "Full commit ID in the granted repository history." } as const;
  const maxChars = { type: "integer", minimum: 1, maximum: 12_000 } as const;

  async function pinned(input: Record<string, unknown>, signal: AbortSignal): Promise<RepositoryReadOptions> {
    const commit = await selectedCommit(projectRoot, { ...scope, signal });
    if (input.expectedCommit !== undefined && input.expectedCommit !== commit) throw new Error("repository commit changed; restart from offset 0");
    return { commit, exclude: scope.exclude, signal };
  }

  async function readCommit(input: Record<string, unknown>, signal: AbortSignal): Promise<string> {
    const commit = input.commit === undefined ? (await pinned(input, signal)).commit! : await grantedCommit(scope, input.commit as string, signal);
    if (input.expectedCommit !== undefined && input.expectedCommit !== commit) throw new Error("repository commit changed; restart from offset 0");
    return commit;
  }

  const browseProperties = { path: { ...file, description: "Optional literal repository-relative directory or file, without a trailing slash." }, commit: commitId, offset, expectedCommit } as const;
  const tools: ToolDefinition<Context>[] = [
    {
      name: "list_git_commits",
      description: scope.includeRepositoryRefs
        ? "List real commit IDs, dates and subjects reachable from HEAD, local and remote-tracking branches, tags, and archived agent deliveries. Optionally select a ref or filter by an allowed path, including a deleted file. Continue with nextOffset and expectedRevision."
        : "List real commit IDs, dates and subjects reachable from the host-selected commit. Optionally filter by an allowed path, including a deleted file. Continue with nextOffset and expectedCommit.",
      effect: "read",
      concurrencySafe: true,
      maxResultChars: 34_000,
      inputSchema: { type: "object", additionalProperties: false, properties: { file, offset, expectedCommit, ...(scope.includeRepositoryRefs ? { ref, expectedRevision } : {}), limit: { type: "integer", minimum: 1, maximum: 50 } } },
      async execute(input, { signal }) {
        const options = { file: input.file as string | undefined, offset: input.offset as number | undefined, limit: input.limit as number | undefined };
        if (!scope.includeRepositoryRefs) return { content: JSON.stringify(await listRepositoryCommits(projectRoot, { ...await pinned(input, signal), ...options })) };
        const { commit, refs, revision } = await repositoryRefs(scope, signal);
        assertHistoryRevision(input, revision);
        if (input.expectedCommit !== undefined && input.expectedCommit !== commit) throw new Error("repository commit changed; restart from offset 0");
        const selected = input.ref === undefined ? refs : refs.filter(({ ref: name }) => name === input.ref);
        if (!selected.length) throw new Error("ref is not in the granted repository history");
        const page = await commitPage(projectRoot, selected.map((entry) => entry.commit), { ...options, exclude: scope.exclude, signal });
        return { content: JSON.stringify({ commit, revision, ...page }) };
      },
    },
    {
      name: "read_committed_file",
      description: "Read an allowed UTF-8 file from the selected repository commit by default, or specify a full SHA in the granted history. This never reads the working tree. Continue with the same commit and nextOffset.",
      effect: "read",
      concurrencySafe: true,
      inputSchema: { type: "object", additionalProperties: false, required: ["file"], properties: { file, offset, expectedCommit, maxChars, commit: commitId } },
      async execute(input, { signal }) {
        const commit = await readCommit(input, signal);
        const { content, ...page } = await readRepositoryFile(projectRoot, { commit, exclude: scope.exclude, signal, file: input.file as string, offset: input.offset as number | undefined, maxChars: input.maxChars as number | undefined });
        return { content: `${JSON.stringify(page)}\n${content}` };
      },
    },
    {
      name: "list_committed_files",
      description: "List authorized regular file paths at the selected commit. Optionally narrow to a literal directory or file. Continue with the returned commit and nextOffset.",
      effect: "read",
      concurrencySafe: true,
      maxResultChars: HISTORY_PAGE_CHARS,
      inputSchema: { type: "object", additionalProperties: false, properties: browseProperties },
      async execute(input, { signal }) {
        return { content: await browseCommit(scope, await readCommit(input, signal), input, signal) };
      },
    },
    {
      name: "search_committed_files",
      description: "Find literal case-sensitive text in committed regular files, not the working tree. Returns paths and the first match on each line (line number and byte column). Use read_committed_file for content. Continue with the same query, commit and nextOffset.",
      effect: "read",
      concurrencySafe: true,
      maxResultChars: HISTORY_PAGE_CHARS,
      inputSchema: { type: "object", additionalProperties: false, required: ["query"], properties: { ...browseProperties, query: { type: "string", minLength: 1, maxLength: 4096 } } },
      async execute(input, { signal }) {
        const query = input.query as string;
        if (!query || /[\r\n\0]/.test(query)) throw new Error("search query must be a single non-empty literal");
        return { content: await browseCommit(scope, await readCommit(input, signal), input, signal, query) };
      },
    },
  ];
  if (scope.includeRepositoryRefs) tools.push({
    name: "list_git_refs",
    description: "List HEAD, local branches, locally available remote-tracking branches, tags that point to commits, and archived agent deliveries. Continue with nextOffset and expectedRevision.",
    effect: "read",
    concurrencySafe: true,
    inputSchema: { type: "object", additionalProperties: false, properties: { offset, expectedRevision } },
    async execute(input, { signal }) {
      const { refs, revision } = await repositoryRefs(scope, signal);
      assertHistoryRevision(input, revision);
      const start = pageNumber((input.offset as number | undefined) ?? 0, 0, Number.MAX_SAFE_INTEGER);
      return { content: renderListPage("refs", refs, start, { revision }) };
    },
  });
  tools.push({
    name: "get_git_commit",
    description: "Read a commit's full message, author and commit dates, and parent IDs. Long messages can be continued using nextOffset with the same commit ID.",
    effect: "read",
    concurrencySafe: true,
    inputSchema: { type: "object", additionalProperties: false, required: ["commit"], properties: { commit: commitId, offset, maxChars } },
    async execute(input, { signal }) {
      const commit = await grantedCommit(scope, input.commit as string, signal);
      const { message, ...details } = await commitDetails(projectRoot, commit, signal);
      const { content, ...page } = textPage(message, pageNumber((input.offset as number | undefined) ?? 0, 0, Number.MAX_SAFE_INTEGER), pageNumber((input.maxChars as number | undefined) ?? 8_000, 1, 12_000));
      return { content: `${JSON.stringify({ ...details, ...page })}\n${content}` };
    },
  }, {
    name: "list_git_changes",
    description: "List changed paths, statuses, added/deleted lines, and binary or non-regular file markers. Compare a commit to its first parent (empty tree for a root commit), or supply another authorized base commit. Continue with nextOffset.",
    effect: "read",
    concurrencySafe: true,
    maxResultChars: HISTORY_PAGE_CHARS,
    inputSchema: { type: "object", additionalProperties: false, required: ["commit"], properties: { commit: commitId, base: commitId, offset } },
    async execute(input, { signal }) {
      const { commit, base } = await comparison(scope, input, signal);
      const changes = await changedFiles(projectRoot, base, commit, { exclude: scope.exclude, signal });
      return { content: renderListPage("files", changes, pageNumber((input.offset as number | undefined) ?? 0, 0, Number.MAX_SAFE_INTEGER), { commit, base }) };
    },
  }, {
    name: "read_git_diff",
    description: "Read the unified patch for a changed authorized regular text file. Use the same commit, base, and file with nextOffset to continue. Binary and non-regular changes are listed by list_git_changes, not expanded.",
    effect: "read",
    concurrencySafe: true,
    inputSchema: { type: "object", additionalProperties: false, required: ["commit", "file"], properties: { commit: commitId, base: commitId, file, offset, maxChars } },
    async execute(input, { signal }) {
      const file = input.file as string;
      assertRepositoryPath(file, scope);
      const { commit, base } = await comparison(scope, input, signal);
      const options = { file, signal, exclude: scope.exclude };
      const change = (await changedFiles(projectRoot, base, commit, options)).find((item) => item.path === file);
      if (!change) throw new Error("file is not an allowed changed file");
      if (!change.viewable) throw new Error("only regular text files can be viewed");
      if (change.binary) throw new Error("binary changes do not have a text patch");
      const { content, ...page } = await gitTextPage(projectRoot, treeDiffArgs(base, commit, ["--patch", "--no-color", "--no-color-moved", "--src-prefix=a/", "--dst-prefix=b/", "--submodule=short"], file), {
        offset: pageNumber((input.offset as number | undefined) ?? 0, 0, Number.MAX_SAFE_INTEGER), maxChars: pageNumber((input.maxChars as number | undefined) ?? 8_000, 1, 12_000), signal,
      });
      return { content: `${JSON.stringify({ commit, base, ...page })}\n${content}` };
    },
  });
  return tools;
}

export type RepositoryChange = { readonly path: string; readonly status: string; readonly added: number; readonly deleted: number; readonly binary: boolean; readonly viewable: boolean };
export type RepositoryChanges = { readonly base: string; readonly head: string; readonly files: readonly RepositoryChange[]; readonly file?: RepositoryChange & { readonly original: string | null; readonly modified: string | null } };

async function changedFiles(projectRoot: string, base: string | null, head: string, options: RepositoryReadOptions & { readonly file?: string }): Promise<RepositoryChange[]> {
  const [raw, stats] = await Promise.all([
    hostGit(projectRoot, treeDiffArgs(base, head, ["--raw", "-z"], options.file), options),
    hostGit(projectRoot, treeDiffArgs(base, head, ["--numstat", "-z"], options.file), options),
  ]);
  const counts = new Map<string, { added: number; deleted: number; binary: boolean }>();
  for (const entry of stats.split("\0").filter(Boolean)) {
    const [added = "0", deleted = "0", ...parts] = entry.split("\t");
    counts.set(parts.join("\t"), { added: Number(added) || 0, deleted: Number(deleted) || 0, binary: added === "-" || deleted === "-" });
  }
  const files: RepositoryChange[] = [];
  const entries = raw.split("\0");
  for (let index = 0; index + 1 < entries.length; index += 2) {
    const [before = "", after = "", , , status = ""] = entries[index]!.slice(1).split(" ");
    const file = entries[index + 1]!;
    if (!selectSnapshotFiles([file], [...DEFAULT_SNAPSHOT_EXCLUDES, ...(options.exclude ?? [])]).length || file.split("/").includes(".git")) continue;
    files.push({ path: file, status, ...(counts.get(file) ?? { added: 0, deleted: 0, binary: false }), viewable: [before, after].every((mode) => ["000000", "100644", "100755"].includes(mode)) });
  }
  return files;
}

export async function readRepositoryChanges(projectRoot: string, options: { readonly base: string; readonly head: string; readonly file?: string; readonly exclude?: readonly RegExp[] }): Promise<RepositoryChanges> {
  if (![options.base, options.head].every((ref) => /^[0-9a-f]{7,64}$/.test(ref))) throw new Error("base and head must be commit IDs");
  const [base, head] = await Promise.all([options.base, options.head].map(async (ref) => (await hostGit(projectRoot, ["--no-replace-objects", "rev-parse", "--verify", `${ref}^{commit}`])).trim()));
  const files = await changedFiles(projectRoot, base!, head!, { exclude: options.exclude });
  if (options.file === undefined) return { base: base!, head: head!, files };
  const file = files.find((item) => item.path === options.file);
  if (!file) throw new Error("file is not an allowed changed file");
  if (!file.viewable) throw new Error("only regular text files can be viewed");
  const original = file.binary ? null : file.status === "A" ? "" : await hostGit(projectRoot, ["--no-replace-objects", "show", `${base}:${file.path}`]);
  const modified = file.binary ? null : file.status === "D" ? "" : await hostGit(projectRoot, ["--no-replace-objects", "show", `${head}:${file.path}`]);
  return { base: base!, head: head!, files, file: { ...file, original, modified } };
}