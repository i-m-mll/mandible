# Protected-branch guard

A protected branch moves only through an approved Mandible merge or a commit signed with one of the operator's own keys. The Git `reference-transaction` hook in [`hooks/git/reference-transaction`](../hooks/git/reference-transaction) refuses anything else at the moment Git tries to update the ref, from any command: commit, merge, fast-forward, reset, `update-ref`, `branch -f`, push into a local repository, and branch creation or deletion.

## What counts as protected

A branch is protected exactly when its Mandible project lists it. Each project keeps its own set of branch names (`project_protected_branches`); a new project has none, and every registered checkout of the project inherits the set. A checkout's default branch is metadata and protects nothing. Repositories Mandible does not know are never checked.

The operator adds or removes protection from the project's menu in the app, with `mandible project protect|unprotect <project> <branch>...`, or through `GET`/`PUT /api/projects/:ref/protected-branches` (`{"branches": [...], "repository": "<path>"}`). Each change is a signed trust change; see [Approvals and the Touch ID gate](approvals.md). Protecting a branch reads it from the one repository `repository` names: the CLI names the repository of the current directory, and the app the repository the dialog was opened on. The signed change records the branch's anchor, the first commit of its first-parent history, and its tip, and the sheet shows the repository and the short tip. A branch with no commits, or one in a shallow clone, cannot be protected.

`mandible git-guard check <branch>` answers whether `<branch>` is protected in the repository of the current directory, from the projection the hook enforces and without calling the daemon: exit 0 protected, 1 not protected, 2 cannot tell (no projection, a malformed one, or not in a Git repository). Tools that need this answer, such as `commit-linked`, ask it rather than keeping a list of their own. `mandible request target <branch>` answers from the same projection whether `<branch>` is a landing target, protected or the default branch of the repository's main checkout, with the same exit codes; `wt merge` asks it, because work reaches a landing target only through `mandible request merge`. It reports 2 for a projection written before default branches were projected.

## Signer rule

A protected branch may point only at a commit signed by an active `ssh_key` credential of the configured operator: the enrolled approval key, which signs each approved merge and each direct commit (`mandible commit`) after a Touch ID match. Agent users hold none. Enrolling the key and changing which branches are protected are themselves signed actions; see [Approvals and the Touch ID gate](approvals.md).

The rule lives in [`src/protected-branch-signers.ts`](../src/protected-branch-signers.ts), the one implementation shared with the protected-base history audit. The audit has Mandible's record of its merges and direct commits, so a recorded one passes whatever key signed it, while a commit Mandible did not record passes only with an operator `ssh_key`.

## Hook decisions

In the `prepared` state, for each update of a protected `refs/heads/<name>`:

| Update | Decision |
| --- | --- |
| New value equals the current value | allowed (no change) |
| Loose-ref prune by `git pack-refs` (same value already in `packed-refs`) | allowed |
| New tip is a commit signed by an operator key | allowed |
| Fast-forward to a commit the branch's remote-tracking upstream already contains | allowed |
| Deletion of an existing protected branch | refused |
| Anything else | refused |

A refusal names the branch and says that it is protected in this project: merge into it with `mandible request merge`, or, as the operator, commit staged changes with `mandible commit -m <message>`, which signs the commit with the approval key, or lift its protection in the project's menu. For a protected branch with no commits yet, which neither a merge nor `mandible commit` can create, it says only that the operator can lift protection to make the first commit.

The upstream rule lets `git pull --ff-only` and similar syncs bring in collaborators' or hosting-provider merges that the operator did not sign. It applies only to a fast-forward, only to the branch's configured upstream under `refs/remotes/<remote>/`, and only when that remote has a URL. A local process can still forge a remote-tracking ref; the protected-history check of umbrella 0cda998 surfaces such commits when Mandible next reads the branch.

## Projection

The hook never calls the daemon. The production daemon writes two files under `$MANDIBLE_HOME/git-guard/` (default `~/.mandible/git-guard/`) at startup and whenever a project's protected branches, a checkout's registration, project or default branch, the operator identity, or an operator signing credential changes:

- `protected-refs`: a header line; `names<TAB><ref>...` listing every protected ref name; then `<git common dir><TAB>refs/heads/<name>` per protected branch; then `default<TAB><git common dir><TAB>refs/heads/<name>` per repository whose main checkout has a default branch. The hook reads only the protected lines. The Git common directory, with symlinks resolved, identifies a repository, so all of its worktrees match.
- `allowed_signers`: the operator's signing keys in ssh-keygen allowed-signers format.

Both are generated from the projects' protected branches and the user registry (`src/protected-branch-guard.ts`) and are not edited by hand. Preview and copy instances never write them.

## Failure behavior

- No `protected-refs` file: Mandible is not set up and nothing is protected, so the update is allowed.
- An error while checking a protected ref (missing signer list, no registered operator key, `/usr/bin/ssh-keygen` unavailable, repository not resolvable): that update is refused, except that an upstream fast-forward still passes.
- Updates of other refs and of unknown repositories return before any check and never fail.

## Cost

Git runs the hook in every transaction state, and a plain `git fetch` opens one transaction per updated ref. The hook therefore reads small transactions with shell builtins and dismisses non-protected branches using the projection's `names` line, so its cost over an empty hook is well under a millisecond per call. Checking a protected update runs `git` and `ssh-keygen` and takes tens of milliseconds. `mandible git-guard` execs the hook from the launcher (`bin/mandible`) before any runtime starts, so in the `prepared` state the installed route costs three `sh` starts: the dotfiles dispatcher, the launcher and the hook, about 10 ms. The other states exit in the dispatcher.

## Installation and limits

The global hooks directory owned by dotfiles (`~/.config/git/hooks`) runs this guard from its `reference-transaction` dispatcher. Git hooks do not bind a same-user process that overrides `core.hooksPath`, and Git's files backend creates the target of `git branch -m <old> <new>` without a ref transaction, so renaming a branch onto a missing protected name is not seen. The guard stops mistakes; the protected-history check makes bypasses visible.

The same holds for the files the guard reads. A same-user process can rewrite `allowed_signers` or `protected-refs`, or the hook itself, and no local mechanism stops it. What it cannot do is produce the approval key's signature, so a commit it places on a protected branch fails the protected-history check and `git verify-commit` against the approval key. The Touch ID gate proves that a matching finger touched, not what the operator meant to approve; an unexpected Touch ID prompt should be cancelled.
