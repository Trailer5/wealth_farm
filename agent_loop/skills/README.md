# 技能配置与维护

这里是随 `agent_loop/` 发布的内置技能。技能是按需读取的任务说明，不是工具注册、依赖安装或权限授权。其他项目自有的技能放在运行时目录之外，覆盖升级时保留。

## 目录约定

每个技能在一个以技能名命名的子目录内。必须有普通文件 `SKILL.md`，可附带 `scripts/`、`references/` 等资源。示例路径为 `project-skills/project-summary/SKILL.md`：

```markdown
---
name: project-summary
description: Summarize a project status document when asked for a handoff.
---

# Project Summary

Read the supplied status document. Report current work, open decisions and the source of each finding.
```

`name` 必须与目录名相同，使用小写字母、数字和连字符。`description` 说明使用时机。多个加载目录不能提供同名技能。正文引用相对资源路径并说明依赖，不写入凭据或宿主绝对路径。

## 如何启用

- **独立 Node 宿主：** 配置 `skills` 时填技能的父目录，例如 `["./project-skills"]`，路径相对配置文件；要加载内置技能，显式添加安装目录下的 `agent_loop/skills`。空列表不加载技能。详细配置见 [Node 宿主](../node/README.md#configure)。
- **自定义宿主：** 用 [`loadSkills`](../src/skills/skills.ts) 加载目录，再按 Agent 或运行选出适用的技能。传给公共 worker 的 `skills` 会复制到工作区的 `skills/`；无工作区的 Agent 可用 `skillsSection` 和 `createSkillTool` 提供按需读取，并按普通工具规则声明和授权 `read_skill`。

首次启用时检查说明与引用文件能在目标执行器中读取、脚本依赖可用。按任务选用技能，不为加载它而启用不需要的网络或命令权限。内置技能各自的 `SKILL.md` 是使用说明；格式与加载行为由 [`skills.test.ts`](../tests/skills.test.ts) 验收。