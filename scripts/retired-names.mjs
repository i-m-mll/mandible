// "auth" was the old name of a Mandible request (issue 4501b79). This module
// says which occurrences of the letters `auth` in tracked text are something
// else: authentication, authority, authorship, and the frozen or historical
// forms listed in KEPT. `bun run check` reports every other occurrence, so a
// branch that reintroduces an old name fails when it is rebased.

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

// A token is an identifier, possibly hyphen-joined (file names, CSS classes,
// route segments). Parts are its words, split at `_`, `-` and case changes.
export const TOKEN = /[A-Za-z0-9_]+(?:-[A-Za-z0-9_]+)*/g;
const PART = /[A-Z]+(?![a-z])|[A-Z]?[a-z]+|[0-9]+/g;
export const RETIRED_PART = /^auth$/i;

export function parts(token) {
  return [...token.matchAll(PART)].map((match) => ({ text: match[0], start: match.index, end: match.index + match[0].length }));
}

export function partKey(token) {
  return parts(token).map((part) => part.text.toLowerCase()).join('-');
}

// Families of unrelated words, matched against a token's lowercase parts
// joined by `-`. A token is unrelated when its every auth-bearing part is
// covered by a family match.
export const FAMILIES = [
  { pattern: /(?:^|-)(?:un|n)?(?:authent|authoriz|authoris|authorit|author|authz|authn|authed|oauth)[a-z]*(?=-|$)/g, reason: 'authentication, authorization, authority and authorship' },
  { pattern: /(?:^|-)client-auth(?=-|$)/g, reason: 'client authentication (src/client-auth)' },
  { pattern: /(?:^|-)agent-publisher-auth(?=-|$)/g, reason: 'agent publisher authentication' },
  { pattern: /(?:^|-)(?:o-auth|openai-auth)(?=-|$)/g, reason: 'OAuth and provider authentication' },
  { pattern: /(?:^|-)(?:ssh-auth|pre-auth-ssh|pre-auth|forward-auth)(?=-|$)/g, reason: 'SSH authentication and the front door forward-auth check' },
  { pattern: /(?:^|-)push-auth(?=-|$)/g, reason: 'SSH authentication before a push' },
  { pattern: /(?:^|-)http-auth(?=-|$)/g, reason: 'HTTP authentication' },
  { pattern: /(?:^|-)auth-(?:token|header|secret|mode|gate|cookie|bearer|key|basic)s?(?=-|$)/g, reason: 'authentication credentials' },
];

export function isUnrelated(token) {
  const key = partKey(token);
  const covered = new Array(key.length).fill(false);
  for (const { pattern } of FAMILIES) {
    for (const match of key.matchAll(pattern)) covered.fill(true, match.index, match.index + match[0].length);
  }
  let offset = 0;
  for (const word of key.split('-')) {
    if (/auth/.test(word) && !covered.slice(offset, offset + word.length).every(Boolean)) return false;
    offset += word.length + 1;
  }
  return true;
}

// Spans of text kept verbatim: frozen formats, historical forms that are still
// resolved, and bare `auth` meaning authentication. `files` limits a rule to
// matching repository paths.
export const KEPT = [
  { pattern: /mandible-auth-change-report@1/g, reason: 'versioned format identifier inside hashed request snapshots' },
  { pattern: /\[auth:[^\]\s]+\]/g, reason: 'legacy authored reference, still resolved (issue 9d82a0e)' },
  { pattern: /\bpush:auth:\w+/g, reason: 'SSH authentication before a push' },
  { pattern: /\bauth:credentials\b/g, reason: 'the operation effect of client credential routes' },
  { pattern: /\b(?:SSH|API-key|client|HTTP) auth\b|\bauth (?:failures \(401|token)\b|\bTransport and auth\b/g, reason: 'authentication in prose' },
  { pattern: /\(\?:request\|auth\):|\|request\|auth\|/g, reason: 'legacy `auth:` references, still resolved (issue 9d82a0e)' },
  { files: /^src\/routes\/system\.ts$/, pattern: /lower\.startsWith\("auth_request:"\) \|\| lower\.startsWith\("auth:"\)|\/\^auth\(\?:_request\)\?:\/i/g, reason: 'legacy `auth:` references, still resolved (issue 9d82a0e)' },
  { files: /^cli\/auth-approve\.sh$|^cli\/request-approve\.sh$/, pattern: /sub\("\^auth:"; ""\)/g, reason: 'legacy `auth:` references, still resolved (issue 9d82a0e)' },
  { files: /^cli\/main\.zsh$/, pattern: /\bauth\)/g, reason: 'the `mandible auth` refusal' },
  { files: /^test\/app-routes\.test\.ts$/, pattern: /"\/auth(?:\/abc1234)?"/g, reason: 'the retired /auth app path stays unrouted' },
  { files: /^test\/client-auth-server\.test\.ts$/, pattern: /'preview-auth'/g, reason: 'a client-auth secrets directory' },
  { pattern: /\bc5fe0c4-chat-auth-spacing-delivery\b/g, reason: 'a historical branch name about browser authentication' },
  { files: /^(?:ui\/src\/retired-view-state\.ts|test\/retired-view-state\.test\.ts)$/, pattern: /^[\s\S]*$/g, reason: 'browser-local keys of the retired auth view, moved on load (issue 9d82a0e)' },
  { pattern: /\[\s*["']auth["']\s*,\s*["']requests?["']\s*\]|viewTabFromId\(["']auth["']\)/g, reason: 'retired auth view tab and reference kind, still resolved (issue 9d82a0e)' },
  { pattern: /\bauth → request\b/g, reason: 'names the rename itself' },
  { files: /^src\/conversation-control\/generated\//, pattern: /\bauth\b/g, reason: 'generated provider bindings (authentication)' },
  { pattern: /\b_auth\?: ClientAuthenticator/g, reason: 'client authenticator parameter' },
  { files: /^(?:test\/(?:local-session-authority|local-api-socket|client-auth-[\w-]+|operator-signed-actions|approval-trust-routes|project-folder-route|conversation-[\w-]+|chat-[\w-]+|(?:auth|request)-retry-convergence-cli|checkout-relocation|interface-notes-source|notices-outcome-report|secret-store-cli)\.test\.ts|test\/helpers\/operator-cli-rig\.ts|scripts\/prove-installed-exports\.mjs)$/,
    pattern: /(?<![\w"'`.\/:-])auth(?![\w"'`\/-]|:\S| [a-z])/g, reason: 'the identifier `auth` holds a ClientAuthenticator or a token in these files' },
  { files: /^test\/(?:resource-refs|(?:auth|request)-dependency-readiness|spaces-routes)\.test\.ts$/, pattern: /\bauth:(?=\$\{|[0-9a-f]{8})/g, reason: 'tests of legacy `auth:` references (issue 9d82a0e)' },
  { files: /^test\/issue-predicate-filter\.test\.ts$/, pattern: /'\s*auth\s*'/g, reason: 'an example issue label' },
  { files: /^test\/secret-store-cli\.test\.ts$/, pattern: /\bresult\.auth\b/g, reason: 'the token a credential read printed' },
  { pattern: /\bauth mode\b|\bauth\/pepper\b/g, reason: 'client authentication mode and secret files' },
  { pattern: /join\((?:root|tempDir), ["']auth["']\)/g, reason: 'client-auth secret directory in tests' },
  { files: /^(?:cli\/main\.zsh|test\/)/, pattern: /\bmandible auth\b/g, reason: 'the `mandible auth` refusal and stored command text of existing requests' },
  { files: /^test\//, pattern: /\[["']auth["'], ["'](?:request|merge)["']/g, reason: 'argv of the `mandible auth` refusal' },
  { files: /^(?:scripts\/ledger-request-names\.(?:mjs|d\.mts)|test\/ledger-request-names\.test\.ts)$/, pattern: /\bauth_\w*/g, reason: 'request table names of a ledger below the rename migration, read until the schema floor passes it (issue 4501b79)' },
  { files: /^test\/request-hooks\.test\.ts$/, pattern: /"MANDIBLE_AUTH_"/g, reason: 'asserts the retired hook environment prefix is gone' },
  { files: /^(?:test\/fixtures\/schema-v276\.sql|test\/fixtures\/request-rename-v276-seed\.sql|src\/db-migrations-request-rename\.ts)$/, pattern: /^[\s\S]*$/g, reason: 'the v276 ledger shape, data at it, and the v277-v278 migrations that rename it (issue 4501b79)' },
  { files: /^(?:src|test)\/operational-log-db(?:\.test)?\.ts$/, pattern: /\b(?:idx_daemon_log_)?auth_request(?:_id)?\b/g, reason: 'the operational log column and index of a store below the request rename, renamed when the store opens (issue 559193c)' },
  { files: /^test\/dotfiles-instruction-hook\.test\.ts$/, pattern: /\bauth_(?:hooks|type)\b/g, reason: 'hook rows customized at v276, before the rename migrates them' },
  { files: /^src\/request-snapshot\.ts$/, pattern: /request_id: "auth_request_id"/g, reason: 'the frozen snapshot key of an action\'s request, hashed by recorded lifecycle revisions' },
  { pattern: /(?<=details[?!]?\.|details(?::| =) \{\s*|(?:decision|statement)\.owner\.)auth_request_id\b|\bauth_request_id(?=: [\w.]+(?:[,;] lifecycle_revision\b| \}, outcome:))/g,
    reason: 'the request key inside attribution evidence details and a signed review statement\'s owner: recorded, partly signed, and read and written by the installed and the next runtime in both directions during a self-update' },
  { files: /^test\/app-rail-order\.test\.ts$/, pattern: /'auth', 'work'/g, reason: 'a rail order saved under retired tab ids' },
  { files: /^test\//, pattern: /\bharness\.auth\b/g, reason: 'the ClientAuthenticator of test/helpers/operator-cli-rig.ts' },
  { files: /^(?:src\/notices\/wake\/claude\.ts|test\/wake-claude\.test\.ts)$/, pattern: /\bauth line\b|type(?: ===|:) "auth"|"type":"auth"/g, reason: 'the auth line of Claude Code\'s inbox socket wire format' },
];

export function keptSpans(file, text, rules = KEPT) {
  const spans = [];
  for (const rule of rules) {
    if (rule.files && !rule.files.test(file)) continue;
    for (const match of text.matchAll(rule.pattern)) spans.push({ start: match.index, end: match.index + match[0].length, rule });
  }
  return spans;
}

export function inSpans(spans, start, end) {
  return spans.some((span) => span.start <= start && end <= span.end);
}

// Tokens in `text` that carry a retired `auth` and are neither unrelated nor kept.
export function residualTokens(file, text, rules = KEPT) {
  if (!/auth/i.test(text)) return [];
  const spans = keptSpans(file, text, rules);
  const found = [];
  for (const match of text.matchAll(TOKEN)) {
    const token = match[0];
    if (!/auth/i.test(token) || isUnrelated(token) || inSpans(spans, match.index, match.index + token.length)) continue;
    found.push({ token, index: match.index });
  }
  return found;
}

export const SELF = new Set(['scripts/retired-names.mjs', 'scripts/rename-auth-to-request.ts']);

export function trackedTextFiles(root) {
  const listed = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: root, encoding: 'utf8', maxBuffer: 64 << 20 })
    .split('\0').filter(Boolean);
  const files = [];
  for (const file of listed) {
    let bytes;
    try { bytes = readFileSync(path.join(root, file)); } catch (error) {
      if (error.code === 'EISDIR' || error.code === 'ENOENT') continue;
      throw error;
    }
    if (bytes.includes(0)) continue;
    files.push({ file, text: bytes.toString('utf8') });
  }
  return files;
}

export function lineOf(text, index) {
  let line = 1;
  for (let at = text.indexOf('\n'); at !== -1 && at < index; at = text.indexOf('\n', at + 1)) line += 1;
  return line;
}

export function residualReport(root) {
  const problems = [];
  for (const { file, text } of trackedTextFiles(root)) {
    if (SELF.has(file)) continue;
    for (const { token } of residualTokens(file, file)) problems.push(`${file}: path carries the retired name \`${token}\``);
    for (const { token, index } of residualTokens(file, text)) {
      problems.push(`${file}:${lineOf(text, index)}: \`${token}\` carries the retired name auth; use request (see scripts/retired-names.mjs)`);
    }
  }
  return problems;
}
