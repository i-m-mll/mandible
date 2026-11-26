import type http from "node:http";

/**
 * Answers `GET /api/projects/<ref>` for a fake daemon, and returns whether it
 * did. An absolute path resolves to the checkout's project `checkoutKey`; any
 * other ref resolves through `keys` (ref -> project key) or is not found.
 */
export function answerProjectRef(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  checkoutKey: string,
  keys: Record<string, string> = {},
): boolean {
  const prefix = "/api/projects/";
  if (req.method !== "GET" || !req.url?.startsWith(prefix)) return false;
  const ref = decodeURIComponent(req.url.slice(prefix.length));
  const key = ref.startsWith("/") ? checkoutKey : keys[ref];
  res.writeHead(key ? 200 : 404, { "Content-Type": "application/json" });
  res.end(JSON.stringify(key
    ? { project: { id: `proj_${key}`, project_key: key }, matched_by: ref.startsWith("/") ? "checkout_root" : "project_key" }
    : { error: `project not found: ${ref}` }));
  return true;
}
