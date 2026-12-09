import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import * as z from "zod";
import type { Db } from "../db.js";
import { normalizeRemoteIdentity, resolveProjectForCheckoutReadOnly } from "../ledger/projects.js";
import type { EmbedIdentity } from "./contract.js";

/**
 * Which app a loopback origin serves. The daemon finds the processes listening on
 * the origin's port and keeps the root listeners: a listener descended from another
 * listener holds a socket handed down to it (a dev server's workers, an installed
 * app's backend) and does not vote. The roots must share one working directory,
 * whose checkout resolves to a registered project without registering anything: a
 * registered checkout root, or any checkout (a worktree, a clone) whose origin
 * remote is a registered project's identity. Roots whose directory is outside any
 * checkout are a packaged app's when their executables are inside one `.app`
 * bundle that carries a source declaration (`BUNDLE_SOURCE_DECLARATION`): the
 * bundle's remote names the project and its path the app, as the dev server's
 * directory would.
 */

/** What the resolution reads from the machine; tests substitute it. */
export interface EmbedProcessProbe {
  /** Pids listening on the TCP port, on any address. */
  listeners(port: number): Promise<number[]>;
  cwd(pid: number): Promise<string | null>;
  /** The checkout root containing the directory, or null outside a checkout. */
  checkoutRoot(directory: string): Promise<string | null>;
  originRemote(root: string): Promise<string>;
  /** The path of the process's executable, or null when it cannot be read. */
  executable(pid: number): Promise<string | null>;
  /** Every process's parent pid. */
  parents(): Promise<ReadonlyMap<number, number>>;
}

/** Where a packaged app's bundle declares the checkout it was built from, relative to the `.app` directory. */
export const BUNDLE_SOURCE_DECLARATION = "Contents/Resources/mandible-source.json";

const SourceDeclaration = z.object({
  /** The origin remote of the checkout the bundle was built from. */
  remote: z.string().min(1),
  /** The commit the bundle was built from. */
  commit: z.string().regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/),
  /** The directory, relative to the checkout root, whose app the bundle serves. */
  path: z.string(),
});
export type SourceDeclaration = z.infer<typeof SourceDeclaration>;

const PROBE_TIMEOUT_MS = 3_000;

function run(command: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(command, args, { encoding: "utf8", timeout: PROBE_TIMEOUT_MS }, (error, stdout) => resolve(error ? null : stdout));
  });
}

function lsofField(output: string | null, field: string): string[] {
  return (output ?? "").split("\n").filter((line) => line.startsWith(field)).map((line) => line.slice(1));
}

export const systemEmbedProbe: EmbedProcessProbe = {
  async listeners(port) {
    const output = await run("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fp"]);
    return [...new Set(lsofField(output, "p").map(Number).filter(Number.isInteger))];
  },
  async cwd(pid) {
    return lsofField(await run("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"]), "n")[0] ?? null;
  },
  async checkoutRoot(directory) {
    return (await run("git", ["-C", directory, "rev-parse", "--show-toplevel"]))?.trim() || null;
  },
  async originRemote(root) {
    return (await run("git", ["-C", root, "remote", "get-url", "origin"]))?.trim() ?? "";
  },
  async executable(pid) {
    // The first text file lsof lists for a process is its executable.
    return lsofField(await run("lsof", ["-a", "-p", String(pid), "-d", "txt", "-Fn"]), "n")[0] ?? null;
  },
  async parents() {
    const parents = new Map<number, number>();
    for (const line of (await run("ps", ["-axo", "pid=,ppid="]) ?? "").split("\n")) {
      const [pid, ppid] = line.trim().split(/\s+/).map(Number);
      if (Number.isInteger(pid) && Number.isInteger(ppid)) parents.set(pid!, ppid!);
    }
    return parents;
  },
};

/** The listeners with no other listener among their ancestors. */
export function rootListeners(pids: readonly number[], parents: ReadonlyMap<number, number>): number[] {
  const listening = new Set(pids);
  return pids.filter((pid) => {
    const seen = new Set([pid]);
    for (let ancestor = parents.get(pid); ancestor !== undefined && !seen.has(ancestor); ancestor = parents.get(ancestor)) {
      if (listening.has(ancestor)) return false;
      seen.add(ancestor);
    }
    return true;
  });
}

/** The innermost `.app` bundle containing the file, or null. */
export function enclosingAppBundle(file: string): string | null {
  for (let directory = path.dirname(path.resolve(file)); directory !== path.dirname(directory); directory = path.dirname(directory)) {
    if (directory.endsWith(".app")) return directory;
  }
  return null;
}

/** The bundle's source declaration, or null when it has none or it is malformed. */
export async function readSourceDeclaration(bundle: string): Promise<SourceDeclaration | null> {
  let text: string;
  try {
    text = await fs.readFile(path.join(bundle, BUNDLE_SOURCE_DECLARATION), "utf8");
  } catch {
    return null;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  const parsed = SourceDeclaration.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** The app path a declaration's `path` names, `.` for the checkout root; null for one outside the checkout. */
function declaredAppPath(declared: string): string | null {
  if (path.posix.isAbsolute(declared)) return null;
  const normalized = path.posix.normalize(declared || ".").replace(/\/+$/, "") || ".";
  return normalized === ".." || normalized.startsWith("../") ? null : normalized;
}

const LOOPBACK_HOSTNAME = /^(?:localhost|(?:[a-z0-9-]+\.)+localhost|127(?:\.\d{1,3}){3}|\[::1\])$/i;

/** The port of an http(s) origin on a loopback host, or null for any other value. */
export function loopbackOriginPort(origin: string): number | null {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return null;
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.origin !== origin || !LOOPBACK_HOSTNAME.test(url.hostname)) return null;
  return url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
}

/** A resolved page: its identity and where its listener was found, the directory of a checkout or the packaged app's bundle. */
export type ResolvedEmbedPage = EmbedIdentity & { directory: string };

export type EmbedIdentityFailure = "origin_not_loopback" | "origin_not_registered";
/** A refusal, with why for the daemon's log; the reason is not sent to the page. */
export type EmbedIdentityResult = { ok: true; value: ResolvedEmbedPage } | { ok: false; error: EmbedIdentityFailure; reason: string };

type ProjectRow = { id: string; project_key: string; display_name: string };

const notRegistered = (reason: string): EmbedIdentityResult => ({ ok: false, error: "origin_not_registered", reason });

function projectById(db: Db, id: string | undefined): ProjectRow | undefined {
  return id ? db.prepare("SELECT id, project_key, display_name FROM ledger_projects WHERE id = ?").get(id) as ProjectRow | undefined : undefined;
}

function page(project: ProjectRow, appPath: string, directory: string): EmbedIdentityResult {
  return {
    ok: true,
    value: { app: `${project.project_key}:${appPath}`, project: { id: project.id, key: project.project_key, name: project.display_name }, directory },
  };
}

/**
 * Names the app a loopback origin serves. The name is a label, not authentication:
 * a process chooses its working directory and a bundle its declaration, and this
 * assumes every loopback listener belongs to the owner. Whether a page may use the
 * name is the operator's grant (`EmbedGrants`).
 */
export async function resolveEmbedPage(db: Db, probe: EmbedProcessProbe, origin: string): Promise<EmbedIdentityResult> {
  const port = loopbackOriginPort(origin);
  if (port === null) return { ok: false, error: "origin_not_loopback", reason: "the origin is not on a loopback host" };
  const listeners = await probe.listeners(port);
  if (listeners.length === 0) return notRegistered("no process listens on the port");
  const pids = listeners.length === 1 ? listeners : rootListeners(listeners, await probe.parents());
  const directories = await Promise.all(pids.map((pid) => probe.cwd(pid)));
  // An unreadable directory, or roots in different directories (one on 127.0.0.1, another on ::1), leave the page's server unknown.
  if (directories.includes(null)) return notRegistered("a listener's working directory cannot be read");
  if (new Set(directories).size !== 1) return notRegistered(`its listeners run in different directories: ${[...new Set(directories)].join(", ")}`);
  const directory = directories[0]!;
  const root = await probe.checkoutRoot(directory);
  if (!root) return resolveBundledPage(db, probe, pids, directory);
  const resolved = resolveProjectForCheckoutReadOnly(db, { root, remoteUrl: await probe.originRemote(root) });
  const project = projectById(db, resolved.status === "resolved" ? resolved.project.id : resolved.matchedProjectId);
  if (!project) return notRegistered(`${root} is no registered project's checkout`);
  const within = path.relative(path.resolve(root), path.resolve(directory)).split(path.sep).join("/");
  if (within.startsWith("..")) return notRegistered(`${directory} is outside its checkout ${root}`);
  return page(project, within || ".", directory);
}

/** A packaged app's page: every root listener's executable is inside one bundle, whose declared remote is a registered project's. */
async function resolveBundledPage(db: Db, probe: EmbedProcessProbe, pids: number[], directory: string): Promise<EmbedIdentityResult> {
  const executables = await Promise.all(pids.map((pid) => probe.executable(pid)));
  const bundles = new Set(executables.map((file) => (file ? enclosingAppBundle(file) : null)));
  const [bundle] = bundles;
  if (bundles.size !== 1 || !bundle) return notRegistered(`${directory} is in no checkout, and its listeners are not inside one app bundle`);
  const declaration = await readSourceDeclaration(bundle);
  const appPath = declaration && declaredAppPath(declaration.path);
  const identity = declaration && normalizeRemoteIdentity(declaration.remote);
  if (!appPath || !identity) return notRegistered(`${bundle} has no valid source declaration`);
  const project = db.prepare("SELECT id, project_key, display_name FROM ledger_projects WHERE remote_identity = ?").get(identity) as ProjectRow | undefined;
  return project ? page(project, appPath, bundle) : notRegistered(`${bundle} declares ${declaration.remote}, which is no registered project`);
}
