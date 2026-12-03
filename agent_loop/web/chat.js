import { api, json, runLines } from "./client.js";
import { byId, displayTime, element, icon, showNotice, showSession, statusLabel } from "./common.js";

const prompt = byId("prompt");
const list = byId("conversation-list");
const messages = byId("messages");
const activity = byId("activity-list");
const notice = byId("chat-notice");
const agentSelect = byId("agent-select");
let conversations = [];
let selected = null;
let active = null;
let loading = false;
let agent = "chat";
let agents = ["chat"];

function renderList() {
  const query = byId("conversation-search").value.trim().toLowerCase();
  const visible = conversations.filter((item) => item.title.toLowerCase().includes(query));
  const buttons = visible.map((item) => {
    const button = element("button", "rail-row");
    button.type = "button";
    if (item.id === selected) button.setAttribute("aria-current", "true");
    button.disabled = Boolean(active) || loading;
    const label = element("span", "row-copy");
    label.append(element("strong", "row-title", item.title), element("small", "muted", item.active ? "In progress" : displayTime(item.updatedAt)));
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
  byId("send").disabled = busy || !agents.includes(agent) || !prompt.value.trim();
  byId("stop-run").hidden = !active;
  byId("delete-chat").disabled = busy;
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
}

function setSelected(id) {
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
  const text = element("div", "message-text", content);
  copy.append(element("h3", "speaker", role === "user" ? "You" : "Agent"), text);
  row.append(avatar, copy);
  messages.append(row);
  return text;
}

function addActivity(title, description) {
  activity.querySelector(".empty-list")?.remove();
  const row = element("div", "activity-item");
  row.append(element("span", "activity-dot"), element("strong", "row-title", title));
  if (description) row.append(element("small", "muted", description));
  activity.prepend(row);
}

function resetActivity() {
  activity.replaceChildren(element("p", "muted empty-list", "No runs yet"));
  byId("artifacts").replaceChildren();
  byId("artifact-panel").hidden = true;
}

function renderArtifacts(artifact) {
  const button = element("button", "artifact");
  button.type = "button";
  button.title = artifact.summary || `Download ${artifact.name}`;
  button.append(icon("download"), element("span", "row-title", artifact.name));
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
  setSelected(null);
  if (!agents.includes(agent)) agent = agents[0];
  renderAgents();
  prompt.value = "";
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
    for (const run of conversation.runs) addActivity(statusLabel(run.status), displayTime(run.finishedAt));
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
  if (active || loading || !agents.includes(agent) || !input) return;
  if (!selected) {
    setSelected(crypto.randomUUID());
    byId("chat-title").textContent = input.slice(0, 80);
  }
  const state = { controller: new AbortController(), runId: null };
  active = state;
  showNotice(notice, "");
  byId("empty-chat").hidden = true;
  byId("chat-status").textContent = "Running";
  prompt.value = "";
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
      if (line.kind === "run") state.runId = line.runId;
      if (line.kind === "event") {
        const detail = line.event;
        if (detail.type === "model_delta") {
          text += detail.text;
          answer.textContent = text;
          scrollToLatest();
        } else if (detail.type !== "run_finished") {
          addActivity(statusLabel(detail.type), detail.tool ?? detail.name ?? detail.agentId ?? "");
        }
      }
      if (line.kind === "artifact") renderArtifacts(line);
      if (line.kind === "result") result = line;
    }
    if (!result) throw new Error("The run ended without a result.");
    status = statusLabel(result.status);
    answer.textContent = result.finalText || text || status;
    if (result.error) showNotice(notice, result.error, true);
    addActivity(status, `${result.toolCalls ?? 0} tool calls · ${result.turns ?? 0} turns`);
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
agentSelect.addEventListener("change", () => { if (!selected) agent = agentSelect.value; });
prompt.addEventListener("input", updateControls);
for (const starter of document.querySelectorAll("[data-prompt]")) starter.addEventListener("click", () => {
  prompt.value = starter.dataset.prompt;
  updateControls();
  prompt.focus();
});

updateControls();
try {
  const session = await showSession();
  agent = session.agent;
  agents = session.agents ?? [agent];
  renderAgents();
  byId("model-name").textContent = session.model;
  await refreshList();
  const id = new URL(location.href).searchParams.get("conversation");
  if (id) await openConversation(id);
} catch (error) {
  showNotice(notice, error.message, true);
}