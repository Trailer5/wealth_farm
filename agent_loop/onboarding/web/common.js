import { json } from "./client.js";

export const byId = (id) => document.getElementById(id);

const parser = globalThis.markdownit?.({ html: false, breaks: true }).disable("image");
if (parser) parser.validateLink = url => /^https?:\/\//i.test(url);

export function markdown(text) {
  const content = element("div", "prose", text);
  if (parser) {
    content.classList.add("markdown");
    content.innerHTML = parser.render(text);
    for (const link of content.querySelectorAll("a")) {
      link.target = "_blank";
      link.rel = "noopener noreferrer";
    }
  }
  return content;
}

export function usageLabel(usage, missing = 0) {
  if (usage?.inputTokens == null) return "";
  if (missing && !usage.inputTokens && !usage.outputTokens) return "Usage unavailable";
  const parts = [`${usage.inputTokens.toLocaleString()} in`];
  if (usage.outputTokens != null) parts.push(`${usage.outputTokens.toLocaleString()} out`);
  const reported = usage.cacheReportedInputTokens ?? usage.inputTokens;
  if (reported > 0 && usage.cachedInputTokens != null) parts.push(`${(100 * usage.cachedInputTokens / reported).toFixed(1)}% cached`);
  if (missing || reported < usage.inputTokens) parts.push("partial coverage");
  return parts.join(" · ");
}

export function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function icon(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", `./icons.svg#${name}`);
  svg.setAttribute("aria-hidden", "true");
  svg.append(use);
  return svg;
}

export function displayTime(value) {
  if (!value) return "Not scheduled";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(date);
}

export function statusLabel(status = "unknown") {
  return status.replace(/[-_]/g, " ").replace(/^./, (letter) => letter.toUpperCase());
}

export function showNotice(node, message, error = false) {
  node.hidden = !message;
  node.textContent = message;
  node.classList.toggle("error", error);
}

export async function showSession() {
  const session = await json("session");
  byId("environment").textContent = session.demo ? "Local demo" : "Local preview";
  return session;
}

const themeKey = "agent-loop-theme";
const themeToggle = byId("theme-toggle");
const systemTheme = matchMedia("(prefers-color-scheme: dark)");
const root = document.documentElement;

function applyTheme(theme) {
  if (theme === "light" || theme === "dark") root.dataset.theme = theme;
  else delete root.dataset.theme;
  themeToggle.setAttribute("aria-pressed", String(root.dataset.theme ? root.dataset.theme === "dark" : systemTheme.matches));
}

let savedTheme;
try { savedTheme = localStorage.getItem(themeKey); } catch {}
applyTheme(savedTheme);
themeToggle.addEventListener("click", () => {
  const theme = themeToggle.getAttribute("aria-pressed") === "true" ? "light" : "dark";
  applyTheme(theme);
  try { localStorage.setItem(themeKey, theme); } catch {}
});
systemTheme.addEventListener("change", () => applyTheme(root.dataset.theme));
window.addEventListener("storage", (event) => {
  if (event.key === themeKey || event.key === null) applyTheme(event.newValue);
});