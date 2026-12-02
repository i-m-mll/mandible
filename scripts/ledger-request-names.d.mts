export const REQUEST_RENAME_SCHEMA_VERSION: number;
export interface LedgerRequestNames {
  readonly requests: string;
  readonly request_actions: string;
  readonly request_lifecycle_events: string;
  readonly request_hook_executions: string;
  readonly request_candidate_acceptances: string;
  readonly request_go_live_supersessions: string;
  readonly request_id: string;
  readonly withRequestId: string;
}
export function ledgerRequestNames(db: { prepare(sql: string): { get(...params: any[]): unknown } }): LedgerRequestNames;
