import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { trustedSshKeygenPath } from "../request-signature-verification.js";
import type { CreateOutcome, KeyStatus, OperatorSigner, SignOutcome, SignRequest } from "./signer.js";

/**
 * A software stand-in for the approval helper, for previews and tests: the key
 * file is an unencrypted OpenSSH ECDSA P-256 private key, and a sign needs no
 * touch. The composition root gives it only to preview instances.
 */
export class SoftwareOperatorSigner implements OperatorSigner {
  async create(key: string): Promise<CreateOutcome> {
    const made = await sshKeygen(["-q", "-t", "ecdsa", "-b", "256", "-N", "", "-C", "", "-f", key]);
    if (!made.ok) return { result: "failed", detail: made.detail };
    const publicKey = readFileSync(`${key}.pub`, "utf8").trim();
    rmSync(`${key}.pub`, { force: true });
    return { result: "created", public_key: publicKey };
  }

  async status(keys: readonly string[]): Promise<KeyStatus[]> {
    return Promise.all(keys.map(async (key): Promise<KeyStatus> => {
      if (!existsSync(key)) return { key, state: "key_missing", public_key: null, detail: null };
      const read = await sshKeygen(["-y", "-f", key]);
      return read.ok
        ? { key, state: "usable", public_key: read.stdout.trim(), detail: null }
        : { key, state: "failed", public_key: null, detail: read.detail };
    }));
  }

  async sign(request: SignRequest, signal?: AbortSignal): Promise<SignOutcome> {
    if (signal?.aborted) return { result: "cancelled" };
    if (!existsSync(request.key)) return { result: "key_missing" };
    const dir = mkdtempSync(path.join(os.tmpdir(), "mandible-soft-sign-"));
    try {
      const message = path.join(dir, "message");
      writeFileSync(message, request.message);
      const signed = await sshKeygen(["-q", "-Y", "sign", "-f", request.key, "-n", request.namespace, message]);
      return signed.ok ? { result: "signed", signature: readFileSync(`${message}.sig`, "utf8") } : { result: "failed", detail: signed.detail };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

/** Spawned like the real helper, so a test can hold the touch at the child boundary. */
function sshKeygen(args: string[]): Promise<{ ok: true; stdout: string } | { ok: false; detail: string }> {
  const program = trustedSshKeygenPath();
  if (!program) return Promise.resolve({ ok: false, detail: "ssh-keygen is not available." });
  return new Promise((resolve) => {
    const child = spawn(program, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    child.on("error", (error) => resolve({ ok: false, detail: error.message }));
    child.on("close", (code) => resolve(code === 0 ? { ok: true, stdout } : { ok: false, detail: `ssh-keygen exited ${code}: ${stderr.trim()}` }));
  });
}
