// Ties the daemon's error codes to the Local API contract, which lists them separately.
import { expect, test } from "bun:test";
import openapi from "@viska/protocol/local-api.yaml";
import { STATUS } from "../src/api/routes";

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
  for (const [code, status] of Object.entries(STATUS)) expect(statusOf[code]).toContain(status);
});
