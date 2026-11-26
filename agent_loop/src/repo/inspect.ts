import { hostGit } from "./git.ts";
import { DEFAULT_SNAPSHOT_EXCLUDES, selectSnapshotFiles } from "./snapshot.ts";

export type RepositoryChange = { readonly path: string; readonly status: string; readonly added: number; readonly deleted: number; readonly binary: boolean; readonly viewable: boolean };
export type RepositoryChanges = { readonly base: string; readonly head: string; readonly files: readonly RepositoryChange[]; readonly file?: RepositoryChange & { readonly original: string | null; readonly modified: string | null } };

export async function readRepositoryChanges(projectRoot: string, options: { readonly base: string; readonly head: string; readonly file?: string; readonly exclude?: readonly RegExp[] }): Promise<RepositoryChanges> {
  if (![options.base, options.head].every((ref) => /^[0-9a-f]{7,64}$/.test(ref))) throw new Error("base and head must be commit IDs");
  const [base, head] = await Promise.all([options.base, options.head].map(async (ref) => (await hostGit(projectRoot, ["rev-parse", "--verify", `${ref}^{commit}`])).trim()));
  const [raw, stats] = await Promise.all([
    hostGit(projectRoot, ["diff", "--no-ext-diff", "--no-renames", "--raw", "-z", base!, head!, "--"]),
    hostGit(projectRoot, ["diff", "--no-ext-diff", "--no-renames", "--numstat", "-z", base!, head!, "--"]),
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
    if (!selectSnapshotFiles([file], [...DEFAULT_SNAPSHOT_EXCLUDES, ...(options.exclude ?? [])]).length) continue;
    files.push({ path: file, status, ...(counts.get(file) ?? { added: 0, deleted: 0, binary: false }), viewable: [before, after].every((mode) => ["000000", "100644", "100755"].includes(mode)) });
  }
  if (options.file === undefined) return { base: base!, head: head!, files };
  const file = files.find((item) => item.path === options.file);
  if (!file) throw new Error("file is not an allowed changed file");
  if (!file.viewable) throw new Error("only regular text files can be viewed");
  const original = file.binary ? null : file.status === "A" ? "" : await hostGit(projectRoot, ["show", `${base}:${file.path}`]);
  const modified = file.binary ? null : file.status === "D" ? "" : await hostGit(projectRoot, ["show", `${head}:${file.path}`]);
  return { base: base!, head: head!, files, file: { ...file, original, modified } };
}