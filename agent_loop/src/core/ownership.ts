import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";

// Sandbox and workspace names embed the owning host pid so a later process can tell live ones from orphans.
export function ownedName(prefix: string): string {
  return `${prefix}-p${process.pid}-${randomUUID().slice(0, 8)}`;
}

export function ownerPidFromName(name: string): number | undefined {
  const match = /-p(\d+)-[A-Za-z0-9]{6,8}(?:\.scope)?$/.exec(name);
  return match ? Number(match[1]) : undefined;
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: string }).code === "EPERM";
  }
}

export function isOrphanName(name: string): boolean {
  const pid = ownerPidFromName(name);
  return pid !== undefined && !isProcessAlive(pid);
}

export function cleanupOnExit(child: ChildProcess, cleanup?: (pid: number) => Promise<unknown>): Promise<void> {
  const pid = child.pid;
  if (!cleanup || pid === undefined) return Promise.resolve();
  return new Promise<void>(resolve => {
    child.once("exit", async () => {
      try {
        await cleanup(pid);
      } catch (error) {
        console.error(`[agent] cleanup failed for runner ${pid}:`, error);
      } finally {
        resolve();
      }
    });
  });
}
