import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { createSkillTool, loadSkills, parseFrontMatter, SkillFormatError, skillInputs, skillsSection } from "../src/skills/skills.ts";

let base = "";

async function skill(directory: string, name: string, frontMatter: string, files: Record<string, string> = {}): Promise<void> {
  await mkdir(path.join(directory, name), { recursive: true });
  await writeFile(path.join(directory, name, "SKILL.md"), `---\n${frontMatter}\n---\n# ${name}\nSteps.\n`);
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(directory, name, file)), { recursive: true });
    await writeFile(path.join(directory, name, file), content);
  }
}

before(async () => {
  base = await mkdtemp(path.join(os.tmpdir(), "agent-loop-skills-"));
  await skill(path.join(base, "general"), "csv-report", 'name: csv-report\ndescription: "Summarize CSV files into a Markdown report."', { "scripts/summary.py": "print('x')" });
  await skill(path.join(base, "project"), "log-triage", "name: log-triage\ndescription: >\n  Triage platform logs:\n  find, read, compare.\nlicense: internal");
  await mkdir(path.join(base, "project", "notes"), { recursive: true });
  await writeFile(path.join(base, "secret.txt"), "secret");
  await symlink(path.join(base, "secret.txt"), path.join(base, "general", "csv-report", "escape.txt"));
});
after(() => rm(base, { recursive: true, force: true }));

describe("skills", () => {
  it("parses front matter including folded values", () => {
    assert.deepEqual(parseFrontMatter("---\nname: a\ndescription: >\n  one\n  two\n---\nbody"), { name: "a", description: "one two" });
    assert.throws(() => parseFrontMatter("# no front matter"), SkillFormatError);
  });

  it("loads skills from several directories and rejects invalid ones", async () => {
    const skills = await loadSkills([path.join(base, "general"), path.join(base, "project"), path.join(base, "missing")]);
    assert.deepEqual(skills.map((item) => [item.name, item.description]), [
      ["csv-report", "Summarize CSV files into a Markdown report."],
      ["log-triage", "Triage platform logs: find, read, compare."],
    ]);
    const bad = path.join(base, "bad");
    await skill(bad, "Wrong_Name", "name: Wrong_Name\ndescription: x");
    await assert.rejects(loadSkills([bad]), /lowercase/);
    await assert.rejects(loadSkills([path.join(base, "general"), path.join(base, "general")]), /defined twice/);
  });

  it("describes skills briefly and gives access through the workspace or the read_skill tool", async () => {
    const skills = await loadSkills([path.join(base, "general"), path.join(base, "project")]);
    const inWorkspace = skillsSection(skills, { workspacePath: "skills" });
    assert.ok(inWorkspace.lines.includes("csv-report: Summarize CSV files into a Markdown report. (skills/csv-report/SKILL.md)"));
    assert.ok(skillsSection(skills, {}).lines.some((line) => line.endsWith('(read_skill with name "log-triage")')));
    assert.deepEqual(skillInputs(skills).map((input) => input.target), ["skills/csv-report", "skills/log-triage"]);

    const tool = createSkillTool<undefined>(skills);
    const execution = {} as Parameters<typeof tool.execute>[1];
    const main = await tool.execute({ name: "csv-report" }, execution);
    assert.match(main.content, /# csv-report[\s\S]*\[files in csv-report: SKILL\.md, scripts\/summary\.py\]/);
    assert.equal((await tool.execute({ name: "csv-report", path: "scripts/summary.py" }, execution)).content, "print('x')");
    assert.match((await tool.execute({ name: "csv-report", path: "../log-triage/SKILL.md" }, execution)).content, /outside the skill/);
    assert.match((await tool.execute({ name: "csv-report", path: "escape.txt" }, execution)).content, /not a file of this skill/);
    assert.equal((await tool.execute({ name: "csv-report", listOnly: true }, execution)).content, "SKILL.md\nscripts/summary.py");
    const large = "reference\n".repeat(30_000) + "tail";
    await writeFile(path.join(skills[0]!.directory, "reference.txt"), large);
    const first = (await tool.execute({ name: "csv-report", path: "reference.txt" }, execution)).content;
    const page = JSON.parse(first.slice(0, first.indexOf("\n")));
    assert.equal(page.nextOffset, 30_000);
    assert.ok(first.length < tool.maxResultChars!);
    const tail = await tool.execute({ name: "csv-report", path: "reference.txt", offset: large.length - 4, expectedRevision: page.revision }, execution);
    assert.match(tail.content, /\ntail$/);
  });
});
