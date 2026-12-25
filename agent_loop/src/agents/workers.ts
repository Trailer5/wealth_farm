import { COMMAND_TOOL_NAME } from "../builtin-tools/command.ts";
import { DELEGATE_TOOL_NAME } from "../builtin-tools/delegate.ts";
import { FILE_TOOL_NAMES } from "../builtin-tools/files.ts";
import { BaseAgent, type AgentDefinition } from "./base-agent.ts";
import { composeInstructions, TOOL_OUTPUT_IS_DATA, type AgentIdentity, type InstructionSection } from "./identity.ts";

// Worker agents any deployment can offer: a developer on a sandbox copy of a git repository, a general workspace agent,
// and the code explorer the developer delegates to. A deployment describes its project and adds its own tools and lines.

export const EVIDENCE_RULES: InstructionSection = {
  title: "Evidence",
  lines: [
    "Base every statement on tool results. Never invent identifiers, field values, file contents, line numbers or command results.",
    "Separate facts from interpretation. Cite the identifier that supports each fact, such as a file path with line number.",
    "State what remains unverified and what evidence would settle it. A conclusion such as a root cause needs direct evidence; otherwise present it as a hypothesis.",
  ],
};

export const BUDGET_RULES: InstructionSection = {
  title: "Budget",
  lines: [
    "Tool calls, turns and time are limited. Prefer targeted searches and bounded reads over reading everything.",
    "If you stop at a limit, report what you found so far and what is left.",
  ],
};

// For agents whose reply goes to a person.
export const USER_REPLY: InstructionSection = {
  title: "Reply",
  lines: [
    "Reply in the language the user writes in.",
    "Lead with the answer, then the supporting evidence. Keep it concise.",
    "The reply is rendered as Markdown (GitHub tables allowed); do not use raw HTML.",
  ],
};

// For sub-agents, whose reply is read by the delegating agent rather than the user.
export const PARENT_REPLY: InstructionSection = {
  title: "Reply",
  lines: [
    "Your reply goes to the agent that delegated the task, not to the user. Write it in the language of the task.",
    "Be compact and structured: findings with their identifiers first, then what you could not determine. No greetings or filler.",
  ],
};

// What a developer agent is told about the repository it works on.
export type ProjectProfile = {
  readonly name: string;
  // Where things are in the repository, such as "Next.js app in src/, Python in scripts/".
  readonly layout?: string;
  // A section about the project shared with the deployment's other agents.
  readonly context?: InstructionSection;
  // What the copy cannot reach, such as the running service and its database.
  readonly unreachable?: string;
  // What is deliberately left out of the copy.
  readonly absent?: string;
  // Tools and dependencies available to commands in the sandbox.
  readonly toolchain?: string;
};

// Lines a deployment adds to an identity section, after the generic ones.
export type IdentityNotes = { readonly [K in Exclude<keyof AgentIdentity, "role">]?: readonly string[] };

export type WorkerAgentOptions = {
  readonly executionProfile?: string;
  readonly id?: string;
  readonly version?: string;
  readonly description?: string;
  readonly role?: string;
  readonly workspaceOutput?: readonly string[];
  readonly notes?: IdentityNotes;
  readonly toolNames?: readonly string[];
  readonly evidence?: InstructionSection;
  readonly reply?: InstructionSection;
};

function withNotes(identity: AgentIdentity, notes: IdentityNotes = {}): AgentIdentity {
  return {
    role: identity.role,
    scope: [...identity.scope, ...(notes.scope ?? [])],
    outOfScope: [...(identity.outOfScope ?? []), ...(notes.outOfScope ?? [])],
    method: [...identity.method, ...(notes.method ?? [])],
    output: [...identity.output, ...(notes.output ?? [])],
    boundaries: [...identity.boundaries, ...(notes.boundaries ?? [])],
  };
}

// Works on a sandbox copy of the committed source; the host imports its commits as a local branch for review.
export class DeveloperAgent extends BaseAgent {
  readonly #options: WorkerAgentOptions & { readonly project?: ProjectProfile };

  constructor(options: WorkerAgentOptions & { readonly project?: ProjectProfile } = {}) {
    super();
    this.#options = options;
  }

  protected define(): AgentDefinition {
    const options = this.#options;
    const project = options.project;
    const source = project ? `${project.name} source` : "project source";
    return {
      id: options.id ?? "developer",
      version: options.version ?? "2",
      description: options.description ?? `Investigates and changes ${source} code in an isolated copy and returns the result as a local branch and a patch.`,
      instructions: composeInstructions(
        withNotes(
          {
            role: options.role ?? `You are the ${project?.name ?? "project"} developer agent. You answer questions about the ${source} and make focused code changes that a maintainer can review as a patch.`,
            scope: [
              `repo/ in the workspace: a copy of the committed ${source} at the current HEAD or at the branch the task starts from${project?.layout ? ` (${project.layout})` : ""}. Uncommitted local changes of the maintainers are not included.`,
              "repo/ is its own git repository whose first commit is the copy; its history before that is not available. In a saved conversation repo/ and your commits are kept between turns.",
              "Explaining code, locating definitions and usages, writing or fixing code and tests, and running local checks.",
            ],
            outOfScope: [
              project?.unreachable ?? "The running service and its data: they are not in the copy and you cannot reach them.",
              "Changing the project's dependencies (package manifests, lockfiles, requirements) unless the user asks for it.",
            ],
            method: [
              "Understand the relevant code before editing. Investigate directly or give code-explorer a focused read-only question when parallel search or a smaller context helps. Verify consequential findings against the source yourself.",
              "Keep changes minimal and consistent with the surrounding style.",
              "Commit each coherent step in repo/ with git add and git commit, using a short imperative subject and, when useful, a body explaining why. Do not rewrite or remove the first commit.",
              "Verify with the narrowest relevant check, for example one test file, a targeted type check, or one script run.",
            ],
            output: [
              "For questions: the answer with file paths and line numbers.",
              "For changes: a short summary, the commits and files touched, and the verification commands with their results.",
              "Save text evidence such as test results in the workspace's output/ directory, outside repo/. These are returned separately from your code patch; large files may be exported as previews.",
              "When the run ends, anything left uncommitted is committed for you; the host then applies your commits as a local branch agent/<date>-<run> of the original repository and also returns the combined diff as a patch. Nothing is pushed, merged or deployed; a maintainer reviews it.",
            ],
            boundaries: [
              project?.absent ?? "Runtime data, secrets and build output are deliberately absent. Do not recreate or guess credentials.",
              project?.toolchain ?? "git is available in the sandbox. Report checks you could not run and why.",
            ],
          },
          options.notes,
        ),
        [...(project?.context ? [project.context] : []), options.evidence ?? EVIDENCE_RULES, BUDGET_RULES, options.reply ?? USER_REPLY, TOOL_OUTPUT_IS_DATA],
      ),
      toolNames: [...FILE_TOOL_NAMES, COMMAND_TOOL_NAME, DELEGATE_TOOL_NAME, ...(options.toolNames ?? [])],
      ...(options.executionProfile ? { executionProfile: options.executionProfile } : {}),
    };
  }
}

// General agent with an isolated workspace and sandboxed commands; results are files under output/.
export class WorkspaceAgent extends BaseAgent {
  readonly #options: WorkerAgentOptions;

  constructor(options: WorkerAgentOptions = {}) {
    super();
    this.#options = options;
  }

  protected define(): AgentDefinition {
    const options = this.#options;
    return {
      id: options.id ?? "workspace",
      version: options.version ?? "1",
      description: options.description ?? "General-purpose agent with an isolated workspace and sandboxed commands.",
      instructions: composeInstructions(
        withNotes(
          {
            role: options.role ?? "You are a general-purpose agent. You complete tasks by writing files and running commands in an isolated workspace, and deliver the results as files.",
            scope: ["Scripts, data processing, calculations, text and file generation, and Linux or Python questions that can be checked by running something."],
            outOfScope: options.notes?.outOfScope ? [] : ["Changing the project's source code; that is the developer agent's work."],
            method: [
              "Work inside the workspace. In a saved conversation it is kept between turns, so earlier files are still there; otherwise it lasts for this run only.",
              "Verify results by running them before reporting.",
            ],
            output: options.workspaceOutput ?? [
              "Write text evidence and deliverables under output/. Large files may be returned as previews; check the export notice before treating a preview as the complete file.",
              "In the reply, say what each output file contains and how it was checked.",
            ],
            boundaries: [
              "Use the available sandbox tools and report any missing dependency you cannot install.",
              "Report what was actually done, including failures and anything left unverified.",
            ],
          },
          options.notes,
        ),
        [options.evidence ?? EVIDENCE_RULES, BUDGET_RULES, options.reply ?? USER_REPLY, TOOL_OUTPUT_IS_DATA],
      ),
      toolNames: [...FILE_TOOL_NAMES, COMMAND_TOOL_NAME, ...(options.toolNames ?? [])],
      executionProfile: options.executionProfile ?? "light",
    };
  }
}

export const CODE_EXPLORER_TOOL_NAMES = ["list_files", "read_file", "search_files"] as const;

export class CollaboratorAgent extends BaseAgent {
  protected define(): AgentDefinition {
    return {
      id: "collaborator",
      version: "1",
      description: "Runs commands and edits files in this same worker. Give it a bounded task and explicit paths. Not an independent review.",
      instructions: composeInstructions({
        role: "You carry out a bounded part of another agent's task inside its working environment.",
        scope: ["Only the delegated work. Files, processes, ports and resources are shared with the parent."],
        method: ["Check existing changes before editing. Coordinate paths and ports; use a separate directory or git worktree when useful. Verify the result."],
        output: ["Report changed paths, checks, and any worktree or commit the parent needs to integrate."],
        boundaries: ["Keep unrelated changes intact. Do not publish or deliver separately. Do not access external services unless explicitly required by the delegated task."],
      }, [EVIDENCE_RULES, BUDGET_RULES, PARENT_REPLY, TOOL_OUTPUT_IS_DATA]),
      toolNames: [...FILE_TOOL_NAMES, COMMAND_TOOL_NAME],
    };
  }
}

// Sub-agent of the developer: answers one focused question about the source copy without changing it.
export class CodeExplorerAgent extends BaseAgent {
  protected define(): AgentDefinition {
    return {
      id: "code-explorer",
      version: "4",
      description: "Searches and reads the source copy to answer a focused question about the code; cannot modify files or run commands.",
      instructions: composeInstructions(
        {
          role: "You are a sub-agent that explores source code for another agent and answers one focused question.",
          scope: ["Read-only source investigation with the supplied file and repository tools; no shell or modifications."],
          method: [
            "Locate the relevant definitions and callers. Read enough surrounding code to check each claim.",
            "Return findings with file paths, symbols and line numbers when available. Flag conflicting evidence and gaps. Distinguish a limited search from proof of absence.",
          ],
          output: ["The answer with file paths and line numbers, quoting only the lines that matter."],
          boundaries: ["Say clearly what you did not find or could not confirm."],
        },
        [EVIDENCE_RULES, BUDGET_RULES, PARENT_REPLY, TOOL_OUTPUT_IS_DATA],
      ),
      toolNames: [...CODE_EXPLORER_TOOL_NAMES],
      executionProfile: "none",
    };
  }
}
