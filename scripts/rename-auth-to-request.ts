#!/usr/bin/env bun
// Renames "auth" (the old name of a Mandible request) to "request" in every
// tracked text file and file name (issue 4501b79). Run from the repository root
// on a clean checkout; re-running on its own output changes nothing.
//
//   bun scripts/rename-auth-to-request.ts [--dry-run] [--table <file>]
//
// It prints the derived token table and fails, writing nothing, when an `auth`
// token is neither derived nor kept (scripts/retired-names.mjs), when code
// identifiers that become one name meet in a file, when a derived name is a
// DOM/Fetch global, when two routes or two paths become one, or when its own
// output still carries a retired name.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import {
  FAMILIES, KEPT, TOKEN, RETIRED_PART, SELF, inSpans, isUnrelated, keptSpans, lineOf, partKey, parts, residualTokens, trackedTextFiles,
} from './retired-names.mjs';

const ROOT = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const tablePath = args.includes('--table') ? path.resolve(args[args.indexOf('--table') + 1]) : null;

// Names the generating rule would get wrong. Keyed by the exact source token.
const OVERRIDES: Record<string, { to: string; reason: string }> = {
  AuthRequest: { to: 'MandibleRequest', reason: 'Request is the Fetch type (rule 3)' },
  'Auth-merge': { to: 'Merge', reason: 'prose "Auth-merge commands" (amendment 3)' },
  'auth-merge': { to: 'request-land', reason: 'the executor script follows its CLI verb (rule 5)' },
  authdone: { to: 'requestdone', reason: 'lowercased fixture alias of authDone' },
  authrequestid: { to: 'requestid', reason: 'lowercased field name (rule 1)' },
  onSelectAuth: { to: 'onSelectedRequestChange', reason: 'onSelectRequest already names explicit navigation in ui/src/views/auth.tsx' },
  authLifecycleActor: { to: 'requesterLifecycleActor', reason: 'requestLifecycleActor already exists beside it in src/routes/auth.ts' },
  resolveAuthRequester: { to: 'resolveRequester', reason: 'the rule gives resolveRequestRequester' },
  'auth-request-cli': { to: 'request-submit-cli', reason: 'test/auth-cli.test.ts already becomes test/request-cli.test.ts' },
  approve_auth: { to: 'approve_request', reason: 'capability (rule 6)' },
};

// Derived names that meet an existing or another derived spelling in these
// files and mean the same thing there.
const ACCEPTED: Array<{ target: RegExp; files: RegExp; reason: string }> = [
  { target: /^requestId$/, files: /./, reason: 'already the id of a Mandible request' },
  { target: /^MANDIBLE_(?:REQUEST_)?\w*$/, files: /^(?:src\/request-env\.ts|test\/auth-hooks\.test\.ts)$/, reason: 'the expand step exports both names; the contract step (B3) deletes the old ones' },
];

// HTTP routes (rule 4), applied before the token pass.
const ROUTES: Array<{ pattern: RegExp; to: string }> = [
  { pattern: /\/api\/auth\/v2\/request\b/g, to: '/api/requests' },
  { pattern: /\/api\/auth\/request\b/g, to: '/api/requests' },
  { pattern: /\/api\/auth\/hooks\b/g, to: '/api/requests/hooks' },
  { pattern: /\/api\/auth\/(queue|history|check|commit)\b/g, to: '/api/requests/$1' },
  { pattern: /\/api\/auth\/(?=['"`])/g, to: '/api/requests/' },
  { pattern: /\/api\/auth\/requests\b/g, to: '/api/requests' },
  { pattern: /(?<=\\\/api\\\/\((?:\w+\|)*)auth(?=(?:\|\w+)*\))/g, to: 'requests' },
  { pattern: /\\\/api\\\/auth\\\/request\b/g, to: '\\/api\\/requests' },
  { pattern: /\\\/api\\\/auth\\\/hooks\b/g, to: '\\/api\\/requests\\/hooks' },
  { pattern: /\\\/api\\\/auth\\\/(queue|history)\b/g, to: '\\/api\\/requests\\/$1' },
];

// Exact text replacements applied before the token pass, for code that no
// token rule renames correctly. Each must apply, or already have applied.
const EDITS: Array<{ file: string; from: string; to: string; reason: string }> = [
  { file: 'ui/src/state.ts', from: 'const auth = authQueue', to: 'const requestBadge = authQueue', reason: 'the badge count would shadow the filter parameter `request`' },
  { file: 'ui/src/state.ts', from: 'return { auth, projects, console }', to: 'return { request: requestBadge, projects, console }', reason: 'the badge key follows `badges.auth` -> `badges.request`' },
];

// Bare `auth` is rewritten only inside a span these patterns match; any other
// bare occurrence that KEPT does not keep is a failure.
// `persisted` marks contexts whose literals may be stored keys; `local` marks
// identifiers that hold a request, which become `request` only in a file with
// no identifier `request` already, and `mandibleRequest` otherwise.
const BARE: Array<{ files?: RegExp; pattern?: RegExp; reason: string; persisted?: true; local?: true }> = [
  { files: /^(?:ui\/src\/components\/ledger\/IssueDetail\.tsx|src\/graph\/operational\.ts|src\/ledger-reads\/graph\.ts|src\/ledger\/graph-adapter\.ts|ui\/src\/app\.tsx|src\/spaces\/publication\.ts|test\/graph\.test\.ts)$/, pattern: /(?<!["'`\/:-]|\b(?:badges|STATES|SETTINGS_SECTIONS)\.)\bauth\b(?![\w"'`\/-]|:\S| [a-z])/g, reason: 'local identifiers that hold a request', local: true },
  { pattern: /\bauth(?=:(?:[a-z_-]+\b|["'`)\]$\\]|\s|$))/gi, reason: 'event, topic, effect and graph-id prefixes (`auth:new` -> `request:new`)' },
  { pattern: /(?<=--arg |\$)auth\b/g, reason: 'shell and jq variables' },
  { pattern: /(["'`])auth\1/gi, reason: 'string literals naming the subsystem, category, kind, icon or view' },
  { pattern: /(?<=[/.])auth(?=\.(?:[cm]?[jt]sx?|css|mdx?|sh)\b)|(?<=\/)auth(?=['"`])/g, reason: 'paths of renamed files' },
  { pattern: /\bauth(?=\s+(?:[*\/`+]+\s*)*(?!mode\b)[A-Za-z])|(?<= )auth(?=\/[a-z]+\b)/gi, reason: 'prose in comments, messages and test titles (`auth queue`)' },
  { pattern: /(?<=[.:]|--)auth(?=['"`\s])|(?<=--)auth\b/g, reason: 'storage-key and CSS-modifier suffixes (`footer.tab.auth`, `--auth`)', persisted: true },
  { pattern: /(?<=[?&]subsystem=)auth\b/g, reason: 'log subsystem query values' },
  { pattern: /(?<=[A-Za-z,] )auth(?=[.,;)'"`])|(?<=[a-z_]\/)auth(?=[\/.][a-z])/gi, reason: 'prose ending a phrase or joined by slashes (`issues, and auth.`, `session/auth/work-unit`)' },
  { pattern: /(?<=["'`\[])auth(?=\.[\w$])|\bauth(?=\.[a-z_]+\.)|(?<=\b(?:mandible|harness|toml|settings)\.)auth\b/gi, reason: 'dotted keys: command ids, settings, toml sections (`auth.showMetadata`, `[auth.protected_root_dirty]`)', persisted: true },
  { pattern: /(?<=\b(?:STATES|SETTINGS_SECTIONS|badges)\.)auth\b|(?<=[:`])auth(?=\$\{)/g, reason: 'object keys and SQL parameter names' },
  { files: /\.(?:md|mdx|txt)$/, reason: 'prose in documentation' },
];

const DOM_GLOBALS = new Set(
  [...readFileSync(path.join(ROOT, 'node_modules/typescript/lib/lib.dom.d.ts'), 'utf8')
    .matchAll(/^(?:declare var|declare function|interface|type) ([A-Za-z_]\w*)/gm)].map((match) => match[1]),
);

type Derivation = { to: string; rule: 'override' | 'drop' | 'noun' | 'local' };

function caseLike(word: string, sample: string): string {
  if (sample === sample.toUpperCase() && sample.length > 1) return word.toUpperCase();
  if (sample[0] === sample[0].toUpperCase()) return word[0].toUpperCase() + word.slice(1);
  return word;
}

export function derive(token: string): Derivation {
  const override = OVERRIDES[token];
  if (override) return { to: override.to, rule: 'override' };
  const words = parts(token);
  let out = token;
  let dropped = false;
  for (const [index, word] of [...words.entries()].reverse()) {
    if (!RETIRED_PART.test(word.text)) continue;
    if (!/^requests?$/i.test(words[index + 1]?.text ?? '')) {
      out = out.slice(0, word.start) + caseLike('request', word.text) + out.slice(word.end);
      continue;
    }
    dropped = true;
    const after = out[word.end];
    const before = out[word.start - 1];
    if (after === '_' || after === '-') out = out.slice(0, word.start) + out.slice(word.end + 1);
    else if (before === '_' || before === '-') out = out.slice(0, word.start - 1) + out.slice(word.end);
    else if (word.start === 0 && word.text === 'auth') out = out.slice(word.end, word.end + 1).toLowerCase() + out.slice(word.end + 1);
    else out = out.slice(0, word.start) + out.slice(word.end);
  }
  return { to: out, rule: dropped ? 'drop' : 'noun' };
}

type Use = { files: Set<string>; count: number };
const derived = new Map<string, Derivation & Use>();
const bareUses = new Map<string, Use>();
const failures: string[] = [];
const routeTargets = new Map<string, string>();
const persisted = new Set<string>();
const SHIPPED = /^(?:src|ui\/src|cli|scripts)\//;
const STORAGE_HINT = /SETTING|_KEY\b|storageKey|localStorage|sessionStorage|usePersistedViewState|[gs]etSetting\(/;

function notePersisted(file: string, text: string, start: number, contextual: boolean) {
  if (!SHIPPED.test(file)) return;
  const lineStart = text.lastIndexOf('\n', start) + 1;
  const lineEnd = text.indexOf('\n', start) === -1 ? text.length : text.indexOf('\n', start);
  const line = text.slice(lineStart, lineEnd);
  const at = start - lineStart;
  const open = Math.max(line.lastIndexOf("'", at), line.lastIndexOf('"', at), line.lastIndexOf('`', at));
  if (open === -1) return;
  const close = line.indexOf(line[open], at);
  if (close === -1) return;
  const literal = line.slice(open + 1, close);
  if (!/^[\w.:\-*]+$/.test(literal.replace(/\$\{[^}]*\}/g, 'x')) || !/[.:]/.test(literal) || literal.startsWith('/')) return;
  const compoundKey = /^[A-Za-z0-9_]*auth[A-Za-z0-9_]*-[\w-]*:/i.test(literal);
  if (contextual || compoundKey || STORAGE_HINT.test(line)) persisted.add(`\`${literal}\` (${file}:${lineOf(text, start)})`);
}

function noteUse(map: Map<string, Use>, key: string, file: string, extra?: object) {
  const entry = map.get(key) ?? { files: new Set<string>(), count: 0, ...extra };
  entry.files.add(file);
  entry.count += 1;
  map.set(key, entry as never);
}

function bareRule(file: string, text: string) {
  const spans = BARE.filter((rule) => !rule.files || rule.files.test(file)).flatMap((rule) =>
    rule.pattern ? [...text.matchAll(rule.pattern)].map((match) => ({ start: match.index!, end: match.index! + match[0].length, rule }))
      : [{ start: 0, end: text.length, rule }]);
  return (start: number, end: number) => spans.find((span) => span.start <= start && end <= span.end)?.rule;
}

// "an auth" becomes "a request".
function article(before: string): string {
  return before.replace(/\b([Aa])n([ \t]+)$/, '$1$2');
}

function rewrite(file: string, original: string, pathMode: boolean): string {
  let text = original;
  if (!pathMode) {
    for (const edit of EDITS.filter((edit) => edit.file === file)) {
      if (text.includes(edit.from)) text = text.replace(edit.from, edit.to);
      else if (!text.includes(edit.to)) failures.push(`${file}: edit does not apply: ${edit.from}`);
    }
  }
  const kept = keptSpans(file, text);
  for (const { pattern, to } of ROUTES) {
    text = text.replace(pattern, (match: string, ...rest: unknown[]) => {
      const atIndex = rest.findIndex((value) => typeof value === 'number');
      const at = rest[atIndex] as number;
      if (inSpans(kept, at, at + match.length)) return match;
      return to.replace(/\$(\d)/g, (_, group: string) => String(rest[Number(group) - 1] ?? ''));
    });
  }
  if (text !== original && !pathMode && file.startsWith('src/')) {
    for (const match of text.matchAll(/\b(?:app|router)\.(get|post|put|patch|delete)\(\s*['"`](\/api\/[^'"`]+)/g)) {
      const key = `${match[1].toUpperCase()} ${match[2]}`;
      const where = `${file}:${lineOf(text, match.index!)}`;
      const previous = routeTargets.get(key);
      if (previous) failures.push(`route collision: ${key} is registered at ${previous} and ${where}`);
      routeTargets.set(key, where);
    }
  }
  const keptAfter = keptSpans(file, text);
  const bare = bareRule(file, text);
  let out = '';
  let last = 0;
  for (const match of text.matchAll(TOKEN)) {
    const token = match[0];
    const start = match.index!;
    if (!/auth/i.test(token) || isUnrelated(token) || inSpans(keptAfter, start, start + token.length)) continue;
    if (!OVERRIDES[token] && !parts(token).some((word) => RETIRED_PART.test(word.text))) {
      failures.push(`${file}:${lineOf(text, start)}: \`${token}\` has no separate auth word and is not allowlisted`);
      continue;
    }
    let bareRuleUsed: (typeof BARE)[number] | undefined;
    if (partKey(token) === 'auth' && !pathMode) {
      const rule = bareRuleUsed = bare(start, start + token.length);
      if (!rule) {
        failures.push(`${file}:${lineOf(text, start)}: bare \`${token}\` is unclassified: ${text.slice(Math.max(0, start - 40), start + 40).replace(/\s+/g, ' ')}`);
        continue;
      }
      noteUse(bareUses, rule.reason, file);
    }
    const phrase = bareRuleUsed && !bareRuleUsed.local ? /^[ \t]+(requests?|merge)\b/i.exec(text.slice(start + token.length)) : null;
    if (phrase) {
      // "auth request" -> "request" (rule 1 across a space); "auth merge" -> "merge".
      const noun = caseLike(phrase[1].toLowerCase(), token[0] === 'A' ? 'Request' : phrase[1]);
      noteUse(derived as Map<string, Use>, `${token} ${phrase[1]}`, file, { to: noun, rule: 'drop' });
      out += (noun[0] === 'r' || noun[0] === 'R' ? article(text.slice(last, start)) : text.slice(last, start)) + noun;
      last = start + token.length + phrase[0].length;
      continue;
    }
    if (bareRuleUsed?.local) {
      const to = caseLike(tokensByFile.get(file)?.has('request') ? 'mandibleRequest' : 'request', token);
      noteUse(derived as Map<string, Use>, `${token} (local, ${file})`, file, { to, rule: 'local' });
      out += text.slice(last, start) + to;
      last = start + token.length;
      continue;
    }
    const derivation = derive(token);
    noteUse(derived as Map<string, Use>, token, file, derivation);
    if (!pathMode) notePersisted(file, text, start, bareRuleUsed?.persisted === true);
    out += (/^auth/i.test(token) && /^request/i.test(derivation.to) ? article(text.slice(last, start)) : text.slice(last, start)) + derivation.to;
    last = start + token.length;
  }
  return out + text.slice(last);
}

const files = trackedTextFiles(ROOT).filter(({ file }) => !SELF.has(file));
const tokensByFile = new Map<string, Set<string>>();
for (const { file, text } of files) tokensByFile.set(file, new Set(text.match(TOKEN) ?? []));
const existingPaths = new Set(files.map(({ file }) => file));

const edits: Array<{ file: string; text: string }> = [];
for (const { file, text } of files) {
  const next = rewrite(file, text, false);
  if (next !== text) edits.push({ file, text: next });
}
const moves: Array<{ from: string; to: string }> = [];
for (const { file } of files) {
  const next = rewrite(file, file, true);
  if (next !== file) moves.push({ from: file, to: next });
}

// Collisions: code identifiers that become one where they meet in a file, and
// DOM globals. Single words and snake_case keys (SQL, JSON, events) meet their
// derived spellings everywhere with the same meaning; the type checker and the
// migration convergence test judge those.
const CODE = /\.(?:[cm]?[jt]sx?|d\.mts|sh|zsh|sql)$/;
const namesByTarget = new Map<string, Set<string>>();
for (const [source, { to }] of derived) namesByTarget.set(to, (namesByTarget.get(to) ?? new Set([to])).add(source));
for (const [to, names] of namesByTarget) {
  for (const [file, tokens] of tokensByFile) {
    if (parts(to).length === 1 || !/[A-Z]/.test(to) || !CODE.test(file)) continue;
    const met = [...names].filter((name) => tokens.has(name));
    if (met.length > 1 && !ACCEPTED.some((accepted) => accepted.target.test(to) && accepted.files.test(file))) {
      failures.push(`name collision in ${file}: ${met.join(', ')} all become \`${to}\``);
    }
  }
}
for (const [source, { to, rule }] of derived) {
  if (rule !== 'override' && parts(to).length > 1 && DOM_GLOBALS.has(to)) failures.push(`\`${source}\` derives the DOM/Fetch global \`${to}\`; add an override`);
}
const movedTo = new Map<string, string>();
for (const { from, to } of moves) {
  if (existingPaths.has(to) || movedTo.has(to)) failures.push(`path collision: ${from} -> ${to} (${movedTo.get(to) ?? 'exists'})`);
  movedTo.set(to, from);
}

function table(): string {
  const rows = [...derived].sort(([a], [b]) => a.toLowerCase().localeCompare(b.toLowerCase()) || a.localeCompare(b));
  const lines = [
    '# auth -> request token table',
    '',
    `Generated by scripts/rename-auth-to-request.ts at ${execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim()}.`,
    `${rows.length} distinct tokens, ${edits.length} files edited, ${moves.length} files moved.`,
    '',
    '## Tokens',
    '',
    '| source | target | rule | uses | files |',
    '|---|---|---|---:|---:|',
    ...rows.map(([source, d]) => `| \`${source}\` | \`${d.to}\` | ${d.rule} | ${d.count} | ${d.files.size} |`),
    '',
    '## Bare `auth` by context',
    '',
    '| context | uses | files |',
    '|---|---:|---|',
    ...[...bareUses].map(([reason, use]) => `| ${reason} | ${use.count} | ${[...use.files].sort().join(', ')} |`),
    '',
    '## Overrides',
    '',
    ...Object.entries(OVERRIDES).map(([from, { to, reason }]) => `- \`${from}\` -> \`${to}\`: ${reason}`),
    '',
    '## Routes',
    '',
    ...ROUTES.map(({ pattern, to }) => `- \`${pattern.source}\` -> \`${to}\``),
    '',
    '## Accepted meetings',
    '',
    ...ACCEPTED.map(({ target, files, reason }) => `- \`${target.source}\` in \`${files.source}\`: ${reason}`),
    '',
    '## Edits',
    '',
    ...EDITS.map(({ file, from, to, reason }) => `- \`${file}\`: \`${from}\` -> \`${to}\`: ${reason}`),
    '',
    '## Persisted-key candidates (B4)',
    '',
    'String literals in shipped code that carry a renamed token in a storage-key or dotted-key context, or sit on a line that names a setting or storage key.',
    '',
    ...[...persisted].sort().map((entry) => `- ${entry}`),
    '',
    '## Kept (scripts/retired-names.mjs)',
    '',
    ...FAMILIES.map(({ pattern, reason }) => `- word family \`${pattern.source}\`: ${reason}`),
    ...KEPT.map(({ files, pattern, reason }) => `- span \`${pattern.source}\`${files ? ` in \`${files.source}\`` : ''}: ${reason}`),
    '',
    '## Moves',
    '',
    ...moves.map(({ from, to }) => `- \`${from}\` -> \`${to}\``),
    '',
  ];
  return lines.join('\n');
}

const report = table();
if (tablePath) writeFileSync(tablePath, report);
else console.log(report);

if (failures.length > 0) {
  console.error(`${failures.length} failures; nothing written`);
  for (const failure of failures) console.error(`  ${failure}`);
  process.exit(1);
}

if (!dryRun) {
  for (const { file, text } of edits) writeFileSync(path.join(ROOT, file), text);
  for (const { from, to } of moves) {
    if (!existsSync(path.join(ROOT, path.dirname(to)))) throw new Error(`target directory missing for ${to}`);
    execFileSync('git', ['mv', from, to], { cwd: ROOT });
  }
  const residue = trackedTextFiles(ROOT).filter(({ file }) => !SELF.has(file))
    .flatMap(({ file, text }) => residualTokens(file, text).map(({ token, index }) => `${file}:${lineOf(text, index)}: ${token}`));
  if (residue.length > 0) {
    console.error(`residual auth tokens after the rewrite:\n  ${residue.join('\n  ')}`);
    process.exit(1);
  }
  console.error(`edited ${edits.length} files, moved ${moves.length}`);
}
