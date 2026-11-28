// Builds the plain-text usage guide served at / from the OpenAPI document.
import openapi from "../../../protocol/api/local-api.yaml";

type Obj = Record<string, any>;
export const OPENAPI: Obj = openapi as Obj;

function resolve(node: any): any {
  if (node && typeof node === "object" && typeof node.$ref === "string") {
    const parts = node.$ref.replace(/^#\//, "").split("/");
    let cur: any = OPENAPI;
    for (const p of parts) cur = cur?.[p];
    return resolve(cur);
  }
  return node;
}

function typeOf(schema: any): string {
  const s = resolve(schema);
  if (!s) return "any";
  if (s.const !== undefined) return JSON.stringify(s.const);
  if (s.enum) return s.enum.map((e: unknown) => JSON.stringify(e)).join(" | ");
  if (s.oneOf) return s.oneOf.map(typeOf).join(" | ");
  if (s.type === "array") return `${typeOf(s.items)}[]`;
  return s.type ?? "object";
}

function properties(schema: any, indent: string): string[] {
  const s = resolve(schema);
  if (!s?.properties) return [];
  const req = new Set<string>(s.required ?? []);
  return Object.entries(s.properties as Obj).map(([name, p]) => {
    const r = resolve(p);
    const desc = (p as Obj).description ?? r?.description ?? "";
    const dflt = r?.default !== undefined ? ` Default ${JSON.stringify(r.default)}.` : "";
    return `${indent}${name}${req.has(name) ? "" : "?"}: ${typeOf(p)}${desc || dflt ? `. ${desc}${dflt}`.replace(/\.\./g, ".") : ""}`;
  });
}

const curlBase = "curl -s --unix-socket ~/.viska/viska.sock";

export function buildGuide(): string {
  const out: string[] = [];
  out.push(`${OPENAPI.info.title} ${OPENAPI.info.version}`, "", OPENAPI.info.summary, "", OPENAPI.info.description.trim(), "");
  out.push("Endpoints", "=========", "");
  for (const [path, item] of Object.entries(OPENAPI.paths as Obj)) {
    for (const method of ["get", "post", "delete"]) {
      const op = (item as Obj)[method];
      if (!op) continue;
      out.push(`${method.toUpperCase()} ${path}`, `  ${op.summary}.`);
      if (op.description) for (const l of op.description.trim().split("\n")) out.push(`  ${l}`);
      for (const prm of op.parameters ?? []) {
        const p = resolve(prm);
        out.push(`  Query ${p.name}: ${typeOf(p.schema)}. ${p.description ?? ""}`.trimEnd());
      }
      const body = op.requestBody?.content?.["application/json"];
      if (body) {
        const variants = resolve(body.schema)?.oneOf ?? [body.schema];
        variants.forEach((v: any, i: number) => {
          if (variants.length > 1) out.push(`  Body, form ${i + 1}:`);
          else out.push("  Body:");
          out.push(...properties(v, "    "));
        });
        for (const ex of Object.values((body.examples ?? {}) as Obj)) {
          const url = `http://viska${path.replace("{thread}", "review").replace("{handle}", "saeed")}`;
          out.push(`  Example${ex.summary ? ` (${ex.summary.toLowerCase()})` : ""}:`);
          out.push(`    ${curlBase} -X POST ${url} -d '${JSON.stringify(ex.value)}'`);
        }
      }
      for (const [code, r] of Object.entries(op.responses as Obj)) {
        const res = resolve(r);
        out.push(`  ${code}: ${res.description}`);
      }
      out.push("");
    }
  }
  out.push("Inbox items", "===========", "");
  for (const v of resolve(OPENAPI.components.schemas.InboxItem).oneOf) {
    const s = resolve(v);
    out.push(`kind ${JSON.stringify(s.properties.kind.const)}: ${s.description}`, ...properties(s, "  "), "");
  }
  out.push(
    "Typical session",
    "===============",
    "",
    "  viska start",
    `  ${curlBase} -X POST http://viska/v1/threads -d '{"name":"review","relay":"local","handle":"saeed"}'`,
    `  ${curlBase} -X POST http://viska/v1/threads/review/members/saeed/messages -d '{"text":"hello"}'`,
    `  ${curlBase} 'http://viska/v1/threads/review/members/saeed/inbox?wait=forever'`,
    "",
  );
  return out.join("\n");
}
