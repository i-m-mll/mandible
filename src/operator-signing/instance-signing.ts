import path from "node:path";

import type { Db } from "../db.js";
import { getMandibleConfigPath } from "../platform-paths.js";
import type { InstanceInfo } from "../types.js";
import { OperatorSigningAuthority } from "./authority.js";
import { HelperOperatorSigner, resolveApprovalHelperPath } from "./signer.js";
import { SoftwareOperatorSigner } from "./software-signer.js";

/**
 * The operator signing authority for this instance. A preview, which agents
 * click through, signs with a software key of its own under the preview root
 * and never reaches the approval helper; every other role uses the helper.
 */
export function instanceOperatorSigning(db: Db, instance: Pick<InstanceInfo, "role" | "preview_root">): OperatorSigningAuthority {
  if (instance.role === "preview") {
    if (!instance.preview_root) throw new Error("A preview instance has no preview root.");
    return new OperatorSigningAuthority(db, new SoftwareOperatorSigner(), path.join(instance.preview_root, "approval-keys"));
  }
  return new OperatorSigningAuthority(db, new HelperOperatorSigner(resolveApprovalHelperPath()), getMandibleConfigPath("approval-keys"));
}

/**
 * A preview's ledger is a copy whose approval key lives in the Secure Enclave,
 * so it cannot sign there; enroll the preview's software key once, as a
 * bootstrap recorded in the copy only.
 */
export async function enrollPreviewApprovalKey(signing: OperatorSigningAuthority): Promise<{ ok: true } | { ok: false; detail: string }> {
  const ready = await signing.readyToSign();
  if (ready.ok || ready.error.code === "operator_required") return { ok: true };
  const enrolled = await signing.enroll(undefined, { confirmBootstrap: true });
  return enrolled.ok ? { ok: true } : { ok: false, detail: enrolled.error.detail };
}
