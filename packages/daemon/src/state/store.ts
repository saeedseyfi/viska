// Local state under VISKA_HOME, readable by its OS user only.
import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export function viskaHome(): string {
  return process.env.VISKA_HOME || join(homedir(), ".viska");
}

export class Store {
  constructor(readonly root: string) {}

  path(...parts: string[]): string {
    return join(this.root, ...parts);
  }

  ensureDir(...parts: string[]): string {
    const p = this.path(...parts);
    mkdirSync(p, { recursive: true, mode: 0o700 });
    return p;
  }

  init(): void {
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    chmodSync(this.root, 0o700);
    this.ensureDir("threads");
    this.ensureDir("members");
  }

  readJson<T>(...parts: string[]): T | null {
    const p = this.path(...parts);
    if (!existsSync(p)) return null;
    return JSON.parse(readFileSync(p, "utf8")) as T;
  }

  /** Writes through a temporary file and a rename, so readers never see half a file. */
  writeJson(value: unknown, ...parts: string[]): void {
    const p = this.path(...parts);
    const tmp = `${p}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
    renameSync(tmp, p);
  }

  append(line: string, ...parts: string[]): void {
    appendFileSync(this.path(...parts), line + "\n", { mode: 0o600 });
  }

  readLines(...parts: string[]): string[] {
    const p = this.path(...parts);
    if (!existsSync(p)) return [];
    return readFileSync(p, "utf8").split("\n").filter(Boolean);
  }

  list(...parts: string[]): string[] {
    const p = this.path(...parts);
    return existsSync(p) ? readdirSync(p) : [];
  }

  remove(...parts: string[]): void {
    rmSync(this.path(...parts), { recursive: true, force: true });
  }
}
