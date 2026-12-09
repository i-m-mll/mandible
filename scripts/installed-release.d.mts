export interface InstalledRelease {
  schema: 'mandible-installed-release@1';
  version: string;
  target: string;
  layout: { kind: 'macos-app'; roots: Record<string, string> };
  provenance: { commit: string; source_digest: string; repository?: string; summary: string; date: string; bun_revision: string };
  entrypoints: Record<'daemon' | 'cli' | 'controller' | 'trustSetup' | 'service', string>;
  native: Record<'bun' | 'sqlite' | 'caddy' | 'claude' | 'trustHelper' | 'approvalHelper' | 'serviceHelper' | 'projectFolderHelper', string>;
  serviceExecutables?: Record<'backend' | 'gateway', 'bun' | 'caddy'>;
  serviceControlProtocol?: 2;
  resources?: Record<string, string>;
  signing: Record<string, string>;
  qualification?: { bun_sha256: string; sqlite_sha256: string; caddy_sha256: string };
  files: Record<string, { sha256: string; size: number }>;
}
export const RELEASE_SCHEMA: string;
export interface InstalledApplicationVerification {
  schema: 'mandible-installed-verification@1';
  identity: { dev?: number; ino: number };
  manifestSha256: string;
  packageSha256: string;
}
export function installedFileIdentity(file: string): { sha256: string; size: number };
export function applicationIdentity(app: string): string;
export function applicationRootIdentity(app: string): InstalledApplicationVerification['identity'];
export function installedApplicationVerification(app: string, packageSha256: string, manifestSha256?: string): InstalledApplicationVerification;
export function installationReceipt(verification: unknown): InstalledApplicationVerification | null;
export function installedApplicationVerificationHolds(resources: string, verification: InstalledApplicationVerification): boolean;
export function assertInstalledApplicationVerification(resources: string, verification?: InstalledApplicationVerification): void;
export function installedRelease(): { root: string; release: InstalledRelease } | null;
export function installedResourceRoot(): string | null;
export function installedProgramRoots(root: string, layout: InstalledRelease['layout']): string[];
export function releaseFile(root: string, relative: string, layout?: InstalledRelease['layout']): string;
export function readInstalledRelease(root: string): InstalledRelease;
export function readInstalledReleaseIdentity(root: string): { release: InstalledRelease; sha256: string };
export function verifyInstalledRelease(root: string): InstalledRelease;
export function verifyApplicationRelease(app: string): { release: InstalledRelease; digest: string; verification: InstalledApplicationVerification };
export function installedRuntimeEnvironment(root: string, environment?: NodeJS.ProcessEnv, release?: InstalledRelease): NodeJS.ProcessEnv;
export function leaveInstalledRuntime(environment?: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
