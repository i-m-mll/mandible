import { inlineLedgerReader } from "../src/ledger-reads/index.js";
import { REQUEST_COMMAND_REVIEW, REQUEST_MERGE_REVIEW } from "./helpers/request-queue-fixtures.js";
// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  collectRequestMergeReview,
} from "../src/request-change-report.js";
import { RequestQueue } from "../src/request-queue.js";
import { MERGE_CHANGE_MESSAGE } from "./helpers/request-delivery-fixtures.js";
import { setDb } from "../src/db.js";
import { registerRequestRoutes } from "../src/routes/request.js";
import { Router } from "../src/server.js";
import { ClientAuthenticator } from "../src/client-auth/authenticator.js";
import { setupOperator } from "../src/users/store.js";
import {
  createLedgerIssue,
  createLedgerProject,
  createMigratedDb,
  registerWorkRepo,
} from "./helpers/request-queue-fixtures.js";

let tempRoot = "";
let repo = "";

function git(args: string[], cwd = repo): string {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: 15000,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
  });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed:\n${result.stderr}`);
  return result.stdout.trim();
}

function write(file: string, content: string | Buffer): void {
  const target = path.join(repo, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

beforeEach(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mandible-request-report-"));
  repo = path.join(tempRoot, "repo");
  fs.mkdirSync(repo);
  git(["init", "-b", "main"]);
  git(["config", "user.name", "Mandible Test"]);
  git(["config", "user.email", "mandible-test@example.invalid"]);
  git(["config", "commit.gpgsign", "false"]);

  write(".gitattributes", "generated/** linguist-generated\ngenerated/not-generated.ts linguist-generated=false\nvendor/** linguist-vendored linguist-language=JavaScript\n");
  write("src/app.ts", "export const value = 1;\n");
  write("config/settings.json", "{\"enabled\":true}\n");
  write("docs/old.md", "old documentation\n");
  git(["add", "-A"]);
  git(["commit", "-m", "base"]);

  git(["checkout", "-b", "feature/report"]);
  write("src/app.ts", "export const value = 1;\nexport const next = 2;\nexport const last = 3;\n");
  fs.renameSync(path.join(repo, "config/settings.json"), path.join(repo, "config/renamed.json"));
  fs.rmSync(path.join(repo, "docs/old.md"));
  write("generated/client.ts", "export const generated = true;\n");
  write("generated/not-generated.ts", "export const generated = false;\n");
  write("vendor/library.js", "export const vendored = true;\n");
  write("fixtures/sample.json", "{\"fixture\":true}\n");
  write("assets/image.bin", Buffer.from([0, 1, 2, 0, 255]));
  write("assets/widget.zzz", "unknown format\n");
  write("odd name\tline\n.ts", "export const odd = true;\n");
  fs.symlinkSync("src/app.ts", path.join(repo, "app-link"));

  const nested = path.join(tempRoot, "nested");
  fs.mkdirSync(nested);
  git(["init", "-b", "main"], nested);
  git(["config", "user.name", "Mandible Test"], nested);
  git(["config", "user.email", "mandible-test@example.invalid"], nested);
  git(["config", "commit.gpgsign", "false"], nested);
  fs.writeFileSync(path.join(nested, "README.md"), "nested\n");
  git(["add", "README.md"], nested);
  git(["commit", "-m", "nested"], nested);
  const nestedSha = git(["rev-parse", "HEAD"], nested);

  git(["add", "-A"]);
  git(["update-index", "--add", "--cacheinfo", `160000,${nestedSha},deps/module`]);
  git(["commit", "-m", "mixed report fixture\n\nMandible-Issue: d5edbb9"]);
  git(["checkout", "main"]);
  write("unrelated-after-branch.txt", "this belongs only to main\n");
  git(["add", "-A"]);
  git(["commit", "-m", "advance base independently"]);

  fs.mkdirSync(path.join(repo, ".git", "info"), { recursive: true });
  fs.writeFileSync(
    path.join(repo, ".git", "info", "attributes"),
    "assets/image.bin diff\nsrc/app.ts -diff\ngenerated/client.ts linguist-generated=false\n",
  );
  git(["config", "diff.renames", "false"]);
  git(["config", "diff.algorithm", "histogram"]);
  git(["config", "diff.ambient.binary", "true"]);
});

afterEach(() => {
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

async function report() {
  const baseSha = git(["rev-parse", "main"]);
  const headSha = git(["rev-parse", "feature/report"]);
  const mergeBaseSha = git(["merge-base", baseSha, headSha]);
  const result = await collectRequestMergeReview(repo, {
    base_sha: baseSha,
    head_sha: headSha,
    merge_base_sha: mergeBaseSha,
  });
  if (!result.ok) throw result.error;
  if (!result.value.report) throw new Error("Expected a report.");
  return result.value;
}

function ambientGitOverrides(): Record<string, string> {
  const globalAttributes = path.join(tempRoot, "ambient.attributes");
  const globalConfig = path.join(tempRoot, "ambient.gitconfig");
  const xdg = path.join(tempRoot, "xdg");
  fs.mkdirSync(path.join(xdg, "git"), { recursive: true });
  fs.writeFileSync(globalAttributes, "assets/image.bin diff\nsrc/app.ts -diff\n");
  fs.writeFileSync(globalConfig, `[core]\n\tattributesFile = ${globalAttributes}\n[diff]\n\trenames = false\n\talgorithm = patience\n`);
  fs.writeFileSync(path.join(xdg, "git", "attributes"), "*.ts -diff linguist-language=AmbientOverride\n");
  return {
    XDG_CONFIG_HOME: xdg,
    GIT_CONFIG_GLOBAL: globalConfig,
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "diff.renames",
    GIT_CONFIG_VALUE_0: "false",
    GIT_CONFIG_KEY_1: "diff.algorithm",
    GIT_CONFIG_VALUE_1: "histogram",
    GIT_CONFIG_PARAMETERS: "'diff.renames=false' 'diff.algorithm=patience'",
    GIT_DIR: path.join(tempRoot, "ambient-git-dir"),
    GIT_COMMON_DIR: path.join(tempRoot, "ambient-common-dir"),
    GIT_OBJECT_DIRECTORY: path.join(tempRoot, "ambient-objects"),
    GIT_ALTERNATE_OBJECT_DIRECTORIES: path.join(tempRoot, "ambient-alternates"),
    GIT_WORK_TREE: path.join(tempRoot, "ambient-work-tree"),
    GIT_INDEX_FILE: path.join(tempRoot, "ambient-index"),
  };
}

async function withEnvironment<T>(overrides: Record<string, string>, task: () => Promise<T>): Promise<T> {
  const prior = new Map(Object.keys(overrides).map((key) => [key, process.env[key]]));
  Object.assign(process.env, overrides);
  try {
    return await task();
  } finally {
    for (const [key, value] of prior) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

describe("request change reports", () => {
  it("returns a typed collection failure instead of leaking a foreign exception", async () => {
    const captured = (await report()).report!;
    const result = await withEnvironment(
      { PATH: path.join(tempRoot, "no-executables") },
      () => collectRequestMergeReview(repo, captured.comparison),
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("Expected collection failure.");
    expect(result.error.kind).toBe("git_failed");
    expect(result.error.message).toMatch(/Unable to locate the repository object store/);
  });

  it("captures one deterministic pinned review despite every ambient Git override", async () => {
    git(["checkout", "feature/report"]);
    write("zzz-large.txt", "x\n".repeat(60_000));
    git(["add", "zzz-large.txt"]);
    git(["commit", "-m", "add large review fixture\n\nMandible-Issue: d5edbb9"]);
    git(["checkout", "main"]);
    const baseline = await report();
    const captured = baseline.report!;
    const hostile = await withEnvironment(
      ambientGitOverrides(),
      () => collectRequestMergeReview(repo, captured.comparison),
    );
    if (!hostile.ok) throw hostile.error;
    expect(JSON.stringify(hostile.value)).toBe(JSON.stringify(baseline));
    expect(captured.files.map((file) => file.new_path ?? file.old_path)).not.toContain("unrelated-after-branch.txt");
    expect(captured.totals.files).toBe(captured.files.length);
    expect(captured.totals.additions).toBe(
      captured.files.reduce((sum, file) => sum + (file.additions ?? 0), 0),
    );
    expect(captured.totals.deletions).toBe(
      captured.files.reduce((sum, file) => sum + (file.deletions ?? 0), 0),
    );

    expect(captured.files.find((file) => file.new_path === "config/renamed.json")).toMatchObject({
      old_path: "config/settings.json",
      change_kind: "renamed",
      language: "JSON",
      file_role: "configuration",
    });
    expect(captured.files.find((file) => file.new_path === "generated/client.ts")).toMatchObject({
      generated: true,
      vendor: false,
      language: "TypeScript",
      file_role: "implementation",
    });
    expect(captured.files.find((file) => file.new_path === "generated/not-generated.ts")?.generated)
      .toBe(false);
    expect(captured.files.find((file) => file.new_path === "vendor/library.js")).toMatchObject({
      generated: false,
      vendor: true,
      language: "JavaScript",
    });
    expect(captured.files.find((file) => file.new_path === "fixtures/sample.json")?.file_role)
      .toBe("fixtures_data");
    expect(captured.files.find((file) => file.new_path === "assets/widget.zzz")?.language)
      .toBe("Unknown");
    expect(captured.files.find((file) => file.new_path === "odd name\tline\n.ts")?.language)
      .toBe("TypeScript");
    expect(captured.files.find((file) => file.new_path === "assets/image.bin")).toMatchObject({
      additions: null,
      deletions: null,
      bytes_before: null,
      bytes_after: 5,
      file_type_after: "blob",
    });
    expect(captured.files.find((file) => file.new_path === "app-link")).toMatchObject({
      file_type_before: "absent",
      file_type_after: "symlink",
    });
    expect(captured.files.find((file) => file.new_path === "deps/module")).toMatchObject({
      file_type_before: "absent",
      file_type_after: "gitlink",
      additions: null,
      deletions: null,
      bytes_before: null,
      bytes_after: null,
    });
  });

  it("classifies template formats and pinned extensionless scripts without relying on source directories", async () => {
    git(["checkout", "main"]);
    write("deleted-program", "#!/usr/bin/python3\nprint('delete')\n");
    write("old-program", "#!/bin/bash\necho rename\n");
    git(["add", "-A"]); git(["commit", "-m", "script base"]);
    git(["checkout", "feature/report"]);
    git(["merge", "main", "--no-edit"]);
    fs.rmSync(path.join(repo, "deleted-program"));
    fs.renameSync(path.join(repo, "old-program"), path.join(repo, "renamed-program"));
    const cases: Array<[string, string, string, string]> = [
      ["service.py", "print('root')\n", "Python", "implementation"],
      ["arbitrary/code.ts", "export const code = 1;\n", "TypeScript", "implementation"],
      [".codex/hooks.json.template", "{}\n", "JSON", "configuration"],
      [".config/claude/settings.json.template", "{}\n", "JSON", "configuration"],
      ["mystery.zzz.template", "unknown\n", "Unknown", "other"],
      ["bin/compile-provider-settings", "#!/usr/bin/env -S python3 -u\nprint('script')\n", "Python", "implementation"],
      ["bin/direct", "#!/bin/zsh\necho direct\n", "Shell", "implementation"],
      ["bin/quoted", '#!/usr/bin/env -S "node --no-warnings"\nconsole.log(1)\n', "JavaScript", "implementation"],
      ["bin/with-env", "#!/usr/bin/env -i MODE=test python3\nprint('env')\n", "Python", "implementation"],
      ["bin/missing", "#!/usr/bin/env unknown-interpreter\nunknown\n", "Unknown", "other"],
      ["bin/executable", "echo no shebang\n", "Unknown", "other"],
      ["src/opaque.zzz", "unknown\n", "Unknown", "other"],
      ["packages/opaque", "unknown\n", "Unknown", "other"],
      ["fixtures/tests/manual.json.template", "{}\n", "JSON", "fixtures_data"],
      ["tests/docs/script", "#!/bin/sh\necho test\n", "Shell", "tests"],
      ["docs/config/script", "#!/bin/sh\necho docs\n", "Shell", "documentation"],
      ["config/program", "#!/bin/sh\necho config\n", "Shell", "configuration"],
      ["attr-language", "opaque\n", "Python", "implementation"],
      ["attr-unknown", "opaque\n", "Mystery", "other"],
      ["attr-priority", "#!/bin/sh\necho override\n", "Ruby", "implementation"],
      ["large-program", "#!/usr/bin/env python3\n" + "#padding\n".repeat(40000), "Python", "implementation"],
      ["binary-program", "\0#!/bin/sh\n", "Unknown", "other"],
    ];
    for (const [name, content] of cases) write(name, content);
    fs.chmodSync(path.join(repo, "bin/executable"), 0o755);
    fs.appendFileSync(path.join(repo, ".gitattributes"), "attr-language linguist-language=Python\nattr-unknown linguist-language=Mystery\nattr-priority linguist-language=Ruby\n");
    fs.symlinkSync("#!/usr/bin/python3", path.join(repo, "script-link"));
    git(["add", "-A"]); git(["commit", "-m", "classifier fixture"]);
    const baseline = (await report()).report!;
    for (const [name, , language, file_role] of cases) {
      expect(baseline.files.find(file => file.new_path === name), name).toMatchObject({ language, file_role, generated: false });
    }
    expect(baseline.files.find(file => file.old_path === "deleted-program")).toMatchObject({ new_path: null, language: "Python", file_role: "implementation" });
    expect(baseline.files.find(file => file.new_path === "renamed-program")).toMatchObject({ change_kind: "renamed", language: "Shell", file_role: "implementation" });
    expect(baseline.files.find(file => file.new_path === "script-link")).toMatchObject({ file_type_after: "symlink", language: "Unknown", file_role: "other" });
    expect(baseline).toMatchObject({ classifier_version: "mandible-request-change-classifier@2", rules_version: "mandible-request-change-rules@2" });
    for (const [name] of cases) write(name, "#!/unknown\nworking tree changed\n");
    expect((await report()).report).toEqual(baseline);
  });

  it("keeps captured reports and their headline counts immutable while prose remains editable", async () => {
    const captured = { ...(await report()).report!,
      classifier_version: "mandible-request-change-classifier@1" as const, rules_version: "mandible-request-change-rules@1" as const };
    const originalBytes = JSON.stringify(captured);
    const db = createMigratedDb();
    const queue = new RequestQueue({ db, backgroundMaintenance: false });
    try {
      const request = (await queue.submit({ ...REQUEST_MERGE_REVIEW,
        type: "merge",
        command: "echo reviewed",
        title: "Reviewed candidate",
        cwd: repo,
        base_branch: "main",
        head_branch: "feature/report",
        merge_head_sha: captured.comparison.head_sha,
        change_report: captured,
        files_changed: captured.totals.files,
        additions: captured.totals.additions,
        deletions: captured.totals.deletions,
      }));
      const revised = (await queue.update(request.id, { title: "Edited prose" }));
      expect(revised.change_report).toEqual(captured);
      expect(JSON.stringify(revised.change_report)).toBe(originalBytes);
      await expect((async () => (await queue.update(request.id, { additions: captured.totals.additions + 1 }))())).rejects
        .toThrow(/immutable/);
      expect(() => db.prepare("UPDATE requests SET change_report_json = NULL WHERE id = ?").run(request.id))
        .toThrow(/immutable/);
      expect(() => db.prepare("UPDATE requests SET files_changed = files_changed + 1 WHERE id = ?").run(request.id))
        .toThrow(/immutable/);
      await expect((async () => (await queue.submit({ ...REQUEST_COMMAND_REVIEW,
        type: "config-change",
        command: "echo invalid",
        title: "Non-merge report",
        change_report: captured,
      }))())).rejects.toThrow(/only to merge requests/);
    } finally {
      (await queue.dispose());
      db.close();
    }
  });

  /** The real authenticated submission route with committed delivery custody for feature/report. */
  function authenticatedRoute() {
    const db = createMigratedDb();
    setDb(db);
    const operator = setupOperator(db, { slug: "report-route", display_name: "Report Route" });
    const secretsDir = path.join(tempRoot, "secrets");
    const authenticator = new ClientAuthenticator(db, { secretsDir });
    const { token, credential } = authenticator.mintApiToken(operator.id);
    const project = createLedgerProject(db, repo);
    registerWorkRepo(db, repo);
    const issue = createLedgerIssue(db, project.project.id, "d5edbb9", "Request report");
    db.prepare(`INSERT INTO work_units
      (id, issue_id, repo_id, branch, kind, state, created_at, activated_at,
       ledger_issue_id, owner_user_id, responsibility_session_id, custody_generation)
      VALUES (?, 'd5edbb9', ?, 'feature/report', 'solo', 'committed', 1, 1, ?, ?, ?, 1)`)
      .run(crypto.randomUUID(), project.project.project_key, issue.id, operator.id, null);
    const queue = new RequestQueue({ db, backgroundMaintenance: false, broadcast: () => {} });
    const router = new Router({ clientAuth: authenticator });
    registerRequestRoutes(router, queue, inlineLedgerReader(() => queue.db));
    const submit = (body: Record<string, unknown>) => router.invoke({
      method: "POST",
      url: "/api/requests",
      body: {
        type: "merge",
        command: "mandible auth merge feature/report --into main",
        title: "Capture report",
        cwd: repo,
        repo: project.project.project_key,
        base_branch: "main",
        head_branch: "feature/report",
        issue_references: ["d5edbb9"],
        ...body,
      },
      credential: token,
      transport: "http",
    });
    return { db, queue, router, token, project, submit };
  }

  it("refuses merge requests and supersessions without a change message or verification, or with a spec (issues 4720024, 8ae6b5f)", async () => {
    const { db, queue, router, token, submit } = authenticatedRoute();
    try {
      const { verification: _verification, ...withoutVerification } = MERGE_CHANGE_MESSAGE;
      for (const [body, missing] of [
        [{}, "--message <text> or --message-file <file>"],
        [{ commit_message: MERGE_CHANGE_MESSAGE.commit_message }, "--verification <text>"],
        [withoutVerification, "--verification <text>"],
      ] as const) {
        const refused = await submit(body);
        expect(refused.status).toBe(400);
        expect(refused.body).toMatchObject({ code: "change_message_required" });
        expect(String((refused.body as { error: string }).error)).toContain(missing);
      }
      const withSpec = await submit({ ...MERGE_CHANGE_MESSAGE, spec_content: "Intent" });
      expect(withSpec.status).toBe(400);
      expect(String((withSpec.body as { error: string }).error)).toContain("spec_content");
      expect((await queue.listActive())).toHaveLength(0);

      const accepted = await submit(MERGE_CHANGE_MESSAGE);
      expect(accepted.status, JSON.stringify(accepted.body)).toBe(201);
      const refusedSuccessor = await submit({
        supersedes_request_id: (accepted.body as { request_id: string }).request_id,
        expected_revision: 1,
        expected_custody_generation: 1,
      });
      expect(refusedSuccessor.status).toBe(400);
      expect(refusedSuccessor.body).toMatchObject({ code: "change_message_required" });

      const demoted = await router.invoke({
        method: "PUT",
        url: `/api/requests/${(accepted.body as { request_id: string }).request_id}`,
        body: { verification: null, expected_revision: 1, expected_custody_generation: 1 },
        credential: token,
        transport: "http",
      });
      expect(demoted.status, JSON.stringify(demoted.body)).toBe(400);

      const revisedSpec = await router.invoke({
        method: "PUT",
        url: `/api/requests/${(accepted.body as { request_id: string }).request_id}`,
        body: { spec_content: "Intent", expected_revision: 1, expected_custody_generation: 1 },
        credential: token,
        transport: "http",
      });
      expect(revisedSpec.status).toBe(400);
      expect(String((revisedSpec.body as { error: string }).error)).toContain("spec_content");
    } finally {
      (await queue.dispose());
      db.close();
    }
  });

  it("names a narrative change directive that shows no change, at check and at submission", async () => {
    const { db, queue, router, token, project, submit } = authenticatedRoute();
    try {
      const unchanged = ':::change{path="src/app.ts"}\nexport const value = 1;\n:::';
      const narrative = (quote: string) => `Why.\n\n${quote}\n`;
      const problem = 'Narrative line 3, :::change{path="src/app.ts"}: its quote covers no changed line.';
      const check = await router.invoke({ method: "POST", url: "/api/requests/check", credential: token, transport: "http", body: {
        repo: project.project.project_key, base_branch: "main", head_branch: "feature/report", cwd: repo, narrative: narrative(unchanged),
      } });
      expect(check.status, JSON.stringify(check.body)).toBe(200);
      expect(check.body).toMatchObject({ narrative_problems: [problem] });
      const refused = await submit({ ...MERGE_CHANGE_MESSAGE, narrative: narrative(unchanged) });
      expect(refused.status).toBe(400);
      expect(refused.body).toMatchObject({ code: "narrative_change_unresolved", narrative_problems: [problem] });
      expect((await queue.listActive())).toHaveLength(0);
      const accepted = await submit({ ...MERGE_CHANGE_MESSAGE,
        narrative: narrative(':::change{path="src/app.ts"}\nexport const next = 2;\n:::') });
      expect(accepted.status, JSON.stringify(accepted.body)).toBe(201);
    } finally {
      (await queue.dispose());
      db.close();
    }
  });


  it("stores a protected-root stash action on the request and reads it back", async () => {
    const { db, queue, router, token, submit } = authenticatedRoute();
    try {
      const stash = "0123456789abcdef0123456789abcdef01234567";
      const accepted = await submit({
        ...MERGE_CHANGE_MESSAGE,
        protected_root_dirty_action: {
          policy: "stash", action: "stashed", branch: null, worktree: null, stash,
          files: [{ status: " M", path: "notes.md" }, { status: "??", path: "scratch.txt" }],
          message: `Protected-root changes were preserved in stash ${stash} before request submission.`,
        },
      });
      expect(accepted.status, JSON.stringify(accepted.body)).toBe(201);
      const id = (accepted.body as { request_id: string }).request_id;
      const detail = await router.invoke({
        method: "GET", url: `/api/requests/${id}`, credential: token, transport: "http",
      });
      expect((detail.body as { protected_root_dirty_action: unknown }).protected_root_dirty_action).toEqual({
        policy: "stash", action: "stashed", branch: null, worktree: null, stash,
        files: [{ status: " M", path: "notes.md" }, { status: "??", path: "scratch.txt" }],
        message: `Protected-root changes were preserved in stash ${stash} before request submission.`,
      });
      const listed = await router.invoke({ method: "GET", url: "/api/requests/queue", credential: token, transport: "http" });
      expect((listed.body as { requests: Array<{ id: string; protected_root_dirty_action: { stash: string } | null }> })
        .requests.find((row) => row.id === id)?.protected_root_dirty_action?.stash).toBe(stash);
    } finally {
      (await queue.dispose());
      db.close();
    }
  });

  it("retains a full immutable review after a replacement and object pruning", async () => {
    const { db, queue, router, token, project } = authenticatedRoute();

    try {
      git(["checkout", "feature/report"]);
      const count = 360;
      const text = "line included in the old review\n".repeat(16);
      for (let index = 0; index < count; index++) write(`bulk/file-${index}.txt`, text);
      git(["add", "-A"]);
      git(["commit", "-m", "Add complete inventory fixture\n\nMandible-Issue: d5edbb9"]);
      git(["checkout", "main"]);

      const response = await withEnvironment(ambientGitOverrides(), () => router.invoke({
        method: "POST",
        url: "/api/requests",
        body: {
          ...MERGE_CHANGE_MESSAGE,
          type: "merge",
          command: "mandible auth merge feature/report --into main",
          title: "Capture report",
          cwd: repo,
          repo: project.project.project_key,
          base_branch: "main",
          head_branch: "feature/report",
          issue_references: ["d5edbb9"],
          diff_summary: "caller supplied content that must never be stored",
          files_changed: 999,
          additions: 999,
          deletions: 999,
        },
        credential: token,
        transport: "http",
      }));
      expect(response.status, JSON.stringify(response.body)).toBe(201);
      const body = response.body as { request_id: string; files_changed: number; additions: number; deletions: number };
      expect(body.files_changed).not.toBe(999);
      const request = (await queue.getRequest(body.request_id));
      expect(request?.diff_summary).toBeNull();
      const files = request?.change_report?.files ?? [];
      expect(files.filter(file => file.new_path?.startsWith("bulk/"))).toHaveLength(count);
      const index = files.findIndex(file => file.new_path === "bulk/file-359.txt");
      expect(files[index]?.new_object).toMatchObject({ mode: "100644", oid: git(["rev-parse", "feature/report:bulk/file-359.txt"]) });
      expect(request?.change_report?.totals).toMatchObject({
        files: body.files_changed,
        additions: body.additions,
        deletions: body.deletions,
      });
      expect(request?.merge_head_sha).toBe(request?.change_report?.comparison.head_sha);

      const revised = (await queue.update(body.request_id, { title: "Prose only" }));
      expect(revised.change_report).toEqual(request?.change_report);
      const firstReport = revised.change_report;

      git(["checkout", "feature/report"]);
      git(["reset", "--hard", "main"]);
      write("src/superseding.ts", "export const replacement = true;\n");
      git(["add", "src/superseding.ts"]);
      git(["commit", "-m", "extend candidate\n\nMandible-Issue: d5edbb9"]);
      git(["checkout", "main"]);

      const replacementResponse = await router.invoke({
        method: "POST",
        url: "/api/requests",
        body: {
          ...MERGE_CHANGE_MESSAGE,
          type: "merge",
          command: "mandible auth merge feature/report --into main",
          title: "Capture replacement report",
          cwd: repo,
          repo: project.project.project_key,
          base_branch: "main",
          head_branch: "feature/report",
          issue_references: ["d5edbb9"],
          supersedes_request_id: body.request_id,
          expected_revision: 2,
          expected_custody_generation: 1,
          files_changed: 999,
          additions: 999,
          deletions: 999,
        },
        credential: token,
        transport: "http",
      });
      expect(replacementResponse.status, JSON.stringify(replacementResponse.body)).toBe(201);
      const replacementId = (replacementResponse.body as { request_id: string }).request_id;
      const replacement = (await queue.getRequest(replacementId));
      expect(replacement?.change_report?.comparison.head_sha).not.toBe(firstReport?.comparison.head_sha);
      expect(replacement?.change_report?.files.some((file) => file.new_path === "src/superseding.ts")).toBe(true);
      expect((await queue.getRequest(body.request_id))).toMatchObject({
        status: "superseded",
        change_report: firstReport,
      });
      git(["update-ref", "-d", `refs/mandible/request-candidates/${body.request_id}`]);
      git(["reflog", "expire", "--expire=now", "--all"]);
      git(["gc", "--prune=now"]);
      const historical = await router.invoke({
        method: "GET", url: `/api/requests/${body.request_id}/files/${index}`, credential: token, transport: "http",
      });
      expect(historical.status, JSON.stringify(historical.body)).toBe(200);
      expect(historical.body).toMatchObject({
        kind: "text",
        before: { contents: "" },
        after: { name: "bulk/file-359.txt", contents: text },
      });
    } finally {
      (await queue.dispose());
      db.close();
    }
  });
});
