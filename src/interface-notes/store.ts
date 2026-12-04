import type { Db } from "../db.js";
import { AttachmentValidationError, validatedAnnotationTarget, validatedAnnotationText } from "../conversation-control/attachment-store.js";
import type { AnnotationTarget } from "../conversation-control/attachments.js";
import { commentCarriesInterfaceNotes, NOTE_COLUMNS, NOTE_FROM, noteFromRow, type NoteRow } from "./read.js";
import { loopbackOriginPort } from "./embed-identity.js";
import type { ReceivingProject } from "./receiving-project.js";
import { resolveOperationalIssueRef } from "../ledger/operational-links.js";
import { LedgerStore } from "../ledger/store.js";
import { setTags } from "../tags/store.js";
import type { LedgerActorInput } from "../ledger/types.js";
import {
  INTERFACE_NOTES_APP_PATTERN,
  INTERFACE_NOTES_ISSUE_TAG,
  MAX_INTERFACE_NOTES_APP,
  MANDIBLE_INTERFACE_NOTES_APP,
  renderInterfaceNotesBody,
  type FileInterfaceNotesResult,
  type InterfaceNote,
  type InterfaceNoteChangedPayload,
  type InterfaceNoteErrorCode,
  type InterfaceNotePin,
} from "./contract.js";

export type InterfaceNoteFailure = { code: InterfaceNoteErrorCode; message?: string };
export type InterfaceNoteResult<T> = { ok: true; value: T } | { ok: false; error: InterfaceNoteFailure };
export type InterfaceNoteWriteActor = LedgerActorInput;
/**
 * A write made through the embed bridge: the embedding page's origin, and whether an app
 * is granted when the write arrives. Such a write may touch only notes of granted apps,
 * and a note it creates must record that origin. Mandible's own interface writes with
 * no scope.
 */
export type EmbedWriteScope = { origin: string; granted(app: string): boolean };

function outOfScope(scope: EmbedWriteScope | null, app: string): boolean {
  return scope !== null && !scope.granted(app);
}

export type InterfaceNoteChangeListener = (payload: InterfaceNoteChangedPayload) => void;

const MAX_NOTE_ID = 128;
const MAX_PIN_JSON = 100_000;
const ok = <T>(value: T): InterfaceNoteResult<T> => ({ ok: true, value });
const fail = <T>(code: InterfaceNoteErrorCode, message?: string): InterfaceNoteResult<T> =>
  ({ ok: false, error: message === undefined ? { code } : { code, message } });

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function validated<T>(read: () => T): InterfaceNoteResult<T> {
  try {
    return ok(read());
  } catch (error) {
    if (error instanceof AttachmentValidationError) return fail("invalid_note", error.message);
    throw error;
  }
}

/** An app key, or null when the value is not one. An absent value is Mandible's own interface. */
export function interfaceNotesApp(value: unknown): string | null {
  if (value === undefined) return MANDIBLE_INTERFACE_NOTES_APP;
  return typeof value === "string" && value.length <= MAX_INTERFACE_NOTES_APP && INTERFACE_NOTES_APP_PATTERN.test(value) ? value : null;
}

function validatedInput(input: unknown): InterfaceNoteResult<{ id: string; app: string; origin: string | null; text: string; target: AnnotationTarget; pin: InterfaceNotePin }> {
  if (!isRecord(input)) return fail("invalid_note", "A note must be an object");
  const { id, pin } = input;
  if (typeof id !== "string" || !id || id.length > MAX_NOTE_ID) return fail("invalid_note", "A note id is 1 to 128 characters");
  const app = interfaceNotesApp(input.app);
  if (app === null) return fail("invalid_note", "A note's app is mandible, or a project key followed by : and a path");
  const origin = input.origin === undefined ? null : input.origin;
  if ((origin === null) !== (app === MANDIBLE_INTERFACE_NOTES_APP)) {
    return fail("invalid_note", "A note names an origin exactly when it was made on another app's page");
  }
  if (origin !== null && (typeof origin !== "string" || loopbackOriginPort(origin) === null)) {
    return fail("invalid_note", "A note's origin is the loopback origin of the page it was made on");
  }
  const fields = validated(() => ({ text: validatedAnnotationText(input.text), target: validatedAnnotationTarget(input.target) }));
  if (!fields.ok) return fields;
  if (!URL.canParse(fields.value.target.url)) return fail("invalid_note", "A note's page URL must be absolute");
  if (origin !== null && new URL(fields.value.target.url).origin !== origin) return fail("invalid_note", "A note's page URL is on its origin");
  if (!isRecord(pin) || pin.id !== id) return fail("invalid_note", "A note's pin must be an object whose id is the note id");
  const stored = { ...pin, id, comment: fields.value.text } as InterfaceNotePin;
  if (JSON.stringify(stored).length > MAX_PIN_JSON) return fail("invalid_note", "A note's pin is too large");
  return ok({ id, app, origin, text: fields.value.text, target: fields.value.target, pin: stored });
}

/**
 * The daemon's record of interface notes. A filed note's comment body is the
 * text form of the comment's notes, regenerated in the same transaction as
 * every change to them.
 */
export class InterfaceNoteStore {
  private readonly ledger: LedgerStore;

  constructor(
    private readonly db: Db,
    private readonly onChange: InterfaceNoteChangeListener,
    /** The project receiving an app's notes (`receiving-project.ts`). */
    private readonly receiving: (app: string) => ReceivingProject | null,
  ) {
    this.ledger = new LedgerStore(db);
  }

  listUnfiled(app: string): InterfaceNote[] {
    return (this.db.prepare(`SELECT ${NOTE_COLUMNS} FROM ${NOTE_FROM} WHERE n.comment_id IS NULL AND n.app = ? ORDER BY n.created_at, n.id`)
      .all(app) as NoteRow[]).map(noteFromRow);
  }

  get(id: string): InterfaceNote | null {
    const row = this.db.prepare(`SELECT ${NOTE_COLUMNS} FROM ${NOTE_FROM} WHERE n.id = ?`).get(id) as NoteRow | undefined;
    return row ? noteFromRow(row) : null;
  }

  create(input: unknown, scope: EmbedWriteScope | null, now: number = Date.now()): InterfaceNoteResult<InterfaceNote> {
    const parsed = validatedInput(input);
    if (!parsed.ok) return parsed;
    const note = parsed.value;
    if (outOfScope(scope, note.app) || (scope !== null && note.origin !== scope.origin)) return fail("origin_not_granted");
    return this.db.transaction(() => {
      if (this.get(note.id)) return fail<InterfaceNote>("note_exists");
      this.db.prepare(
        `INSERT INTO interface_notes (id, app, origin, comment_id, text, target_json, pin_json, created_at, updated_at)
         VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?)`,
      ).run(note.id, note.app, note.origin, note.text, JSON.stringify(note.target), JSON.stringify(note.pin), now, now);
      this.changed([note.id], note.app, null);
      return ok(this.get(note.id)!);
    })();
  }

  updateText(id: string, text: unknown, actor: InterfaceNoteWriteActor, scope: EmbedWriteScope | null): InterfaceNoteResult<InterfaceNote> {
    const parsed = validated(() => validatedAnnotationText(text));
    if (!parsed.ok) return parsed;
    return this.db.transaction(() => {
      const note = this.get(id);
      if (!note) return fail<InterfaceNote>("note_not_found");
      if (outOfScope(scope, note.app)) return fail<InterfaceNote>("origin_not_granted");
      if (note.text === parsed.value) return ok(note);
      this.db.prepare("UPDATE interface_notes SET text = ?, pin_json = ?, updated_at = ? WHERE id = ?")
        .run(parsed.value, JSON.stringify({ ...note.pin, comment: parsed.value }), Date.now(), id);
      if (note.owner.kind === "comment") this.regenerate(note.owner.comment_id, actor);
      this.changed([id], note.app, note.owner.kind === "comment" ? note.owner.issue_id : null);
      return ok(this.get(id)!);
    })();
  }

  deleteUnfiled(id: string, scope: EmbedWriteScope | null): InterfaceNoteResult<void> {
    return this.db.transaction(() => {
      const note = this.get(id);
      if (!note) return fail<void>("note_not_found");
      if (outOfScope(scope, note.app)) return fail<void>("origin_not_granted");
      if (note.owner.kind !== "unfiled") return fail<void>("note_filed");
      this.db.prepare("DELETE FROM interface_notes WHERE id = ?").run(id);
      this.changed([id], note.app, null);
      return ok(undefined);
    })();
  }

  removeFromComment(id: string, commentId: string, actor: InterfaceNoteWriteActor, scope: EmbedWriteScope | null): InterfaceNoteResult<void> {
    return this.db.transaction(() => {
      const note = this.get(id);
      if (!note) return fail<void>("note_not_found");
      if (outOfScope(scope, note.app)) return fail<void>("origin_not_granted");
      if (note.owner.kind !== "comment" || note.owner.comment_id !== commentId) return fail<void>("note_owner_mismatch");
      this.db.prepare("DELETE FROM interface_notes WHERE id = ?").run(id);
      if (commentCarriesInterfaceNotes(this.db, commentId)) this.regenerate(commentId, actor);
      else this.ledger.softDeleteComment(commentId, { ...actor, source: "mandible" });
      this.changed([id], note.app, note.owner.issue_id);
      return ok(undefined);
    })();
  }

  /** File the listed notes that are still unfiled as one new comment; notes filed or deleted meanwhile are skipped. */
  file(request: unknown, actor: InterfaceNoteWriteActor, scope: EmbedWriteScope | null): InterfaceNoteResult<FileInterfaceNotesResult> {
    if (!isRecord(request) || !Array.isArray(request.note_ids) || request.note_ids.length === 0
        || !request.note_ids.every((id): id is string => typeof id === "string")) {
      return fail("invalid_note", "note_ids must be a non-empty list of note ids");
    }
    const noteIds = [...new Set(request.note_ids)];
    const destination = this.resolveDestination(request.destination);
    if (!destination.ok) return destination;
    return this.db.transaction(() => {
      const placeholders = noteIds.map(() => "?").join(",");
      const notes = (this.db.prepare(
        `SELECT ${NOTE_COLUMNS} FROM ${NOTE_FROM}
         WHERE n.comment_id IS NULL AND n.id IN (${placeholders})
         ORDER BY n.created_at, n.id`,
      ).all(...noteIds) as NoteRow[]).map(noteFromRow);
      if (notes.length === 0) return fail<FileInterfaceNotesResult>("nothing_to_file");
      if (notes.some((note) => outOfScope(scope, note.app))) return fail<FileInterfaceNotesResult>("origin_not_granted");
      let issueId: string;
      if (destination.value.kind === "issue") issueId = destination.value.issue_id;
      else {
        const projects = new Set([...new Set(notes.map((note) => note.app))].map((app) => this.receiving(app)?.id ?? null));
        const [projectId] = projects;
        if (projects.size !== 1 || !projectId) return fail<FileInterfaceNotesResult>("no_receiving_project");
        issueId = this.ledger.createIssue({
          ...actor,
          project_id: projectId,
          title: destination.value.title,
          body: "",
          kind: "unknown",
          source: "mandible",
        }).id;
        const tagged = setTags(this.db, { kind: "issue", id: issueId, project_id: projectId }, [INTERFACE_NOTES_ISSUE_TAG], true, "mandible", actor);
        if (!tagged.ok) throw new Error(`${INTERFACE_NOTES_ISSUE_TAG} is not a valid tag: ${JSON.stringify(tagged.error)}`);
      }
      const comment = this.ledger.addComment(issueId, { ...actor, body: renderInterfaceNotesBody(notes), source: "mandible" });
      const now = Date.now();
      const move = this.db.prepare("UPDATE interface_notes SET comment_id = ?, updated_at = ? WHERE id = ? AND comment_id IS NULL");
      for (const note of notes) move.run(comment.id, now, note.id);
      const filed = notes.map((note) => note.id);
      for (const app of new Set(notes.map((note) => note.app))) {
        this.changed(notes.filter((note) => note.app === app).map((note) => note.id), app, issueId);
      }
      const issue = this.ledger.getIssue(issueId);
      return ok({
        issue_id: issue.id,
        issue_short_id: issue.short_id || issue.id.slice(0, 7),
        comment_id: comment.id,
        comment_ordinal: comment.ordinal,
        filed,
      });
    })();
  }

  private resolveDestination(value: unknown): InterfaceNoteResult<
    { kind: "issue"; issue_id: string } | { kind: "new_issue"; title: string }
  > {
    if (isRecord(value) && typeof value.issue === "string") {
      const resolved = resolveOperationalIssueRef(this.db, value.issue);
      return resolved.ok
        ? ok({ kind: "issue", issue_id: resolved.issue_id })
        : fail("issue_not_found", resolved.error === "ambiguous" ? `${value.issue} names more than one issue` : undefined);
    }
    if (isRecord(value) && isRecord(value.new_issue) && typeof value.new_issue.title === "string") {
      const title = value.new_issue.title.trim();
      if (!title) return fail("invalid_note", "A new issue needs a title");
      return ok({ kind: "new_issue", title });
    }
    return fail("invalid_note", "destination must be { issue } or { new_issue: { title } }");
  }

  private regenerate(commentId: string, actor: InterfaceNoteWriteActor): void {
    const notes = (this.db.prepare(
      `SELECT ${NOTE_COLUMNS} FROM ${NOTE_FROM} WHERE n.comment_id = ? ORDER BY n.created_at, n.id`,
    ).all(commentId) as NoteRow[]).map(noteFromRow);
    this.ledger.updateComment(commentId, { body: renderInterfaceNotesBody(notes) }, { ...actor, source: "mandible" });
  }

  private changed(ids: string[], app: string, issueId: string | null): void {
    this.db.afterCommit(() => this.onChange({ ids, app, issue_id: issueId }));
  }
}
