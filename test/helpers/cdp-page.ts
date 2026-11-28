/**
 * One headless Chromium page driven over the DevTools protocol, for browser scripts that need no Playwright browser
 * download. The browser runs in its own temporary profile and never takes focus.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { spawnChromium } from './chromium.ts';

export type CdpPage = {
  /** Evaluates `expression` in the page, awaiting a returned promise, and returns its JSON value. */
  evaluate<T = unknown>(expression: string, timeoutMs?: number): Promise<T>;
  close(): Promise<void>;
};

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function waitFor<T>(probe: () => Promise<T | null | false | undefined>, description: string, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await probe();
    if (result) return result;
    await wait(50);
  }
  throw new Error(`Timed out waiting for ${description}.`);
}

export async function openCdpPage(url: string, extraArgs: readonly string[] = []): Promise<CdpPage> {
  const profile = await mkdtemp(path.join(os.tmpdir(), 'mandible-cdp-'));
  const browser = spawnChromium([`--user-data-dir=${profile}`, '--remote-debugging-port=0', ...extraArgs, url], { stdio: 'ignore' });
  const close = async () => {
    if (browser.exitCode === null && browser.signalCode === null) {
      browser.kill('SIGKILL');
      await new Promise((resolve) => browser.once('exit', resolve));
    }
    await rm(profile, { recursive: true, force: true });
  };
  try {
    const port = await waitFor(async () => {
      try {
        return Number((await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]) || null;
      } catch {
        return null;
      }
    }, 'Chrome DevTools port');
    const target = await waitFor(async () => {
      try {
        const rows = await (await fetch(`http://127.0.0.1:${port}/json`)).json() as Array<{ type: string; url: string; webSocketDebuggerUrl: string }>;
        return rows.find((row) => row.type === 'page' && row.url.startsWith(url.split('?')[0]!)) ?? null;
      } catch {
        return null;
      }
    }, 'page target');
    const socket = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true });
      socket.addEventListener('error', reject, { once: true });
    });
    let nextId = 1;
    const request = <T>(method: string, params: object, timeoutMs: number) => new Promise<T>((resolve, reject) => {
      const id = nextId++;
      const timeout = setTimeout(() => {
        socket.removeEventListener('message', listener);
        reject(new Error(`CDP ${method} timed out after ${timeoutMs} ms.`));
      }, timeoutMs);
      const listener = (event: MessageEvent) => {
        const message = JSON.parse(String(event.data));
        if (message.id !== id) return;
        clearTimeout(timeout);
        socket.removeEventListener('message', listener);
        if (message.error) reject(new Error(`CDP ${method}: ${message.error.message}`));
        else resolve(message.result as T);
      };
      socket.addEventListener('message', listener);
      socket.send(JSON.stringify({ id, method, params }));
    });
    await request('Runtime.enable', {}, 10_000);
    return {
      async evaluate<T>(expression: string, timeoutMs = 10_000) {
        const result = await request<{ result: { value: T }; exceptionDetails?: { exception?: { description?: string }; text: string } }>(
          'Runtime.evaluate',
          { expression, awaitPromise: true, returnByValue: true },
          timeoutMs,
        );
        if (result.exceptionDetails) {
          throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
        }
        return result.result.value;
      },
      async close() {
        socket.close();
        await close();
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
