import { resolveInstanceInfo } from '../../src/instance-policy.js';
import type { InstanceInfo } from '../../ui/src/api';
import { bindTestInstanceCatalog } from './instance-operation-fixtures';

export const requestMainInstance: InstanceInfo = {
  ...resolveInstanceInfo({ env: {} }),
  instance_id: 'request-ui-main',
  backend_generation: 'request-ui-main-1',
};

/** Use the daemon's authored route effects, including the approval boundary. */
export function bindRequestUiOperations(instance: InstanceInfo = requestMainInstance): void {
  bindTestInstanceCatalog(instance, ['src/routes/request.ts', 'src/routes/request-hooks.ts']);
}
