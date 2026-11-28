// Request checks of the Local API: unknown, missing or mistyped fields are errors that name the field.
import { isName } from "@viska/protocol";
import { DaemonError } from "../errors";

type Field = "string" | "integer" | "string[]";

export interface FieldSpec {
  type: Field;
  required?: boolean;
  /** A handle or thread name. */
  name?: boolean;
  min?: number;
  max?: number;
}

export type BodySpec = Record<string, FieldSpec>;

/** Parses a JSON object body, whatever its Content-Type. */
export function parseObject(raw: string): Record<string, unknown> {
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    throw new DaemonError("bad_request", "body: not valid JSON");
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new DaemonError("bad_request", "body: not a JSON object");
  return v as Record<string, unknown>;
}

export function checkBody(b: Record<string, unknown>, spec: BodySpec): Record<string, any> {
  for (const k of Object.keys(b)) if (!(k in spec)) throw new DaemonError("bad_request", `${k}: unknown field`);
  for (const [k, s] of Object.entries(spec)) {
    const v = b[k];
    if (v === undefined) {
      if (s.required) throw new DaemonError("bad_request", `${k}: missing`);
      continue;
    }
    if (s.type === "string" && typeof v !== "string") throw new DaemonError("bad_request", `${k}: not a string`);
    if (s.type === "integer") {
      if (typeof v !== "number" || !Number.isSafeInteger(v)) throw new DaemonError("bad_request", `${k}: not an integer`);
      if ((s.min !== undefined && v < s.min) || (s.max !== undefined && v > s.max))
        throw new DaemonError("bad_request", `${k}: out of range ${s.min ?? ""}..${s.max ?? ""}`);
    }
    if (s.type === "string[]" && (!Array.isArray(v) || v.some((x) => typeof x !== "string")))
      throw new DaemonError("bad_request", `${k}: not an array of strings`);
    if (s.name) checkName(k, v);
  }
  return b;
}

export function checkName(label: string, v: unknown): asserts v is string {
  if (!isName(v)) throw new DaemonError("bad_name", `${label}: use 1 to 32 characters from a-z, 0-9 and -`);
}

export function queryInt(url: URL, name: string, min: number, max: number): number | undefined {
  const v = url.searchParams.get(name);
  if (v === null) return undefined;
  if (!/^\d+$/.test(v)) throw new DaemonError("bad_request", `${name}: not an integer`);
  const n = Number(v);
  if (n < min || n > max) throw new DaemonError("bad_request", `${name}: out of range ${min}..${max}`);
  return n;
}

export function onlyQuery(url: URL, allowed: string[]) {
  for (const k of url.searchParams.keys()) if (!allowed.includes(k)) throw new DaemonError("bad_request", `${k}: unknown query parameter`);
}
