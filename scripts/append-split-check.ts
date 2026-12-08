#!/usr/bin/env bun
/**
 * Checks the append contract over real provider transcripts: for a sample of the user's Claude and Codex transcripts, publishing
 * the records in slices ending at random record boundaries must reproduce the one-pass build's parsed blocks, addressed intents,
 * hydrated blocks and decoded cache facts. It also reports native turn ids that recur after another turn began (a resumed fold
 * keys such a block differently when it is an assistant segment), and per append the blocks re-derived from its resume position
 * and its publication time.
 *
 *   scripts/bun-runtime.sh --exec scripts/append-split-check.ts [--modulus 16] [--splits 3] [--seed 1] [--max-bytes N] [--only <text> [--cuts a,b,...]]
 *
 * `--only <text>` checks the transcripts whose path contains <text> instead of the sample; `--cuts` replays a reported split.
 * Transcripts are copied into a private runtime root; nothing outside it is written. Exits nonzero on any mismatch.
 */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { createTestRuntime } from "./test-runtime-isolation.mjs";

const option = (name: string, fallback: number) => { const index = process.argv.indexOf(`--${name}`); return index < 0 ? fallback : Number(process.argv[index + 1]); };

if (!process.argv.includes("--isolated-child")) {
  const runtime = createTestRuntime();
  try {
    const root = runtime.env.MANDIBLE_TEST_RUNTIME_ROOT!;
    const env = { ...runtime.env, MANDIBLE_HOME: path.join(root, "state"), MANDIBLE_DB: path.join(root, "ledger.db"),
      MANDIBLE_CONVERSATION_STRUCTURE_DB: path.join(root, "structure.db"), MANDIBLE_SOCKET: path.join(root, "api.sock"), SPLIT_SOURCE_HOME: os.homedir() };
    for (const key of Object.keys(env)) {
      if (/^(CLAUDE|ANTIGRAVITY_|CODEX_(?!HOME$)|MANDIBLE_(?:MANAGED_|SESSION_|TOKEN$|BASE$|TRANSPORT$|CLI_DIR$))/.test(key)) delete env[key as keyof typeof env];
    }
    const result = spawnSync(runtime.env.MANDIBLE_RUNTIME!, [fileURLToPath(import.meta.url), "--isolated-child", ...process.argv.slice(2)], { env, stdio: "inherit" });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  } finally { runtime.close(); }
} else {
  const { openDb, setDb } = await import("../src/db.js");
  const { ClaudeParser } = await import("../src/parsers/claude.js");
  const { CodexParser } = await import("../src/parsers/codex.js");
  const { buildByAppends, expectedHydration, splitFacts } = await import("../test/helpers/append-split.js");
  const root = process.env.MANDIBLE_TEST_RUNTIME_ROOT!;
  const home = process.env.SPLIT_SOURCE_HOME!;
  const modulus = option("modulus", 16), splits = option("splits", 3), maxBytes = option("max-bytes", Infinity);
  let seed = option("seed", 1);
  const random = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const walk = (dir: string): string[] => !fs.existsSync(dir) ? [] : fs.readdirSync(dir, { withFileTypes: true })
    .flatMap(entry => entry.isDirectory() ? walk(path.join(dir, entry.name)) : /\.jsonl(\.zst)?$/.test(entry.name) ? [path.join(dir, entry.name)] : []);
  const fixedCuts = process.argv.includes("--cuts") ? process.argv[process.argv.indexOf("--cuts") + 1].split(",").map(Number) : undefined;
  const only = process.argv.includes("--only") ? process.argv[process.argv.indexOf("--only") + 1] : undefined;
  const sampled = (file: string) => (only ? file.includes(only) : createHash("sha256").update(file).digest().readUInt32BE(0) % modulus === 0) && fs.statSync(file).size <= maxBytes;
  const sources = [
    ...walk(path.join(home, ".claude", "projects")).filter(file => !file.includes(`${path.sep}subagents${path.sep}`)).filter(sampled).map(file => ({ provider: "claude_code" as const, original: file,
      parser: () => new ClaudeParser(), file: path.join(".claude", "projects", path.basename(path.dirname(file)), path.basename(file)) })),
    ...[...walk(path.join(home, ".codex", "sessions")), ...walk(path.join(home, ".codex", "archived_sessions"))].filter(sampled).map(file => ({ provider: "codex" as const, original: file,
      parser: () => new CodexParser(), file: path.join(".codex", "sessions", path.basename(file).replace(/\.zst$/, "")) })),
  ];
  const db = openDb(process.env.MANDIBLE_DB!);
  setDb(db);
  const report = { transcripts: 0, blocks: 0, builds: 0, mismatches: [] as unknown[], failures: [] as unknown[], turnRecurrences: [] as unknown[] };
  let conversation = 0;
  /** The first path at which two values differ, with both values there. */
  const firstDifference = (actual: unknown, expected: unknown, at = ""): { at: string; actual: unknown; expected: unknown } | undefined => {
    if (isDeepStrictEqual(actual, expected)) return undefined;
    if (actual && expected && typeof actual === "object" && typeof expected === "object") {
      for (const key of new Set([...Object.keys(actual), ...Object.keys(expected)])) {
        const found = firstDifference((actual as Record<string, unknown>)[key], (expected as Record<string, unknown>)[key], `${at}.${key}`);
        if (found) return found;
      }
    }
    return { at, actual, expected };
  };
  /** Builds one copy of the transcript under its own conversation and path, then releases the native identity for the next build. */
  const appends: Array<{ resumed: number; ms: number }> = [];
  const build = async (input: (typeof sources)[number] & { session: string; lines: string[] }, cuts: number[]) => {
    const id = `split-${conversation++}`;
    // Decoded facts name their conversation and source version; each build has its own, so compare them under one name.
    try {
      const built = await buildByAppends(db, id, { ...input, file: path.join(root, id, input.file) }, cuts);
      appends.push(...built.appends);
      return JSON.parse(JSON.stringify(splitFacts(built)).replaceAll(id, "conversation").replaceAll(built.version, "version")) as ReturnType<typeof splitFacts>;
    }
    finally { db.prepare("UPDATE conversations SET session_id = '' WHERE id = ?").run(id); }
  };
  const started = Date.now();
  for (const source of sources) {
    const compressed = source.original.endsWith(".zst");
    const text = (compressed ? Buffer.from(Bun.zstdDecompressSync(fs.readFileSync(source.original))) : fs.readFileSync(source.original)).toString("utf8");
    // A compressed transcript is parsed from a plain copy, so the isolated runtime decodes nothing.
    const plain = compressed ? path.join(root, "plain", path.basename(source.file)) : source.original;
    if (compressed) { fs.mkdirSync(path.dirname(plain), { recursive: true }); fs.writeFileSync(plain, text); }
    const lines = text.split(/(?<=\n)/).filter(line => line.endsWith("\n"));
    if (lines.length < 2) continue;
    // Ingestion takes the native session from the parse; a subagent transcript carries its parent's.
    const session = (await source.parser().parse(plain))?.conversation.session_id;
    if (compressed) fs.rmSync(plain);
    if (!session) continue;
    const input = { ...source, session, lines };
    try {
      const reference = await build(input, [lines.length]);
      if (!reference.blocks.length) continue;
      report.transcripts++; report.blocks += reference.blocks.length; report.builds++;
      const hydration = firstDifference(reference.hydrated, reference.blocks.map(block => expectedHydration(block, reference.intents)));
      if (hydration) report.mismatches.push({ file: source.original, cuts: [lines.length], parts: ["hydration"], ...hydration });
      const closed = new Set<string>(); let current: string | undefined;
      for (const block of reference.blocks) {
        const turn = block.metadata.chat_item?.identity.native_turn_id;
        if (!turn || turn === current) continue;
        if (closed.has(turn)) { report.turnRecurrences.push({ file: source.original, position: block.position, turn }); break; }
        if (current) closed.add(current);
        current = turn;
      }
      for (let split = 0; split < splits; split++) {
        const cuts = fixedCuts ? [...fixedCuts] : [...new Set(Array.from({ length: 1 + Math.floor(random() * 3) }, () => 1 + Math.floor(random() * (lines.length - 1))))].sort((a, b) => a - b);
        if (cuts.at(-1) !== lines.length) cuts.push(lines.length);
        const actual = await build(input, cuts);
        report.builds++;
        const parts = (Object.keys(reference) as Array<keyof typeof reference>).filter(part => !isDeepStrictEqual(actual[part], reference[part]));
        if (parts.length) report.mismatches.push({ file: source.original, cuts, parts, ...firstDifference(actual, reference) });
      }
    } catch (error) {
      report.failures.push({ file: source.original, error: error instanceof Error ? error.message : String(error) });
    }
  }
  db.close();
  const quantiles = (values: number[]) => { const sorted = [...values].sort((a, b) => a - b); const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
    return sorted.length ? { p50: at(0.5), p95: at(0.95), max: sorted.at(-1) } : null; };
  const appendCost = { appends: appends.length, resumedBlocks: quantiles(appends.map(append => append.resumed)), ms: quantiles(appends.map(append => append.ms)) };
  console.log(JSON.stringify({ ...report, appendCost, seconds: (Date.now() - started) / 1000, sampled: sources.length, modulus, splits }, null, 2));
  process.exitCode = report.mismatches.length || report.failures.length ? 1 : 0;
}
