import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

import { getMandibleHomePath } from "./platform-paths.js";
import {
  SIDEBAR_PIN_VIEWS,
  type SidebarCategory,
  type SidebarOrderPreference,
  type SidebarOrderPreferenceValue,
  type SidebarPinView,
  type SidebarSectionSort,
} from "./contracts.js";

export type HostAppTheme = "system" | "light" | "dark";

export type AppThemePreference = {
  version: 1;
  key: "app_theme";
  value: HostAppTheme | null;
  revision: number;
};

type HostUserPreferencesFile = {
  version: 1;
  userId: string;
  revision: number;
  settings: {
    appTheme: HostAppTheme | null;
  };
};

export class HostUserPreferencesError extends Error {
  constructor(
    public readonly code: "invalid_user_id" | "invalid_file" | "lock_timeout",
    message: string,
  ) {
    super(message);
    this.name = "HostUserPreferencesError";
  }
}

export class HostUserPreferencesRevisionConflict extends Error {
  constructor(
    public readonly expectedRevision: number,
    public readonly current: AppThemePreference | SidebarOrderPreference,
  ) {
    super(`Host preference revision conflict: expected ${expectedRevision}, found ${current.revision}`);
    this.name = "HostUserPreferencesRevisionConflict";
  }
}

export const MAX_ORDERED_SIDEBAR_IDS = 1000;
const LOCK_WAIT_MS = 2_000;
const LOCK_STALE_MS = 30_000;
const LOCK_RETRY_MS = 10;

function preferencesRoot(): string {
  // Production keeps durable user intent under MANDIBLE_HOME. A registered
  // preview supplies its separately validated instance-owned directory.
  return process.env.MANDIBLE_USER_PREFERENCES_DIR?.trim()
    ? path.resolve(process.env.MANDIBLE_USER_PREFERENCES_DIR)
    : getMandibleHomePath("settings", "users");
}

function safeUserId(userId: string): string {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(userId)) {
    throw new HostUserPreferencesError("invalid_user_id", "Authenticated user id cannot name a preference file.");
  }
  return userId;
}

function normalizeOrderedSidebarIds(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > MAX_ORDERED_SIDEBAR_IDS) return null;
  const result: string[] = [];
  const seen = new Set<string>();
  for (const candidate of value) {
    if (typeof candidate !== "string") return null;
    const id = candidate.trim();
    if (!id || seen.has(id)) return null;
    seen.add(id);
    result.push(id);
  }
  return result;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export const MAX_SIDEBAR_CATEGORIES = 100;
const MAX_SIDEBAR_CATEGORY_LABEL = 200;

/** A view's categories, or null when malformed: ids are unique, labels non-empty, and an item is in at most one. */
function normalizeSidebarCategories(value: unknown): SidebarCategory[] | null {
  if (!Array.isArray(value) || value.length > MAX_SIDEBAR_CATEGORIES) return null;
  const ids = new Set<string>();
  const placed = new Set<string>();
  const result: SidebarCategory[] = [];
  for (const candidate of value) {
    if (!isRecord(candidate) || typeof candidate.id !== "string" || typeof candidate.label !== "string") return null;
    const id = candidate.id.trim();
    const label = candidate.label.trim();
    const itemIds = normalizeOrderedSidebarIds(candidate.itemIds);
    if (!id || ids.has(id) || !label || label.length > MAX_SIDEBAR_CATEGORY_LABEL || itemIds === null) return null;
    if (itemIds.some((itemId) => placed.has(itemId))) return null;
    ids.add(id);
    itemIds.forEach((itemId) => placed.add(itemId));
    result.push({ id, label, itemIds });
  }
  return result;
}

const MAX_SIDEBAR_SECTION_KEY = 512;
const SIDEBAR_SECTION_SORT = /^(?:manual|natural|.+:(?:asc|desc))$/;

/** A view's section order choices, or null when malformed: bounded keys, each naming a sort or `manual`. */
function normalizeSidebarSectionSorts(value: unknown): Record<string, SidebarSectionSort> | null {
  if (!isRecord(value)) return null;
  const entries = Object.entries(value);
  if (entries.length > MAX_ORDERED_SIDEBAR_IDS) return null;
  for (const [key, sort] of entries) {
    if (!key.trim() || key.length > MAX_SIDEBAR_SECTION_KEY) return null;
    if (typeof sort !== "string" || sort.length > MAX_SIDEBAR_SECTION_KEY || !SIDEBAR_SECTION_SORT.test(sort)) return null;
  }
  return Object.fromEntries(entries) as Record<string, SidebarSectionSort>;
}

/** Views whose pins referred to rows that no longer exist; their saved pins are dropped. */
const RETIRED_SIDEBAR_PIN_VIEWS: ReadonlySet<string> = new Set(["work"]);

export function normalizeSidebarOrderPreferenceValue(value: unknown): SidebarOrderPreferenceValue | null {
  if (!isRecord(value) || !isRecord(value.pins)) return null;
  const pins: Partial<Record<SidebarPinView, string[]>> = {};
  for (const [view, ids] of Object.entries(value.pins)) {
    if (RETIRED_SIDEBAR_PIN_VIEWS.has(view)) continue;
    if (!(SIDEBAR_PIN_VIEWS as readonly string[]).includes(view)) return null;
    const normalized = normalizeOrderedSidebarIds(ids);
    if (normalized === null) return null;
    pins[view as SidebarPinView] = normalized;
  }
  const briefingTopLevelIds = value.briefingTopLevelIds === null
    ? null
    : normalizeOrderedSidebarIds(value.briefingTopLevelIds);
  const projectOrder = normalizeOrderedSidebarIds(value.projectOrder);
  if (briefingTopLevelIds === null && value.briefingTopLevelIds !== null) return null;
  if (projectOrder === null) return null;
  // Categories arrived within version 2; a file written before them has none.
  const categories: Partial<Record<SidebarPinView, SidebarCategory[]>> = {};
  if (value.categories !== undefined) {
    if (!isRecord(value.categories)) return null;
    for (const [view, list] of Object.entries(value.categories)) {
      if (RETIRED_SIDEBAR_PIN_VIEWS.has(view)) continue;
      if (!(SIDEBAR_PIN_VIEWS as readonly string[]).includes(view)) return null;
      const normalized = normalizeSidebarCategories(list);
      if (normalized === null) return null;
      categories[view as SidebarPinView] = normalized;
    }
  }
  // Section sorts arrived within version 2; a file written before them has none.
  const sorts: Partial<Record<SidebarPinView, Record<string, SidebarSectionSort>>> = {};
  if (value.sorts !== undefined) {
    if (!isRecord(value.sorts)) return null;
    for (const [view, choices] of Object.entries(value.sorts)) {
      if (RETIRED_SIDEBAR_PIN_VIEWS.has(view)) continue;
      if (!(SIDEBAR_PIN_VIEWS as readonly string[]).includes(view)) return null;
      const normalized = normalizeSidebarSectionSorts(choices);
      if (normalized === null) return null;
      sorts[view as SidebarPinView] = normalized;
    }
  }
  return { pins, briefingTopLevelIds, projectOrder, categories, sorts };
}

type SidebarOrderFile = {
  version: 3;
  userId: string;
  revision: number;
  value: SidebarOrderPreferenceValue;
};

function emptySidebarOrderFile(userId: string): SidebarOrderFile {
  return {
    version: 3,
    userId,
    revision: 0,
    value: { pins: {}, briefingTopLevelIds: null, projectOrder: [], categories: {}, sorts: {} },
  };
}

function parseJson(raw: string, what: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    throw new HostUserPreferencesError("invalid_file", `${what} contains invalid JSON.`);
  }
}

/** Values an older sidebar order file did not hold, read once when it is carried forward. */
type SidebarOrderLegacy = {
  /** Chat's shown projects, which become the shared project order. */
  projectIds(): string[];
  /** The chats the original Console pinned by their star, which a file that never pinned in Chat takes as its pins. */
  chatPins(): readonly string[];
};

function withChatPins(value: SidebarOrderPreferenceValue, legacy: SidebarOrderLegacy): SidebarOrderPreferenceValue {
  if (value.pins.chat) return value;
  const chat = legacy.chatPins().slice(0, MAX_ORDERED_SIDEBAR_IDS);
  return chat.length === 0 ? value : { ...value, pins: { ...value.pins, chat } };
}

/**
 * A sidebar order file, carried forward to version 3 when needed. Version 1 kept Chat's pins on their own and had no
 * project order. Before version 3, a file without Chat pins left Chat to read its stars as pins; carrying it forward
 * makes those its pins, after which a star is only metadata.
 */
function parseSidebarOrderFile(
  raw: string,
  userId: string,
  legacy: SidebarOrderLegacy,
): { file: SidebarOrderFile; migrated: boolean } {
  const record = parseJson(raw, "Sidebar order file");
  if (!isRecord(record) || record.userId !== userId
      || !Number.isSafeInteger(record.revision) || (record.revision as number) < 0) {
    throw new HostUserPreferencesError("invalid_file", "Sidebar order file does not match its schema.");
  }
  const revision = record.revision as number;
  if (record.version === 1 && isRecord(record.value)) {
    const pinned = record.value.pinnedConversationIds;
    const value = normalizeSidebarOrderPreferenceValue({
      pins: pinned === null || pinned === undefined ? {} : { chat: pinned },
      briefingTopLevelIds: record.value.briefingTopLevelIds ?? null,
      projectOrder: legacy.projectIds(),
    });
    if (value) return { file: { version: 3, userId, revision, value: withChatPins(value, legacy) }, migrated: true };
  }
  const value = record.version === 2 || record.version === 3 ? normalizeSidebarOrderPreferenceValue(record.value) : null;
  if (value === null) {
    throw new HostUserPreferencesError("invalid_file", "Sidebar order file does not match schema version 3.");
  }
  if (record.version === 2) return { file: { version: 3, userId, revision, value: withChatPins(value, legacy) }, migrated: true };
  return { file: { version: 3, userId, revision, value }, migrated: false };
}

function sidebarOrderSnapshot(file: SidebarOrderFile): SidebarOrderPreference {
  return { version: 1, key: "sidebar_order", value: file.value, revision: file.revision };
}

function emptyFile(userId: string): HostUserPreferencesFile {
  return {
    version: 1,
    userId,
    revision: 0,
    settings: { appTheme: null },
  };
}

function parseFile(raw: string, userId: string): HostUserPreferencesFile {
  const record = parseJson(raw, "Host preference file");
  const settings = isRecord(record) && isRecord(record.settings) ? record.settings : null;
  const appTheme = settings?.appTheme === undefined || settings.appTheme === null
    ? null
    : normalizeAppTheme(settings.appTheme);
  if (
    !isRecord(record)
    || record.version !== 1
    || record.userId !== userId
    || !Number.isSafeInteger(record.revision)
    || (record.revision as number) < 0
    || settings === null
    || (settings.appTheme !== undefined && settings.appTheme !== null && appTheme === null)
  ) {
    throw new HostUserPreferencesError("invalid_file", "Host preference file does not match schema version 1.");
  }
  return {
    version: 1,
    userId,
    revision: record.revision as number,
    settings: { appTheme },
  };
}

/** The project ids of Chat's retired shown-projects list, which the host preference file kept before the shared project order. */
function legacyChatProjectIds(raw: string | null): string[] {
  if (raw === null) return [];
  const record = parseJson(raw, "Host preference file");
  const shown = isRecord(record) && isRecord(record.settings) ? record.settings.chatShownProjects : undefined;
  if (!Array.isArray(shown)) return [];
  return [...new Set(shown.flatMap((entry) => (
    isRecord(entry) && typeof entry.projectId === "string" && entry.projectId.trim() ? [entry.projectId.trim()] : []
  )))].slice(0, MAX_ORDERED_SIDEBAR_IDS);
}

export function normalizeAppTheme(value: unknown): HostAppTheme | null {
  return value === "system" || value === "light" || value === "dark" ? value : null;
}

function appThemeSnapshot(file: HostUserPreferencesFile): AppThemePreference {
  return { version: 1, key: "app_theme", value: file.settings.appTheme, revision: file.revision };
}

async function pause(ms: number): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, ms));
}

async function acquireLock(lockPath: string): Promise<() => Promise<void>> {
  const started = Date.now();
  const token = randomUUID();
  while (true) {
    try {
      await fs.promises.mkdir(lockPath, { mode: 0o700 });
      try {
        await fs.promises.writeFile(path.join(lockPath, "owner"), token, { encoding: "utf8", mode: 0o600 });
      } catch (error) {
        await fs.promises.rm(lockPath, { recursive: true, force: true });
        throw error;
      }
      return async () => {
        try {
          if (await fs.promises.readFile(path.join(lockPath, "owner"), "utf8") === token) {
            await fs.promises.rm(lockPath, { recursive: true, force: true });
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      try {
        const stat = await fs.promises.stat(lockPath);
        if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
          const reaperPath = `${lockPath}.reap`;
          try {
            // Serialize stale-lock cleanup so two daemon processes cannot each
            // remove a lock the other one just acquired.
            await fs.promises.mkdir(reaperPath, { mode: 0o700 });
            try {
              const current = await fs.promises.stat(lockPath);
              if (Date.now() - current.mtimeMs > LOCK_STALE_MS) {
                await fs.promises.rm(lockPath, { recursive: true, force: true });
              }
            } finally {
              await fs.promises.rm(reaperPath, { recursive: true, force: true });
            }
          } catch (reaperError) {
            if ((reaperError as NodeJS.ErrnoException).code !== "EEXIST") throw reaperError;
          }
          if (Date.now() - started >= LOCK_WAIT_MS) {
            throw new HostUserPreferencesError("lock_timeout", "Timed out waiting for the host preference writer.");
          }
          await pause(LOCK_RETRY_MS);
          continue;
        }
      } catch (statError) {
        if ((statError as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw statError;
      }
      if (Date.now() - started >= LOCK_WAIT_MS) {
        throw new HostUserPreferencesError("lock_timeout", "Timed out waiting for the host preference writer.");
      }
      await pause(LOCK_RETRY_MS);
    }
  }
}

async function readFileOrDefault(filePath: string, userId: string): Promise<HostUserPreferencesFile> {
  try {
    return parseFile(await fs.promises.readFile(filePath, "utf8"), userId);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyFile(userId);
    throw error;
  }
}

async function readOptional(filePath: string): Promise<string | null> {
  try {
    return await fs.promises.readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function writeFileAtomically(filePath: string, value: HostUserPreferencesFile | SidebarOrderFile): Promise<void> {
  const directory = path.dirname(filePath);
  await fs.promises.mkdir(directory, { recursive: true, mode: 0o700 });
  await fs.promises.chmod(directory, 0o700);
  const temporary = path.join(directory, `.${path.basename(filePath)}.${process.pid}.${randomUUID()}.tmp`);
  let handle: fs.promises.FileHandle | null = null;
  try {
    handle = await fs.promises.open(temporary, "wx", 0o600);
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, "utf8");
    await handle.sync();
    await handle.close();
    handle = null;
    await fs.promises.rename(temporary, filePath);
  } finally {
    if (handle) await handle.close().catch(() => undefined);
    await fs.promises.rm(temporary, { force: true }).catch(() => undefined);
  }
}

export class HostUserPreferencesStore {
  /** `legacyChatPins` reads the chats the original Console pinned by their star, for a file carried forward. */
  constructor(
    private readonly root = preferencesRoot(),
    private readonly legacyChatPins: () => readonly string[] = () => [],
  ) {}

  private filePath(userId: string): string {
    return path.join(this.root, `${safeUserId(userId)}.json`);
  }

  private sidebarOrderFilePath(userId: string): string {
    return path.join(this.root, `${safeUserId(userId)}.sidebar-order.json`);
  }

  async readAppTheme(userId: string): Promise<AppThemePreference> {
    const safeId = safeUserId(userId);
    return appThemeSnapshot(await readFileOrDefault(this.filePath(safeId), safeId));
  }

  /**
   * The sidebar order file, created or carried forward to version 3 under its lock on first read so the values it
   * migrates are written once.
   */
  private async currentSidebarOrder(safeId: string, filePath: string): Promise<SidebarOrderFile> {
    const raw = await readOptional(filePath);
    const record = raw === null ? null : parseJson(raw, "Sidebar order file");
    const legacyRaw = raw === null || (isRecord(record) && record.version === 1)
      ? await readOptional(this.filePath(safeId))
      : null;
    const legacy: SidebarOrderLegacy = { projectIds: () => legacyChatProjectIds(legacyRaw), chatPins: this.legacyChatPins };
    if (raw === null) {
      const empty = emptySidebarOrderFile(safeId);
      const file = { ...empty, value: withChatPins({ ...empty.value, projectOrder: legacy.projectIds() }, legacy) };
      await writeFileAtomically(filePath, file);
      return file;
    }
    const { file, migrated } = parseSidebarOrderFile(raw, safeId, legacy);
    if (migrated) await writeFileAtomically(filePath, file);
    return file;
  }

  async readSidebarOrder(userId: string): Promise<SidebarOrderPreference> {
    const safeId = safeUserId(userId);
    const filePath = this.sidebarOrderFilePath(safeId);
    await fs.promises.mkdir(this.root, { recursive: true, mode: 0o700 });
    const release = await acquireLock(`${filePath}.lock`);
    try {
      return sidebarOrderSnapshot(await this.currentSidebarOrder(safeId, filePath));
    } finally {
      await release();
    }
  }

  async writeSidebarOrder(
    userId: string,
    expectedRevision: number,
    value: SidebarOrderPreferenceValue,
  ): Promise<SidebarOrderPreference> {
    const safeId = safeUserId(userId);
    const filePath = this.sidebarOrderFilePath(safeId);
    await fs.promises.mkdir(this.root, { recursive: true, mode: 0o700 });
    const release = await acquireLock(`${filePath}.lock`);
    try {
      const current = await this.currentSidebarOrder(safeId, filePath);
      if (current.revision !== expectedRevision) {
        throw new HostUserPreferencesRevisionConflict(expectedRevision, sidebarOrderSnapshot(current));
      }
      const next: SidebarOrderFile = {
        version: 3,
        userId: safeId,
        revision: current.revision + 1,
        value,
      };
      await writeFileAtomically(filePath, next);
      return sidebarOrderSnapshot(next);
    } finally {
      await release();
    }
  }

  async writeAppTheme(
    userId: string,
    expectedRevision: number,
    value: HostAppTheme,
  ): Promise<AppThemePreference> {
    const safeId = safeUserId(userId);
    const filePath = this.filePath(safeId);
    // Writing this file drops Chat's retired shown projects, so carry them into the sidebar order first.
    await this.readSidebarOrder(safeId);
    const release = await acquireLock(`${filePath}.lock`);
    try {
      const current = await readFileOrDefault(filePath, safeId);
      if (current.revision !== expectedRevision) {
        throw new HostUserPreferencesRevisionConflict(expectedRevision, appThemeSnapshot(current));
      }
      const next: HostUserPreferencesFile = {
        version: 1,
        userId: safeId,
        revision: current.revision + 1,
        settings: { ...current.settings, appTheme: value },
      };
      await writeFileAtomically(filePath, next);
      return appThemeSnapshot(next);
    } finally {
      await release();
    }
  }
}
