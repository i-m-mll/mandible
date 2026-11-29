/** The ledger entities a branch's work units belong to, newest first. */
export type BranchLinks = {
  issues: readonly { id: string; title: string; status: string; resolution: string | null }[];
  approvals: readonly { id: string; title: string; status: string }[];
  sessions: readonly { id: string; title: string }[];
};
