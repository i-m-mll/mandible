import type { Migration } from "./db-migrations.js";

/**
 * Which session notices carried which agenda item submissions. A submission is
 * received once a notice linked to it is delivered; one notice carries every
 * submission a send made on its agenda, and a submission is carried again by
 * each notice that raises it to a new holder.
 */
export const AGENDA_SUBMISSION_NOTICES = [
  `CREATE TABLE agenda_submission_notices (
    submission_id TEXT NOT NULL REFERENCES briefing_submissions(id) ON DELETE RESTRICT,
    notification_id TEXT NOT NULL REFERENCES notifications(id) ON DELETE CASCADE,
    PRIMARY KEY (submission_id, notification_id)
  ) WITHOUT ROWID`,
  "CREATE INDEX idx_agenda_submission_notices_notification ON agenda_submission_notices(notification_id)",
] as const;

/**
 * Links each stored submission notice to the submissions it carried: a send
 * committed them at the instant it raised the notice, on items of the agenda
 * of the submission the notice names.
 */
const LINK_STORED_NOTICES = `INSERT INTO agenda_submission_notices (submission_id, notification_id)
  SELECT s.id, n.id FROM notifications n
    JOIN briefing_submissions named ON named.id = n.subject_id
    JOIN review_rounds named_round ON named_round.id = named.round_id
    JOIN agenda_items named_item ON named_item.id = named_round.agenda_item_id
    JOIN briefing_submissions s ON s.created_at = n.raised_at
    JOIN review_rounds r ON r.id = s.round_id
    JOIN agenda_items i ON i.id = r.agenda_item_id AND i.agenda_id = named_item.agenda_id
  WHERE n.subject_kind = 'agenda_submission'`;

export const AGENDA_SUBMISSION_NOTICES_MIGRATION: Migration = {
  version: 296,
  name: "agenda_submission_notices",
  statements: [...AGENDA_SUBMISSION_NOTICES, LINK_STORED_NOTICES],
};
