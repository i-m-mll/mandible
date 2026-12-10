import type { LedgerReader, LedgerReadKind, LedgerReadParams, LedgerReadResult } from "./ledger-reads/index.js";
import type { ReadReply } from "./ledger-reads/reply.js";
import { sendJson } from "./routes/http.js";
import type { RequestLike, ResponseLike, RouteOptions, RouteRegistrar } from "./server.js";

/** Registry reads that answer a route. */
export type ReplyReadKind = { [K in LedgerReadKind]: LedgerReadResult<K> extends ReadReply ? K : never }[LedgerReadKind];

/** Parameters parsed from the request alone, or the refusal to send instead. */
export type RouteParams<P> = { ok: true; value: P } | { ok: false; status: number; body: unknown };

/**
 * A read route. `params` runs on the main thread from the request alone,
 * without the database; the registry read `read` runs on a reader thread and
 * serializes its reply there. `settled` runs on the main thread after the
 * reply is sent, for an effect that the reply's status decides.
 */
export interface ReadRoute<K extends ReplyReadKind> {
  read: K;
  params(req: RequestLike): RouteParams<LedgerReadParams<K>>;
  settled?(reply: ReadReply, req: RequestLike): void;
}

export interface ReadRouteRegistrar {
  get<K extends ReplyReadKind>(path: string, route: ReadRoute<K>, options: RouteOptions): void;
  post<K extends ReplyReadKind>(path: string, route: ReadRoute<K>, options: RouteOptions): void;
}

export function sendReply(res: ResponseLike, reply: ReadReply): void {
  res.status(reply.status);
  if (res.jsonText) res.jsonText(reply.json);
  else res.json(JSON.parse(reply.json));
}

/** The form of a route whose answer is a ledger read: it registers on `app` and reads on `reader`. */
export function readRoutes(app: Pick<RouteRegistrar, "get" | "post">, reader: LedgerReader): ReadRouteRegistrar {
  const handler = <K extends ReplyReadKind>(route: ReadRoute<K>) => async (req: RequestLike, res: ResponseLike) => {
    const params = route.params(req);
    if (!params.ok) {
      sendJson(res, params.status, params.body);
      return;
    }
    const reply = await reader.run(route.read, params.value, { signal: req.signal }) as ReadReply;
    sendReply(res, reply);
    route.settled?.(reply, req);
  };
  return {
    get: (path, route, options) => app.get(path, handler(route), options),
    post: (path, route, options) => app.post(path, handler(route), options),
  };
}
