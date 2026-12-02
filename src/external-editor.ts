import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { childOutput } from "./child-observation.js";
import { requestGitEnv, parseWorktreePorcelain } from "./request-context.js";
import { EXTERNAL_EDITORS, type ExternalEditor } from "./contracts.js";

export type EditorOpener = (editor: ExternalEditor, filePath: string) => Promise<void>;
export type ExternalEditorOpenResult = { ok: true; path: string } | { ok: false; status: 404 | 409 | 500; reason: string };

export function isExternalEditor(value: string): value is ExternalEditor {
  return (EXTERNAL_EDITORS as readonly string[]).includes(value);
}

/** The stored editor setting; the settings route admits only listed editors. */
export function parseExternalEditor(value: string | null): ExternalEditor {
  if (value === null) return EXTERNAL_EDITORS[0];
  if (!isExternalEditor(value)) throw new Error(`Stored external editor is not a listed editor: ${value}`);
  return value;
}

export const openWithMacApplication: EditorOpener = (editor, filePath) => new Promise((resolve, reject) => {
  const args = editor === EXTERNAL_EDITORS[0] ? [filePath] : ["-a", editor, filePath];
  execFile("open", args, error => error ? reject(error) : resolve());
});

/** Open a file of a branch in the configured editor, from the worktree where that branch is checked out. */
export async function openBranchFileInEditor(input: {
  repoRoot: string;
  branch: string;
  file: string;
  editor: ExternalEditor;
  opener?: EditorOpener;
}): Promise<ExternalEditorOpenResult> {
  let porcelain: string;
  try {
    porcelain = await childOutput("git", ["worktree", "list", "--porcelain"], {
      cwd: input.repoRoot, encoding: "utf-8", timeout: 10000, env: requestGitEnv(), stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    return { ok: false, status: 500, reason: `Unable to list worktrees: ${error instanceof Error ? error.message : String(error)}` };
  }
  const worktree = parseWorktreePorcelain(porcelain).find(entry => entry.branch === `refs/heads/${input.branch}`)?.worktree;
  if (!worktree) return { ok: false, status: 409, reason: `${input.branch} is not checked out in any worktree.` };
  const root = fs.realpathSync(worktree);
  let target: string;
  try {
    target = fs.realpathSync(path.resolve(root, input.file));
  } catch {
    return { ok: false, status: 404, reason: `${input.file} does not exist in the ${input.branch} worktree.` };
  }
  if (!target.startsWith(root + path.sep)) return { ok: false, status: 404, reason: `${input.file} is outside the ${input.branch} worktree.` };
  try {
    await (input.opener ?? openWithMacApplication)(input.editor, target);
  } catch (error) {
    return { ok: false, status: 500, reason: `${input.editor} could not open ${input.file}: ${error instanceof Error ? error.message : String(error)}` };
  }
  return { ok: true, path: target };
}
