import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { REQUEST_STATUSES, computeRequestOutcome } from '../src/contracts.ts';
import { COMMIT_SUBJECT_MAX_LENGTH } from '../src/request-change-message.ts';

export const requestContractShell = `# Generated from src/contracts.ts and src/request-change-message.ts by scripts/generate-request-contract.mjs.
# Exit codes: 0 delivered, 1 terminal failure, 2 in flight, 3 unknown.
mandible_request_classify() {
  case "\${1:-}" in
${REQUEST_STATUSES.map(status => {
  const outcome = computeRequestOutcome(status);
  const code = outcome === null ? 2 : outcome === 'succeeded' ? 0 : 1;
  return `    ${status}) return ${code} ;;`;
}).join('\n')}
    *) return 3 ;;
  esac
}

MANDIBLE_COMMIT_SUBJECT_MAX_LENGTH=${COMMIT_SUBJECT_MAX_LENGTH}
`;
export const requestContractPath = new URL('../cli/request-contract.generated.sh', import.meta.url);
export function requestContractDrift() {
  return readFileSync(requestContractPath, 'utf8') === requestContractShell ? []
    : ['cli/request-contract.generated.sh: stale; run scripts/bun-runtime.sh --exec scripts/generate-request-contract.mjs'];
}
if (process.argv[1] === fileURLToPath(import.meta.url)) writeFileSync(requestContractPath, requestContractShell);
