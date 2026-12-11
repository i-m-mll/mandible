import { FadeText, StatusIndicator } from '@window-shell/react/indicators';
import type { ManagedReminder } from '../../../src/contracts';
import { ReferenceRow } from '../components/shared/GroupedReferenceList';
import { STATES } from '../components/shared/status';
import { formatRelativeTime } from '../lib/format';
import './session-lists.css';

/** The armed reminders a session or a descendant created, one row each. */
export function SessionReminderList({ reminders }: { reminders: readonly ManagedReminder[] }): JSX.Element {
  return (
    <div className="session-list">
      {reminders.map((reminder) => (
        <ReferenceRow
          key={reminder.id}
          className="session-list__row"
          data-reminder-id={reminder.id}
          reference={(
            <span className="session-list__link">
              <StatusIndicator entry={STATES.reminder[reminder.lifecycle]} display="icon" />
              <FadeText className="session-list__name">{reminder.revision.payload.message}</FadeText>
            </span>
          )}
          trailing={<span className="session-list__meta">{formatRelativeTime(reminder.created_at)}</span>}
        />
      ))}
    </div>
  );
}
