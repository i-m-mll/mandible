import type { Db } from "./db.js";
import type { RequestDependencyProjection, MandibleRequest } from "./types.js";
import { computeRequestOutcome, isRequestDependencyReady } from "./contracts.js";
import { decodeRequestDependencies } from "./request-row.js";
import { resolveIds } from "./entity-refs.js";

const requestReference = (reference: string): string => reference.trim().replace(/^(?:request|auth):/, "");

export function requestDependencies(db: Db, requestedIds: string[]): Map<string, RequestDependencyProjection> {
  const resolutions = resolveIds(db, "request", requestedIds.map(requestReference));
  const ids = [...new Set([...resolutions.values()].flatMap(result => result.ok ? [result.id] : []))];
  type Dependency = Pick<MandibleRequest, "id" | "status" | "exit_code">;
  const rows = ids.length === 0 ? [] : db.prepare(
    `SELECT id, status, exit_code FROM requests WHERE id IN (${ids.map(() => "?").join(", ")})`,
  ).all(...ids) as Dependency[];
  const dependencies = new Map(rows.map(row => [row.id, row]));
  return new Map(requestedIds.map((requestedId): [string, RequestDependencyProjection] => {
    const resolved = resolutions.get(requestReference(requestedId))!;
    const dependency = resolved.ok ? dependencies.get(resolved.id) : undefined;
    if (!dependency) return [requestedId, {
      state: !resolved.ok && resolved.error !== "not_found" ? "ambiguous" : "missing",
      requested_id: requestedId, request_id: null, status: null, outcome: null, exit_code: null,
    }];
    const outcome = computeRequestOutcome(dependency.status);
    return [requestedId, {
      state: outcome === null ? "pending" : dependency.status === "completed" && dependency.exit_code === 0 ? "ready" : "failed",
      requested_id: requestedId, request_id: dependency.id, status: dependency.status, outcome,
      exit_code: dependency.exit_code,
    }];
  }));
}

export function canonicalRequestDependencies(db: Db, references: string[], requestId?: string): string[] {
  if (!Array.isArray(references) || references.some(ref => typeof ref !== "string" || !ref.trim())) {
    throw { status: 400, message: "depends_on_ids must be an array of nonempty request references." };
  }
  const resolutions = resolveIds(db, "request", references.map(requestReference));
  const ids = new Set<string>();
  for (const reference of references) {
    const resolved = resolutions.get(requestReference(reference))!;
    if (!resolved.ok) throw { status: 400, message: `Dependency ${reference} is ${resolved.error === "not_found" ? "missing" : "ambiguous"}.` };
    ids.add(resolved.id);
  }
  const visiting = new Set<string>(requestId ? [requestId] : []);
  const visited = new Set<string>();
  function visit(id: string): void {
    if (visiting.has(id)) throw { status: 400, message: "Request prerequisites must not contain a cycle or self-reference." };
    if (visited.has(id)) return;
    visiting.add(id);
    const row = db.prepare("SELECT depends_on_id, depends_on_ids FROM requests WHERE id = ?").get(id) as Record<string, unknown>;
    for (const dependency of requestDependencies(db, decodeRequestDependencies(row)).values()) {
      if (!dependency.request_id) throw { status: 400, message: `Dependency ${dependency.requested_id} is ${dependency.state}.` };
      visit(dependency.request_id);
    }
    visiting.delete(id);
    visited.add(id);
  }
  for (const id of ids) visit(id);
  return [...ids].sort();
}

export function requestRevalidationOrder(db: Db, pending: MandibleRequest[], completedId: string): MandibleRequest[] {
  const dependencies = requestDependencies(db, [...new Set(pending.flatMap(request => request.depends_on_ids ?? []))]);
  const priority = new Set(pending.filter(request => {
    const direct = (request.depends_on_ids ?? []).map(id => dependencies.get(id)!);
    return direct.some(dependency => dependency.request_id === completedId) && direct.every(isRequestDependencyReady);
  }).map(request => request.id));
  return [...pending.filter(request => priority.has(request.id)), ...pending.filter(request => !priority.has(request.id))];
}
