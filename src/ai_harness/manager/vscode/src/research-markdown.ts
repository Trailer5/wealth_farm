import MarkdownIt from "markdown-it";

export type Cell = { id: string; row: number; column: number; table: number; start: number; end: number; placeholder: string };

const markdown = new MarkdownIt({ html: false, linkify: false });
const markers = new Set(["", "待填", "待填写", "待补充", "[待填]", "[待填写]", "[待补充]"]);
markdown.renderer.rules.link_open = () => "";
markdown.renderer.rules.link_close = () => "";
markdown.renderer.rules.image = (tokens, index) => {
  const token = tokens[index];
  const src = markdown.utils.escapeHtml(token.attrGet("src") ?? "");
  const label = markdown.utils.escapeHtml(token.content || "图表");
  return `<span class="report-image" data-image="${src}" data-label="${label}">${label}</span>`;
};

function columns(line: string, start: number): { start: number; end: number; text: string }[] {
  const first = line.length - line.trimStart().length;
  const end = line.trimEnd().length;
  const boundaries: number[] = [];
  for (let cursor = first; cursor < end; cursor++) {
    if (line[cursor] === "|" && line[cursor - 1] !== "\\") boundaries.push(cursor);
  }
  if (!boundaries.length) return [];
  const startsWithPipe = boundaries[0] === first;
  const endsWithPipe = boundaries.at(-1) === end - 1;
  if (!startsWithPipe) boundaries.unshift(first - 1);
  if (!endsWithPipe) boundaries.push(end);
  return boundaries.slice(1).map((right, index) => {
    const left = boundaries[index] + 1;
    const raw = line.slice(left, right);
    const text = raw.trim();
    const offset = text ? raw.length - raw.trimStart().length : Math.ceil(raw.length / 2);
    return { start: start + left + offset, end: start + left + offset + text.length, text };
  });
}

export function renderReport(source: string): { html: string; cells: Cell[] } {
  const tokens = markdown.parse(source, {});
  const lines = [...source.matchAll(/[^\r\n]*(?:\r\n|\r|\n|$)/g)];
  const cells: Cell[] = [];
  let table = -1;
  let topLevel = false;
  let row = -1;
  let column = 0;
  let size = 0;
  let header = false;
  let spans: ReturnType<typeof columns> = [];
  for (const token of tokens) {
    if (token.type === "table_open") {
      table++;
      topLevel = token.level === 0;
      row = -1;
      size = 0;
    } else if (token.type === "thead_open") header = true;
    else if (token.type === "thead_close") header = false;
    else if (token.type === "tr_open") {
      column = 0;
      if (!header) row++;
      const line = token.map ? lines[token.map[0]] : undefined;
      spans = line && topLevel ? columns(line[0].replace(/[\r\n]+$/, ""), line.index) : [];
    } else if (token.type === "th_open" || token.type === "td_open") {
      const align = token.attrGet("style")?.split(":")[1];
      token.attrs = align && ["left", "right", "center"].includes(align) ? [["class", `align-${align}`]] : null;
      if (header) size++;
      else if (spans.length === size) {
        const span = spans[column];
        if (span && markers.has(span.text)) {
          const id = String(cells.length);
          cells.push({ id, row, column, table, start: span.start, end: span.end, placeholder: span.text });
          token.attrSet("data-cell", id);
        }
      }
      column++;
    }
  }
  return { html: markdown.renderer.render(tokens, markdown.options, {}), cells };
}

function plainCell(value: string): string {
  return value.trim().replace(/[\r\n\t]/g, " ").replace(/[&<>\\|`*_~[\]]/g, (char) => `&#${char.charCodeAt(0)};`);
}

export function updateCells(source: string, cells: readonly Cell[], values: ReadonlyMap<string, string>): string {
  const chunks: string[] = [];
  let cursor = 0;
  for (const cell of cells) {
    const value = values.get(cell.id);
    if (value === undefined || !value.trim() || value === cell.placeholder) continue;
    chunks.push(source.slice(cursor, cell.start), plainCell(value));
    cursor = cell.end;
  }
  return chunks.length ? chunks.join("") + source.slice(cursor) : source;
}

export function pasteCells(cells: readonly Cell[], target: Cell, clipboard: string): Map<string, string> | undefined {
  const grid = clipboard.replace(/\r\n?|\n/g, "\n").replace(/\n$/, "").split("\n").map((row) => row.split("\t"));
  const width = grid[0].length;
  if (grid.length * width > cells.length || grid.some((row) => row.length !== width)) return undefined;
  const available = new Map(cells.filter((cell) => cell.table === target.table).map((cell) => [`${cell.row}/${cell.column}`, cell.id]));
  const values = new Map<string, string>();
  for (const [row, entries] of grid.entries()) {
    for (const [column, value] of entries.entries()) {
      const id = available.get(`${row + target.row}/${column + target.column}`);
      if (id === undefined) return undefined;
      values.set(id, value);
    }
  }
  return values;
}

export function appendNote(source: string, note: string): string {
  if (!note.trim()) return source;
  const newline = source.match(/\r\n|\n|\r/)?.[0] ?? "\n";
  const trailing = (source.match(/(?:\r\n|[\r\n])+$/)?.[0].match(/\r\n|[\r\n]/g) ?? []).length;
  return `${source}${newline.repeat(Math.max(0, 2 - trailing))}## 补充说明${newline}${newline}${note.trim().replace(/\r\n|\r|\n/g, newline)}${newline}`;
}