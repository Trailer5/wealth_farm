# Porting Checklist (per LLM / agent platform)

This skill is tool-agnostic. Use this checklist to move it to any agent.

## One-command deploy (recommended)

`scripts/deploy.sh` packages/installs the whole skill folder. POSIX `sh`; only
needs coreutils, plus `rsync`/`ssh`/`tar` for the remote/tar modes.

```sh
# install into another repo/checkout for a given platform
scripts/deploy.sh --target vscode  --dest ~/proj          # .github/skills/<name>/
scripts/deploy.sh --target claude  --dest ~/proj          # .claude/skills/<name>/
scripts/deploy.sh --target agents  --dest ~/proj          # .agents/skills/<name>/
scripts/deploy.sh --target vscode-user                    # ~/.copilot personal dir

# push to another MACHINE over ssh (rsync, falls back to scp)
scripts/deploy.sh --target claude --remote user@host --dest '~'

# portable artifacts
scripts/deploy.sh --tar    --out /tmp/kernel-issue-debug.tgz        # copy anywhere
scripts/deploy.sh --bundle --out /tmp/kernel-issue-debug.bundle.md  # paste-as-prompt

scripts/deploy.sh --list-targets
```

- `--target` maps to the platform's skills dir (table below); pass a literal
  path to install anywhere.
- `--tar` makes a relocatable tarball: `tar -C <skills-dir> -xzf <file>.tgz`.
- `--bundle` concatenates `SKILL.md` + every `references/*.md` + the scripts into
  ONE Markdown file to paste as a system/developer prompt into **any LLM that has
  no skill loader** (manual progressive-loading fallback).

## Universal steps (manual equivalent)

1. Copy the entire `kernel-issue-debug/` folder (SKILL.md + references/ +
   scripts/ + tests/). Keep relative structure intact.
2. Ensure the folder `name` still matches the `name:` field in SKILL.md.
3. Run the `tests/` cases (see evaluation.md). All pass → port verified.

## Per-platform target directory

| Platform | Skills directory | Notes |
|----------|------------------|-------|
| VS Code Copilot | `.github/skills/<name>/` or `.agents/skills/<name>/` | Auto-discovered; also `~/.copilot/skills/` for personal |
| Claude Code / Claude Agents | `.claude/skills/<name>/` | Same SKILL.md format |
| Generic / OpenAI-style agents | `.agents/skills/<name>/` or paste SKILL.md as context | If no loader, see below |
| One source, many targets | symlink the source folder into each dir | Single source of truth |

## If the target has no skill loader

Some runtimes don't auto-scan skills. Then:

1. Paste `SKILL.md` body as a **system/developer prompt**.
2. Provide the relevant `references/*.md` inline **only when** the triage step
   selects that class (mirrors progressive loading manually).
3. If the runtime can't run shell, apply `extract_traces.sh`'s grep patterns by
   hand — they are documented in the script comments.

## Frontmatter portability

| Field | Portable? | Notes |
|-------|-----------|-------|
| `name` | Yes | Universal; must match folder |
| `description` | Yes | Universal discovery field |
| `argument-hint` | Mostly | Ignored by runtimes that lack slash UI; harmless |
| `user-invocable` / `disable-model-invocation` | VS Code-specific | Ignored elsewhere; harmless to leave |

Keep the body free of platform-specific syntax. Use plain Markdown and POSIX
`sh` so nothing needs rewriting per platform.

## Verifying a port

- [ ] Folder copied with structure intact
- [ ] `name` matches folder
- [ ] Skill is discoverable (slash menu) OR pasted as context
- [ ] `extract_traces.sh` runs (or patterns applied manually)
- [ ] All `tests/` cases classify correctly

## Changelog
- v1: universal steps, per-platform dirs, no-loader fallback, frontmatter table.
- v2: added `scripts/deploy.sh` one-command deploy (local/remote/tar/bundle).
