import { copyFileSync, mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ApprovalCaller, RequestQueue } from "../../src/request-queue.js";
import type { Db } from "../../src/db.js";
import { OperatorSigningAuthority } from "../../src/operator-signing/authority.js";
import type { KeyState, KeyStatus, OperatorSigner, SignOutcome, SignRequest } from "../../src/operator-signing/signer.js";
import { SoftwareOperatorSigner as SoftwareKeySigner } from "../../src/operator-signing/software-signer.js";
import { addAttributionEvidence, getOperator } from "../../src/users/store.js";

/**
 * The software signer with a record of every touch: `next` scripts the
 * helper's next sign outcome; `states` overrides status.
 */
export class SoftwareOperatorSigner extends SoftwareKeySigner {
  touches: SignRequest[] = [];
  next: SignOutcome[] = [];
  states = new Map<string, { state: KeyState; detail?: string }>();

  override async status(keys: readonly string[]): Promise<KeyStatus[]> {
    const real = await super.status(keys);
    return real.map((status) => {
      const override = this.states.get(status.key);
      return override ? { key: status.key, state: override.state, public_key: null, detail: override.detail ?? null } : status;
    });
  }

  override async sign(request: SignRequest, signal?: AbortSignal): Promise<SignOutcome> {
    this.touches.push(request);
    return this.next.shift() ?? super.sign(request, signal);
  }
}

/** One key directory per test process; key files are named by fingerprint, so databases never collide. */
export const FIXTURE_APPROVAL_KEY_DIR = mkdtempSync(path.join(os.tmpdir(), "mandible-approval-keys-"));

export function fixtureOperatorSigning(db: Db, signer: OperatorSigner = new SoftwareOperatorSigner()): OperatorSigningAuthority {
  return new OperatorSigningAuthority(db, signer, FIXTURE_APPROVAL_KEY_DIR);
}

/** Place an existing OpenSSH private key where the fixture authority looks for the enrolled key. */
export function installFixtureApprovalKey(db: Db, fingerprint: string, privateKeyPath: string): void {
  copyFileSync(privateKeyPath, fixtureOperatorSigning(db).keyPath(fingerprint));
}

/** A local interface caller, as client auth resolves it for the operator. */
export function operatorCaller(userId: string): ApprovalCaller {
  return { user_id: userId, evidence_method: "local_default", identity_method: "local_default", source: "local", credential_id: null };
}

/** Approve as the operator, giving a queue built without a signer the fixture's software signer with an enrolled key. */
export async function approveAsFixtureOperator(queue: RequestQueue, id: string, userId?: string): ReturnType<RequestQueue["approveAsOperator"]> {
  const internals = queue as unknown as { db: Db; operatorSigning: OperatorSigningAuthority | null };
  internals.operatorSigning ??= await enrolledFixtureSigning(internals.db);
  return queue.approveAsOperator(id, operatorCaller(userId ?? getOperator(internals.db)!.id), queue.lifecycleRevision(id)!);
}

/**
 * Evidence for a fixture submission row that no test verifies: it satisfies
 * the schema's attestation trigger and carries no signature.
 */
export function unsignedStatementEvidence(db: Db): string {
  return addAttributionEvidence(db, { evidence_method: "credential_signature", credential_id: null, details: {} }).id;
}

/** The operator's signing authority with an approval key enrolled through the software signer. */
export async function enrolledFixtureSigning(db: Db, signer: OperatorSigner = new SoftwareOperatorSigner()): Promise<OperatorSigningAuthority> {
  const signing = fixtureOperatorSigning(db, signer);
  if (!(await signing.readyToSign()).ok) {
    const enrolled = await signing.enroll(undefined, { confirmBootstrap: true });
    if (!enrolled.ok) throw new Error(`Fixture enrollment failed: ${enrolled.error.detail}`);
  }
  return signing;
}
