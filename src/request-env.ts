/**
 * Expand step of the auth → request rename (issue 4501b79): every environment
 * the daemon hands to a hook or to the merge executor carries each
 * `MANDIBLE_REQUEST_*` variable under its request name as well, so the next
 * release's scripts, run by this daemon during self-update, find the names
 * they read. The rename release reads and exports only the request names and
 * deletes this function.
 */
export function requestEnvName(requestName: string): string {
  const rest = requestName.slice("MANDIBLE_REQUEST_".length);
  return rest.startsWith("REQUEST_") ? `MANDIBLE_${rest}` : `MANDIBLE_REQUEST_${rest}`;
}

export function withRequestEnvNames<T extends Record<string, string | undefined>>(env: T): T {
  for (const [key, value] of Object.entries(env)) {
    if (key.startsWith("MANDIBLE_REQUEST_") && value !== undefined) (env as Record<string, string>)[requestEnvName(key)] = value;
  }
  return env;
}
