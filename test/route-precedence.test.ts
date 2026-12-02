import { describe, expect, it } from "vitest";
import { registeredOperationMetadata } from "./helpers/registered-operation-metadata.js";
import { Router } from "../src/server.js";

describe("route precedence", () => {
  it("serves every registered route at its own path, whatever the registration order", () => {
    const entries = registeredOperationMetadata();
    expect(entries.some(entry => entry.path === "/api/requests/queue")).toBe(true);
    for (const order of [entries, [...entries].reverse()]) {
      const router = new Router();
      let served: string | null = null;
      for (const { method, path } of order) {
        router[method](path, () => {}, {
          operation: { id: `${method}:${path}`, effects: [], requestSchema: null, reportingCategory: null },
          fileRpc: { allowWhen: () => { served = path; return true; } },
        });
      }
      const shadowed = order.flatMap(({ method, path }) => {
        served = null;
        router.resolveFileRpcPolicy(method, path.replace(/:[^/]+/g, "p0").replace(/\*[^/]+$/, "p0/p1"));
        return served === path ? [] : [`${method} ${path} -> ${served}`];
      });
      expect(shadowed).toEqual([]);
    }
  });
});
