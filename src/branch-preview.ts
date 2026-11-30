import { fileURLToPath } from "node:url";
import * as z from "zod";

import { runSupervisedCommand } from "../scripts/process-group-supervisor.mjs";

const RETENTION_SCRIPT = fileURLToPath(new URL("../scripts/preview-retention.mjs", import.meta.url));
/** A 60 s wait for the gateway lock, and the 120 s a discard may take. */
const DISCARD_LIMIT_MS = 180_000;

const ROW = z.discriminatedUnion("action", [
  z.object({ action: z.literal("absent") }),
  z.object({ action: z.literal("discard") }),
  z.object({ action: z.literal("keep"), reason: z.string() }),
  z.object({ action: z.enum(["busy", "interrupted", "cleanup-pending"]), reason: z.string() }),
]);
export type BranchPreviewOutcome = z.infer<typeof ROW>;

/**
 * Discard the preview of a branch that is being removed from `checkout`, in its
 * own process. With `ledger`, the retention function may keep it instead.
 */
export async function discardBranchPreview(branch: string, checkout: string, ledger: string | null): Promise<BranchPreviewOutcome> {
  const { stdout } = await runSupervisedCommand(process.execPath,
    ["--no-install", RETENTION_SCRIPT, "--branch", branch, "--checkout", checkout, ...(ledger ? ["--db", ledger] : [])],
    { capture: true, timeout: DISCARD_LIMIT_MS, graceMs: 1_000 });
  return ROW.parse(JSON.parse(stdout));
}
