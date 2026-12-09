import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import type { InstructionSection } from "../agents/identity.ts";
import { evidencePageProperties, EVIDENCE_RESULT_CHARS, pageEvidence, type EvidencePageInput } from "../tools/evidence.ts";
import type { ToolDefinition } from "../tools/tool.ts";
import type { WorkspaceInput } from "../workspace/inputs.ts";

// Agent Skills format: a folder per skill with SKILL.md (YAML front matter `name` and `description`) plus optional
// scripts and references. Only names and descriptions go into the instructions; agents read a skill when it applies.

export type Skill = {
  readonly name: string;
  readonly description: string;
  // Host path of the skill folder.
  readonly directory: string;
};

export const SKILL_FILE = "SKILL.md";
export const SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_DESCRIPTION_CHARS = 1024;

export class SkillFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SkillFormatError";
  }
}

// The subset of YAML front matter skills use: `key: value` pairs, optionally quoted, with indented continuation lines.
export function parseFrontMatter(text: string): Record<string, string> {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!match) throw new SkillFormatError("SKILL.md must start with front matter between --- lines");
  const fields: Record<string, string> = {};
  let current: string | undefined;
  for (const line of match[1]!.split(/\r?\n/)) {
    if (/^\s*(#.*)?$/.test(line)) continue;
    const pair = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (pair) {
      current = pair[1]!;
      let value = pair[2]!.trim();
      if (value === ">" || value === "|" || value === ">-" || value === "|-") value = "";
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
      fields[current] = value;
    } else if (current && /^\s+\S/.test(line)) {
      fields[current] = `${fields[current]} ${line.trim()}`.trim();
    }
  }
  return fields;
}

// Each directory holds skill folders; a name may appear only once across all directories.
export async function loadSkills(directories: readonly string[]): Promise<Skill[]> {
  const skills = new Map<string, Skill>();
  for (const directory of directories) {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if ((error as { code?: string }).code === "ENOENT") continue;
      throw error;
    }
    for (const entry of entries.filter((item) => item.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
      const folder = path.join(directory, entry.name);
      const file = path.join(folder, SKILL_FILE);
      if (!(await lstat(file).catch(() => null))?.isFile()) continue;
      const fields = parseFrontMatter(await readFile(file, "utf8"));
      const name = fields.name ?? "";
      const description = fields.description ?? "";
      if (!SKILL_NAME_PATTERN.test(name) || name.length > 64) throw new SkillFormatError(`${file}: name must be lowercase letters, digits and hyphens`);
      if (name !== entry.name) throw new SkillFormatError(`${file}: name ${name} must match its folder ${entry.name}`);
      if (!description || description.length > MAX_DESCRIPTION_CHARS) throw new SkillFormatError(`${file}: description must be 1-${MAX_DESCRIPTION_CHARS} characters`);
      if (skills.has(name)) throw new SkillFormatError(`skill ${name} is defined twice`);
      skills.set(name, { name, description, directory: folder });
    }
  }
  return [...skills.values()];
}

// How the agent reaches the skills: copied into its workspace, or through the read_skill tool.
export function skillsSection(skills: readonly Skill[], access: { readonly workspacePath?: string }): InstructionSection {
  const where = (skill: Skill) =>
    access.workspacePath ? `${access.workspacePath}/${skill.name}/${SKILL_FILE}` : `read_skill with name "${skill.name}"`;
  return {
    title: "Skills",
    lines: [
      "Skills are folders of instructions, scripts and references for specific kinds of work, maintained by the operators of this system.",
      "When a task matches a skill's description, read its SKILL.md before starting and follow it; open the skill's other files only when SKILL.md refers to them.",
      ...skills.map((skill) => `${skill.name}: ${skill.description} (${where(skill)})`),
    ],
  };
}

export function skillInputs(skills: readonly Skill[], target = "skills"): WorkspaceInput[] {
  return skills.map((skill) => ({ target: `${target}/${skill.name}`, directory: skill.directory }));
}

export const SKILL_TOOL_NAME = "read_skill";

async function listFiles(root: string): Promise<string[]> {
  const files: string[] = [];
  const pending = [""];
  while (pending.length > 0) {
    const relative = pending.shift() as string;
    for (const entry of await readdir(path.join(root, relative), { withFileTypes: true })) {
      const child = path.posix.join(relative, entry.name);
      if (entry.isDirectory()) pending.push(child);
      else if (entry.isFile()) files.push(child);
    }
  }
  return files.sort();
}

// For agents without a workspace: reads SKILL.md or another text file of a skill.
export function createSkillTool<TContext>(skills: readonly Skill[]): ToolDefinition<TContext> {
  const byName = new Map(skills.map((skill) => [skill.name, skill]));
  return {
    name: SKILL_TOOL_NAME,
    description: "Read a skill's SKILL.md or another file. Set listOnly to list just its files. If a page header is returned, continue with nextOffset as offset and revision as expectedRevision.",
    effect: "read",
    concurrencySafe: true,
    maxResultChars: EVIDENCE_RESULT_CHARS,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["name"],
      properties: {
        name: { type: "string", enum: [...byName.keys()] },
        path: { type: "string", minLength: 1, maxLength: 512, description: "File inside the skill folder, e.g. references/codes.md." },
        listOnly: { type: "boolean" },
        ...evidencePageProperties,
      },
    },
    async execute(input, { signal }) {
      const skill = byName.get(input.name as string);
      if (!skill) return { content: "Error: unknown skill.", isError: true };
      const relative = (input.path as string | undefined) ?? SKILL_FILE;
      const root = await realpath(skill.directory);
      const page = input as EvidencePageInput;
      if (input.listOnly === true) return { content: pageEvidence((await listFiles(root)).join("\n"), page) };
      const target = path.resolve(root, relative);
      const inside = (candidate: string) => candidate === root || candidate.startsWith(`${root}${path.sep}`);
      if (!inside(target)) return { content: "Error: path is outside the skill.", isError: true };
      let real: string;
      try {
        real = await realpath(target);
      } catch {
        return { content: `Error: ${relative} does not exist in skill ${skill.name}.`, isError: true };
      }
      const info = await lstat(real);
      if (!inside(real) || !info.isFile()) return { content: "Error: not a file of this skill.", isError: true };
      const content = await readFile(real, { encoding: "utf8", signal });
      if (relative !== SKILL_FILE) return { content: pageEvidence(content, page) };
      return { content: pageEvidence(`${content}\n\n[files in ${skill.name}: ${(await listFiles(root)).join(", ")}]`, page) };
    },
  };
}
