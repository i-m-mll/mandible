/** A route's answer computed on a reader: the status and the body, serialized there so the main thread only writes it. */
export interface ReadReply {
  status: number;
  json: string;
}

export function reply(status: number, body: unknown): ReadReply {
  return { status, json: JSON.stringify(body) };
}
