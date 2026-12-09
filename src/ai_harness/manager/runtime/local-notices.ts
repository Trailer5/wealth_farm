import { readFile } from "node:fs/promises";
import path from "node:path";
import { withFileLock, writeFileAtomic, type Notifier } from "../../../../agent_loop/src/index.ts";

type LocalNotice = { readonly kind: "report" | "risk"; readonly id: string; readonly at: string; readonly message: string };

const noticeFile = (root: string) => path.join(root, "owner-inbox.json");

export async function readLocalNotices(root: string): Promise<LocalNotice[]> {
  try { return JSON.parse(await readFile(noticeFile(root), "utf8")) as LocalNotice[]; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

export function localNotifier(root: string): Notifier {
  const file = noticeFile(root);
  const change = (id: string, notice?: LocalNotice) => withFileLock(`${file}.lock`, async () => {
    const remaining = (await readLocalNotices(root)).filter((item) => item.id !== id);
    if (notice) remaining.push(notice);
    await writeFileAtomic(file, `${JSON.stringify(remaining.slice(-100))}\n`, 0o600);
  });
  return {
    send: ({ reportId, title, reason }) => change(reportId, { kind: "report", id: reportId, at: new Date().toISOString(), message: `${title}: ${reason}` }),
    post: (notice, note) => change(notice.id, { kind: "risk", id: notice.id, at: notice.at,
      message: `${notice.action}\nRecovery: ${notice.recovery}${note ? `\nOutcome: ${note}` : ""}` }),
    withdraw: (id) => change(id),
  };
}