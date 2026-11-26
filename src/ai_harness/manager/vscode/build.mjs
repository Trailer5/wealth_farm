import { build } from "esbuild";
import { copyFile, mkdir } from "node:fs/promises";

await mkdir("dist", { recursive: true });
await Promise.all([
  build({ entryPoints: ["src/extension.ts"], outfile: "dist/extension.cjs", bundle: true, platform: "node", target: "node20", external: ["vscode"] }),
  build({ entryPoints: ["src/webview.ts"], outfile: "dist/webview.js", bundle: true, platform: "browser", target: "es2022", minify: true, legalComments: "linked" }),
  build({ entryPoints: ["src/research-webview.ts"], outfile: "dist/research-webview.js", bundle: true, platform: "browser", target: "es2022", minify: true, legalComments: "linked" }),
  ...["report_archive.py", "report_editor_cli.py"].map((file) => copyFile(`../../../research_visualization/${file}`, `dist/${file}`)),
]);