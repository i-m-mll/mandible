import type { Db } from '../src/db.js';
import type { AcceptedReleaseReceipt } from './accepted-release.mjs';
export type PendingEviction = { evictPending?: boolean };
export function acceptedReleaseDatabaseReferences(db: Db, reference: string, receipt: AcceptedReleaseReceipt, options?: PendingEviction): string[];
export function acceptedReleaseProducerReferencesAsync(metadata: unknown): Promise<string[]>;
export function claimAcceptedReleaseDisposal(db: Db, reference: string, receipt: AcceptedReleaseReceipt, mark: () => void, options?: PendingEviction): void;
export const PENDING_PACKAGE_CACHE_BYTES: number;
export function markAcceptedReleaseNeeded(reference: string, at?: number): void;
export function reconcileAcceptedReleases(db: Db, home: string, options?: { apply?: boolean; until?: number; acceptanceCache?: string; evictPending?: 'cap' | 'all' }): Promise<Array<{ action: string; reason?: string; reasons?: string[] }>>;
