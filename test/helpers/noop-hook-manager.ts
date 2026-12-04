import type { RequestQueueHooks } from "../../src/request-queue.js";

/** A hook manager with no hooks, no runs and no runtime handoff. */
export function createNoopHookManager(): RequestQueueHooks {
  return {
    admittedDrainIdentity: async () => null,
    configuredApprovalHooks: () => [],
    convergence: () => ({ state: "none", hooks: [] }),
    executeHooks: async () => [],
    getRun: () => null,
    grantRetry: () => 0,
    listRequestIdsWithRunnableHooks: () => [],
    listRuns: () => [],
    pendingRuntimeCleanups: async () => [],
    planRuns: () => [],
    prepareRuntimePublication: async () => null,
    publicationBlocker: async () => null,
    reclaimAllInterruptedRuns: () => 0,
    reconcileRuntimeHandoffs: async () => [],
    reconcileRuntimeRetirement: () => {},
    recordFailureAlert: () => null,
    resolveAlert: () => {},
    retireFailedRuntimeHandoff: async () => null,
    runPending: async () => [],
    runtimeDeliveryUnsettled: () => false,
    runtimeHandoffLock: () => null,
    runtimeHandoffOwnsRequest: () => false,
    runtimeReceiptAccepted: async () => false,
    runtimeVerificationStatus: () => null,
    selfUpdatesRuntime: () => false,
    verifyCurrentRuntimeHandoff: async () => { throw new Error("No runtime handoff to verify."); },
  };
}
