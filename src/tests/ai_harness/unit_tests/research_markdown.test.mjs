import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const extension = new URL("../../../ai_harness/manager/vscode/", import.meta.url);
const requireFromExtension = createRequire(new URL("package.json", extension));
const bundle = await requireFromExtension("esbuild").build({
  entryPoints: [fileURLToPath(new URL("src/research-markdown.ts", extension))], bundle: true, platform: "node", format: "esm", write: false,
});
const { renderReport, updateCells, pasteCells, appendNote } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].contents).toString("base64")}`);

const pending = "\u5f85\u586b";
const source = ["\uFEFF# Report", "", "| A | B | C |", "| - | - | - |", `| \`a\\|b\` | ${pending} |  |`,
  "| fixed |  |  |", "", "```md", "| A | B |", "| - | - |", "|  |  |", "```", ""].join("\r\n");

test("table fills preserve unrelated original Markdown, CRLF and BOM", () => {
  const { html, cells } = renderReport(source);
  assert.equal(cells.length, 4);
  assert.match(html, /data-cell="0"/);
  assert.equal(updateCells(source, cells, new Map()), source);
  const values = pasteCells(cells, cells[0], "5|6\tx\r\ny\tz");
  const filled = updateCells(source, cells, values);
  assert.equal(filled, source.replace(`${pending} |  |`, "5&#124;6 | x |").replace("fixed |  |  |", "fixed | y | z |"));
  assert.match(renderReport(filled).html, /5\|6/);
  assert.ok(appendNote(filled, "one\ntwo").startsWith(filled));
  assert.ok(appendNote(filled, "one\ntwo").endsWith("one\r\ntwo\r\n"));
});

test("paste does not spill into existing data, rows, or another table", () => {
  const { cells } = renderReport(source);
  assert.equal(pasteCells(cells, cells[0], "one\ttwo\tthree"), undefined);
  assert.equal(pasteCells(cells, cells[2], "one\ntwo"), undefined);
  assert.equal(pasteCells(cells, cells[0], "one\ttwo\nthree"), undefined);
});

test("HTML, remote images and live links are inert in report HTML", () => {
  const { html } = renderReport('<script>alert(1)</script> [link](https://example.com) ![alt](https://example.com/test.png)');
  assert.doesNotMatch(html, /<script|<img|<a\b/);
  assert.match(html, /data-image=/);
});