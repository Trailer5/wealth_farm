import { api, json, runLines } from "./client.js";
import { byId, displayTime, element, icon, markdown, showNotice, showSession, statusLabel, usageLabel } from "./common.js";

const prompt = byId("prompt");
const list = byId("conversation-list");
const messages = byId("messages");
const activity = byId("activity-list");
const notice = byId("chat-notice");
const agentSelect = byId("agent-select");
let conversations = [];
let selected = null;
let active = null;
let loading = true;
let remoteActive = false;
const drafts = new Map();
let agent = "chat";
let agents = ["chat"];
let starters = {};

function renderList() {
  const query = byId("conversation-search").value.trim().toLowerCase();
  const visible = conversations.filter((item) => `${item.title} ${item.agent} ${item.id}`.toLowerCase().includes(query));
  const buttons = visible.map((item) => {
    const button = element("button", "rail-row");
    button.type = "button";
    if (item.id === selected) button.setAttribute("aria-current", "true");
    button.disabled = Boolean(active) || loading;
    const label = element("span", "row-copy");
    label.append(element("strong", "row-title", item.title), element("small", "muted", `${statusLabel(item.agent)} · ${item.active ? "In progress" : displayTime(item.updatedAt)}`));
    button.append(icon("chat"), label);
    button.addEventListener("click", () => void openConversation(item.id));
    return button;
  });
  list.replaceChildren(...(buttons.length ? buttons : [element("p", "muted empty-list", query ? "No matching conversations" : "No saved conversations")]));
  byId("conversation-count").textContent = String(conversations.length);
  byId("delete-chat").hidden = !conversations.some((item) => item.id === selected);
}

async function refreshList() {
  ({ conversations } = await json("conversations"));
  renderList();
}

function updateControls() {
  const busy = Boolean(active) || loading;
  byId("send").disabled = busy || remoteActive || !agents.includes(agent) || !prompt.value.trim();
  byId("stop-run").hidden = !active;
  byId("delete-chat").disabled = busy || remoteActive;
  byId("new-chat").disabled = busy;
  agentSelect.disabled = busy || selected !== null;
  for (const button of list.querySelectorAll("button")) button.disabled = busy;
}

function renderAgents() {
  byId("agent-field").hidden = agents.length <= 1 && agents.includes(agent);
  agentSelect.replaceChildren(...[...new Set([...agents, agent])].map((name) => {
    const option = element("option", "", statusLabel(name));
    option.value = name;
    return option;
  }));
  agentSelect.value = agent;
  byId("starters").replaceChildren(...(starters[agent] ?? []).map(({ label, input }) => {
    const button = element("button", "", label);
    button.type = "button";
    button.append(icon("chevron"));
    button.addEventListener("click", () => {
      prompt.value = input;
      updateControls();
      prompt.focus();
    });
    return button;
  }));
}

function setSelected(id) {
  if (selected !== id) {
    if (prompt.value) drafts.set(selected, prompt.value);
    else drafts.delete(selected);
    prompt.value = drafts.get(id) ?? "";
  }
  selected = id;
  const url = new URL(location.href);
  if (id) url.searchParams.set("conversation", id);
  else url.searchParams.delete("conversation");
  history.replaceState(null, "", url);
}

function addMessage(role, content) {
  const row = element("article", `message ${role === "user" ? "user-message" : "agent-message"}`);
  const avatar = element("span", "message-avatar");
  avatar.append(role === "user" ? "Y" : icon("workflow"));
  const copy = element("div", "message-copy");
  const text = role === "user" ? element("div", "message-text", content) : markdown(content);
  text.classList.add("message-text");
  copy.append(element("h3", "speaker", role === "user" ? "You" : statusLabel(agent)), text);
  row.append(avatar, copy);
  messages.append(row);
  return text;
}

function addActivity(title, description, failed = false) {
  activity.querySelector(".empty-list")?.remove();
  const row = element("div", "activity-item");
  if (failed) row.classList.add("failed");
  row.append(element("span", "activity-dot"), element("strong", "row-title", title));
  if (description) row.append(element("small", "muted", description));
  activity.prepend(row);
}

function showRun(runId, result) {
  const summary = byId("run-summary");
  summary.hidden = false;
  summary.replaceChildren(element("code", "record-id", runId));
  if (!result) return;
  const counts = [result.turns != null && `${result.turns} turn${result.turns === 1 ? "" : "s"}`, result.toolCalls != null && `${result.toolCalls} tool call${result.toolCalls === 1 ? "" : "s"}`].filter(Boolean);
  if (counts.length) summary.append(element("strong", "", counts.join(" · ")));
  const usage = usageLabel(result.usage ?? result, result.observations?.usage?.total?.missingUsageCalls);
  if (usage) summary.append(element("span", "muted", usage));
}

function recordEvent(event, prefix = "") {
  switch (event.type) {
    case "subagent_event": return recordEvent(event.event, "Sub-agent · ");
    case "run_started": return addActivity(`${prefix}${statusLabel(event.agentId)} started`, event.tools?.join(", "));
    case "model_request": return addActivity(`${prefix}Model turn ${event.turn}`, event.compaction && `${event.compaction.droppedMessages} messages compacted`);
    case "tool_finished": return addActivity(`${prefix}${event.name}: ${event.status}`, [`${event.durationMs} ms`, event.truncated && "Truncated", event.error].filter(Boolean).join(" · "), event.status !== "succeeded");
    case "context_summarized": return addActivity(`${prefix}Context summary`, event.error ?? `${event.summarizedMessages} messages`, Boolean(event.error));
    case "run_finished": return addActivity(`${prefix}${statusLabel(event.status)}`, event.error, Boolean(event.error));
  }
}

function resetActivity() {
  byId("run-summary").hidden = true;
  activity.replaceChildren(element("p", "muted empty-list", "No runs yet"));
  byId("artifacts").replaceChildren();
  byId("artifact-panel").hidden = true;
}

function renderArtifacts(artifact) {
  const button = element("button", "artifact");
  button.type = "button";
  button.title = artifact.summary || `Download ${artifact.name}`;
  button.append(icon("download"), element("span", "row-title", artifact.name + (artifact.truncated ? " (partial)" : "")));
  button.addEventListener("click", () => {
    const url = URL.createObjectURL(new Blob([artifact.content], { type: "application/octet-stream" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = artifact.name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
  byId("artifact-panel").hidden = false;
  byId("artifacts").append(button);
}

function scrollToLatest() {
  const scroll = byId("chat-scroll");
  scroll.scrollTop = scroll.scrollHeight;
}

function newConversation() {
  remoteActive = false;
  if (selected === null) prompt.value = "";
  setSelected(null);
  if (!agents.includes(agent)) agent = agents[0];
  renderAgents();
  byId("chat-title").textContent = "New conversation";
  byId("empty-chat").hidden = false;
  byId("chat-status").textContent = "Ready";
  messages.replaceChildren();
  resetActivity();
  showNotice(notice, "");
  renderList();
  updateControls();
  prompt.focus();
}

async function openConversation(id) {
  if (active || loading) return;
  loading = true;
  updateControls();
  showNotice(notice, "");
  try {
    const { conversation } = await json(`conversations/${encodeURIComponent(id)}`);
    setSelected(id);
    agent = conversation.agent ?? agent;
    renderAgents();
    byId("chat-title").textContent = conversation.title;
    messages.replaceChildren();
    byId("empty-chat").hidden = conversation.messages.length > 0;
    resetActivity();
    for (const turn of conversation.messages) addMessage(turn.role, turn.content || (turn.status ? statusLabel(turn.status) : ""));
    remoteActive = conversation.active;
    for (const run of conversation.runs) {
      addActivity(statusLabel(run.status), [displayTime(run.finishedAt), run.error, ...run.artifacts.map(file => file.name)].filter(Boolean).join(" · "), Boolean(run.error));
    }
    const last = conversation.runs.at(-1);
    if (last) showRun(last.runId, last);
    byId("chat-status").textContent = conversation.active ? "Run in progress" : "Ready";
    if (!agents.includes(agent)) showNotice(notice, "This agent is no longer enabled.");
    scrollToLatest();
  } catch (error) {
    showNotice(notice, error.message, true);
  } finally {
    loading = false;
    renderList();
    updateControls();
  }
}

byId("composer").addEventListener("submit", async (event) => {
  event.preventDefault();
  const input = prompt.value.trim();
  if (active || loading || remoteActive || !agents.includes(agent) || !input) return;
  prompt.value = "";
  drafts.delete(selected);
  if (!selected) {
    setSelected(crypto.randomUUID());
    byId("chat-title").textContent = input.slice(0, 80);
  }
  const state = { controller: new AbortController(), runId: null };
  active = state;
  showNotice(notice, "");
  byId("empty-chat").hidden = true;
  byId("chat-status").textContent = "Running";
  updateControls();
  addMessage("user", input);
  const answer = addMessage("assistant", "…");
  let text = "";
  let result;
  let status = "Failed";
  resetActivity();
  scrollToLatest();
  try {
    const response = await api("runs", { method: "POST", body: { agent, input, conversationId: selected }, signal: state.controller.signal });
    for await (const line of runLines(response)) {
      if (line.kind === "run") {
        state.runId = line.runId;
        showRun(state.runId);
      }
      if (line.kind === "error") throw new Error(line.error);
      if (line.kind === "event") {
        const detail = line.event;
        if (detail.type === "model_delta") {
          text += detail.text;
          answer.textContent = text;
          scrollToLatest();
        } else {
          if (detail.type === "model_response" && detail.toolCalls?.length) {
            text = "";
            answer.textContent = "…";
          }
          recordEvent(detail);
        }
      }
      if (line.kind === "artifact") renderArtifacts(line);
      if (line.kind === "result") result = line;
    }
    if (!result) throw new Error("The run ended without a result.");
    status = statusLabel(result.status);
    showRun(state.runId, result);
    answer.replaceChildren(markdown(result.finalText || text || status));
    if (result.error) showNotice(notice, result.error, true);
  } catch (error) {
    if (state.controller.signal.aborted) status = "Cancelled";
    else {
      if (!prompt.value) prompt.value = input;
      showNotice(notice, error.message, true);
    }
    answer.textContent = text || status;
    addActivity(status);
  } finally {
    active = null;
    byId("chat-status").textContent = status;
    updateControls();
    await refreshList().catch((error) => showNotice(notice, error.message, true));
    scrollToLatest();
  }
});

byId("stop-run").addEventListener("click", async () => {
  if (!active) return;
  const state = active;
  const button = byId("stop-run");
  button.disabled = true;
  byId("chat-status").textContent = "Stopping";
  try {
    if (state.runId) await json(`runs/${encodeURIComponent(state.runId)}`, { method: "DELETE" });
    else state.controller.abort();
  } catch (error) {
    if (active === state) showNotice(notice, error.message, true);
  } finally {
    button.disabled = false;
  }
});
byId("new-chat").addEventListener("click", newConversation);
byId("delete-chat").addEventListener("click", async () => {
  if (!selected || active || loading || !confirm("Delete this conversation?")) return;
  loading = true;
  updateControls();
  try {
    await json(`conversations/${encodeURIComponent(selected)}`, { method: "DELETE" });
    prompt.value = "";
    drafts.delete(selected);
    newConversation();
    await refreshList();
  } catch (error) {
    showNotice(notice, error.message, true);
  } finally {
    loading = false;
    updateControls();
  }
});
byId("conversation-search").addEventListener("input", renderList);
agentSelect.addEventListener("change", () => {
  if (selected) return;
  agent = agentSelect.value;
  renderAgents();
});
prompt.addEventListener("input", updateControls);
prompt.addEventListener("keydown", event => {
  if (event.key === "Enter" && !event.isComposing && (event.ctrlKey || event.metaKey)) {
    event.preventDefault();
    byId("composer").requestSubmit();
  }
});

updateControls();
try {
  const session = await showSession();
  agent = session.agent;
  agents = session.agents ?? [agent];
  starters = session.starters ?? {};
  renderAgents();
  byId("model-name").textContent = session.model;
  await refreshList();
  loading = false;
  updateControls();
  const id = new URL(location.href).searchParams.get("conversation");
  if (id) await openConversation(id);
} catch (error) {
  showNotice(notice, error.message, true);
}