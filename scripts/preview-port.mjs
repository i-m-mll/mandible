import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export const PREVIEW_PORT_RANGE = Object.freeze({ start: 29421, end: 29499 });

export function previewPorts({ start, end } = PREVIEW_PORT_RANGE) {
  return Array.from({ length: end - start + 1 }, (_, index) => start + index);
}

/**
 * Who serves a run's recorded backend port: `none`, `own` (this run's instance,
 * by its health identity, or with no health answer a listener whose cwd is the
 * run's launch worktree), or `foreign`. Only `own` is a consumer of the run.
 */
export async function classifyPortConsumer(metadata) {
  const port = Number(metadata.port);
  if (!Number.isInteger(port) || port <= 0 || !await isPortOpen(port)) return 'none';
  const health = await readHealth(port);
  if (health) return health.instance?.instance_id === (metadata.instanceEnv?.MANDIBLE_INSTANCE_ID ?? metadata.ownership?.instanceId) ? 'own' : 'foreign';
  const worktree = metadata.ownership?.lifecycle?.launch?.worktree ?? metadata.worktree;
  if (!worktree) return 'foreign';
  return listenerCwds(port).some(cwd => canonical(cwd) === canonical(worktree)) ? 'own' : 'foreign';
}

function listenerCwds(port) {
  const listeners = lsof(['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fp']);
  return listeners.filter(line => line.startsWith('p')).map(line => line.slice(1))
    .flatMap(pid => lsof(['-a', '-p', pid, '-d', 'cwd', '-Fn']).filter(line => line.startsWith('n')).map(line => line.slice(1)));
}

function lsof(args) {
  const result = spawnSync('lsof', args, { encoding: 'utf8', timeout: 5_000 });
  if (result.error) throw result.error;
  if (result.status !== 0 && result.stdout.trim()) throw new Error(`lsof ${args.join(' ')} failed: ${result.stderr.trim()}`);
  return result.stdout.split('\n');
}

function canonical(candidate) {
  try { return fs.realpathSync.native(candidate); } catch { return path.resolve(candidate); }
}

export function readHealth(port) {
  return new Promise((resolve) => {
    const req = http.get({ hostname: "127.0.0.1", port, path: "/api/health", timeout: 1_000 }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        resolve(null);
        return;
      }
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => {
        try { resolve(JSON.parse(body)); } catch { resolve(null); }
      });
    });
    req.on("timeout", () => { req.destroy(); resolve(null); });
    req.on("error", () => resolve(null));
  });
}

export function isPortOpen(port) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: "127.0.0.1", port });
    socket.setTimeout(500);
    socket.on("connect", () => { socket.destroy(); resolve(true); });
    socket.on("timeout", () => { socket.destroy(); resolve(false); });
    socket.on("error", () => resolve(false));
  });
}
