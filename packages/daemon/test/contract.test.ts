// Ties the daemon to the Local API contract, which states the same facts separately.
import { expect, test } from "bun:test";
import { INVITE_EXPIRES_IN, INVITE_USES, MAX_FILES } from "@viska/protocol";
import openapi from "@viska/protocol/local-api.yaml";
import { createHandler, INBOX_LIMIT, SEND_TIMEOUT, STATUS } from "../src/api/routes";
import type { Daemon } from "../src/daemon";
import { INBOX_KINDS } from "../src/log";
import { FAIL_REASONS } from "../src/transfer/incoming";

test("the daemon's error codes are the ones local-api.yaml lists", () => {
  const listed = openapi.components.schemas.Error.properties.error.properties.code.enum as string[];
  expect(Object.keys(STATUS).sort()).toEqual([...listed].sort());
});

test("each error code has the HTTP status local-api.yaml gives it", () => {
  const statusOf: Record<string, Set<number>> = {};
  const resolve = (r: any) => (r.$ref ? openapi.components.responses[r.$ref.split("/").pop()] : r);
  for (const item of Object.values(openapi.paths) as any[])
    for (const op of Object.values(item) as any[])
      for (const [status, r] of Object.entries(op.responses ?? {}) as [string, any][])
        for (const code of resolve(r).description.matchAll(/`([a-z_]+)`/g)) (statusOf[code[1]] ??= new Set()).add(Number(status));
  for (const [code, status] of Object.entries(STATUS)) if (code !== "internal") expect(statusOf[code]).toContain(status);
  // `internal` can come from any request, so the document states it once.
  expect(openapi.info.description).toContain(`${STATUS.internal} with the error \`internal\``);
});

test("the daemon serves each endpoint local-api.yaml lists, and no other", () => {
  const listed: string[] = [];
  for (const [path, item] of Object.entries(openapi.paths) as [string, any][])
    for (const method of Object.keys(item)) if (method !== "parameters") listed.push(`${method.toUpperCase()} ${path}`);
  const { endpoints } = createHandler({} as Daemon);
  expect([...endpoints].sort()).toEqual(listed.sort());
});

test("defaults and limits match local-api.yaml", () => {
  const s = openapi.components.schemas;
  const range = (p: any) => ({ min: p.minimum, max: p.maximum, default: p.default });
  expect(range(s.CreateInvite.properties.uses)).toEqual(INVITE_USES);
  expect(range(s.CreateInvite.properties.expires_in)).toEqual(INVITE_EXPIRES_IN);
  expect(s.SendMessage.properties.timeout.default).toBe(SEND_TIMEOUT);
  expect(s.SendMessage.properties.files.maxItems).toBe(MAX_FILES);
  const limit = openapi.paths["/v1/threads/{thread}/members/{handle}/inbox"].get.parameters.find((p: any) => p.name === "limit");
  expect(range(limit.schema)).toEqual(INBOX_LIMIT);
});

test("transfer failure reasons match local-api.yaml", () => {
  const listed = openapi.components.schemas.TransferFailedItem.properties.reason.enum as string[];
  expect([...FAIL_REASONS].sort() as string[]).toEqual([...listed].sort());
});

test("every operation with a name in its path lists 400 bad_name", () => {
  const resolve = (r: any) => (r?.$ref ? openapi.components.responses[r.$ref.split("/").pop()] : r);
  for (const [path, item] of Object.entries(openapi.paths) as [string, any][]) {
    if (!path.includes("{")) continue;
    for (const [method, op] of Object.entries(item) as [string, any][])
      if (method !== "parameters") expect([method, path, resolve(op.responses["400"])?.description ?? ""]).toEqual([method, path, expect.stringContaining("`bad_name`")]);
  }
});

test("inbox kinds match local-api.yaml", () => {
  const listed = Object.keys(openapi.components.schemas.InboxItem.discriminator.mapping);
  expect([...INBOX_KINDS].sort() as string[]).toEqual(listed.sort());
});
