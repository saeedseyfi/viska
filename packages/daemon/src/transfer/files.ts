// Files on disk for transfers: checking and hashing what is sent, reading and writing at offsets.
import { closeSync, fstatSync, openSync, readSync, writeSync } from "node:fs";
import { basename, isAbsolute } from "node:path";
import { CHUNK_SIZE, hex, MAX_FILE_NAME, MAX_FILES, MAX_FILES_TOTAL, newId, sha256Hasher, utf8, type FileEntry } from "@viska/protocol";
import { DaemonError } from "../errors";

export interface LocalFile {
  path: string;
  entry: FileEntry;
}

/** Checks the paths and hashes the files, for a files message. */
export function prepareFiles(paths: string[]): LocalFile[] {
  if (paths.length > MAX_FILES) throw new DaemonError("too_large", `files: more than ${MAX_FILES}`);
  const out: LocalFile[] = [];
  let total = 0;
  for (const p of paths) {
    if (!isAbsolute(p)) throw new DaemonError("bad_request", `files: ${p} is not an absolute path`);
    let fd: number;
    try {
      fd = openSync(p, "r");
    } catch {
      throw new DaemonError("file_not_found", `files: ${p} does not exist or cannot be read`);
    }
    try {
      const st = fstatSync(fd);
      if (!st.isFile()) throw new DaemonError("file_not_found", `files: ${p} is not a regular file`);
      total += st.size;
      if (total > MAX_FILES_TOTAL) throw new DaemonError("too_large", `files: over ${MAX_FILES_TOTAL} bytes in total`);
      const h = sha256Hasher();
      const buf = new Uint8Array(CHUNK_SIZE);
      for (let pos = 0; pos < st.size; ) {
        const n = readSync(fd, buf, 0, Math.min(CHUNK_SIZE, st.size - pos), pos);
        if (n === 0) break;
        h.update(buf.subarray(0, n));
        pos += n;
      }
      const entry: FileEntry = { id: newId(), size: st.size, sha256: hex(h.digest()), name: truncateBytes(basename(p), MAX_FILE_NAME) };
      const type = Bun.file(p).type.split(";")[0]!;
      if (type && type !== "application/octet-stream") entry.media_type = type;
      out.push({ path: p, entry });
    } finally {
      closeSync(fd);
    }
  }
  return out;
}

export function readFully(fd: number, buf: Uint8Array, position: number) {
  let o = 0;
  while (o < buf.length) {
    const n = readSync(fd, buf, o, buf.length - o, position + o);
    if (n === 0) throw new Error("file shrank while sending");
    o += n;
  }
}

export function writeFully(fd: number, buf: Uint8Array, position: number) {
  let o = 0;
  while (o < buf.length) o += writeSync(fd, buf, o, buf.length - o, position + o);
}

function truncateBytes(s: string, max: number): string {
  let out = "";
  let n = 0;
  for (const ch of s) {
    n += utf8(ch).length;
    if (n > max) break;
    out += ch;
  }
  return out;
}
