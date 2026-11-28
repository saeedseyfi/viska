// The lock file that keeps one daemon per OS user.
import { closeSync, existsSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";

/** The pid in the lock file, if that process lives. */
export function readPid(path: string): number | null {
  if (!existsSync(path)) return null;
  const pid = Number(readFileSync(path, "utf8").trim());
  return Number.isInteger(pid) && pid > 0 && alive(pid) ? pid : null;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Takes the lock, or returns the pid of the daemon that holds it. */
export function acquireLock(path: string): { ok: true } | { ok: false; pid: number } {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, "wx", 0o600);
      writeSync(fd, String(process.pid));
      closeSync(fd);
      return { ok: true };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const pid = readPid(path);
      if (pid && pid !== process.pid) return { ok: false, pid };
      rmSync(path, { force: true }); // Stale lock of a daemon that died.
    }
  }
  throw new Error(`cannot take the lock ${path}`);
}

export function releaseLock(path: string): void {
  rmSync(path, { force: true });
}
