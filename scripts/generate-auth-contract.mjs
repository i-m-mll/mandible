import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { AUTH_REQUEST_STATUSES, computeAuthRequestOutcome } from '../src/contracts.ts';
import { COMMIT_SUBJECT_MAX_LENGTH } from '../src/auth-change-message.ts';

export const authContractShell = `# Generated from src/contracts.ts and src/auth-change-message.ts by scripts/generate-auth-contract.mjs.
# Exit codes: 0 delivered, 1 terminal failure, 2 in flight, 3 unknown.
mandible_auth_classify() {
  case "\${1:-}" in
${AUTH_REQUEST_STATUSES.map(status => {
  const outcome = computeAuthRequestOutcome(status);
  const code = outcome === null ? 2 : outcome === 'succeeded' ? 0 : 1;
  return `    ${status}) return ${code} ;;`;
}).join('\n')}
    *) return 3 ;;
  esac
}

MANDIBLE_COMMIT_SUBJECT_MAX_LENGTH=${COMMIT_SUBJECT_MAX_LENGTH}
`;
export const authContractPath = new URL('../cli/auth-contract.generated.sh', import.meta.url);
export function authContractDrift() {
  return readFileSync(authContractPath, 'utf8') === authContractShell ? []
    : ['cli/auth-contract.generated.sh: stale; run scripts/bun-runtime.sh --exec scripts/generate-auth-contract.mjs'];
}
if (process.argv[1] === fileURLToPath(import.meta.url)) writeFileSync(authContractPath, authContractShell);
