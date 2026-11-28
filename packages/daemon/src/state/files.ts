// File helpers for the daemon's state, readable by its OS user only.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";

export function ensureDir(path: string): string {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  return path;
}

/** The parsed file; null when it is missing or not JSON. */
export function readJson<T>(path: string): T | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}

/** Writes through a temporary file and a rename, so readers never see half a file. */
export function writeJson(path: string, value: unknown): void {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
  renameSync(tmp, path);
}

export function appendLine(path: string, line: string): void {
  appendFileSync(path, line + "\n", { mode: 0o600 });
}

export function readLines(path: string): string[] {
  return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : [];
}

export const listDir = (path: string): string[] => (existsSync(path) ? readdirSync(path) : []);

export const remove = (path: string): void => rmSync(path, { recursive: true, force: true });
