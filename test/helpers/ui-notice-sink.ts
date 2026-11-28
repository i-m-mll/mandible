/**
 * UI notices reach the daemon log through whatever `fetch` a test stubs, so every test that shows an error would
 * otherwise need a `/api/ui/notices` fake. The log's own contract is tested by test/ui-notice-log-record.test.tsx,
 * which unmocks this module.
 */
import { vi } from 'vitest';

vi.mock('../../ui/src/ui-notice-log', () => ({
  recordUiNotice: () => {},
  __resetUiNoticeLogForTests: () => {},
}));
