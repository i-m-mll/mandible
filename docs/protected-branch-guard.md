# Protected-branch guard

A protected branch moves only through an approved Mandible merge or a commit signed with one of the operator's own keys. The Git `reference-transaction` hook in [`hooks/git/reference-transaction`](../hooks/git/reference-transaction) refuses anything else at the moment Git tries to update the ref, from any command: commit, merge, fast-forward, reset, `update-ref`, `branch -f`, push into a local repository, and branch creation or deletion.

## What counts as protected

A protection is a signed pair: a branch name and an anchor, the first commit of that branch's first-parent history when the operator protected it. A branch with that name, in any repository on the machine, is protected when the history of its current value contains the anchor. Nothing else is read: not the checkout registry, not which project a checkout is filed under, not a request's `repo` or `execution_mode`, and not where the repository is on disk. A worktree, a second clone, a fresh clone and a repository moved to a new path are protected without being registered, and a branch of the same name in an unrelated repository is not.

Any local repository whose branch contains the anchor is protected, including a locally hosted upstream or a template kept with its history: commits to that branch there need the approval signature, or the protection is lifted for every copy. A branch with no commits has no history to anchor and is not protected. The branch's value is read from exactly `refs/heads/<name>`, never from a tag or other ref Git would resolve the name to.

Whether the anchor is in a branch's history is a fact about the commits. Every check that decides it, reads an anchor or a tip, or walks a protected branch's history for the base audit runs Git with `GIT_NO_REPLACE_OBJECTS=1`, `GIT_GRAFT_FILE=/dev/null`, an empty `GIT_SHALLOW_FILE` and `GIT_NO_LAZY_FETCH=1`, so replace objects, grafts and a shallow file (including `git fetch --depth=1` in a full clone, and files the caller names in its environment) change nothing, and a missing commit is never fetched. `git merge-base --is-ancestor` has three answers: yes, no, and "the walk met a commit this repository does not hold". A no is believed only when Git gives it again with the commit-graph off.

The daemon's answer for a branch of one repository (`branchCoverage`) is **protected**, **not confirmed** or **unprotected**. It is not confirmed, when not protected, if the repository cannot be read or Git fails or times out; if the walk met a missing commit; if no anchor is present and the repository is shallow; or if the repository is a registered checkout (or a worktree of one) of a project that lists the branch, with or without an anchor. A merge treats not confirmed as protected: it waits for approval and gets the base audit. The listing is the only place the registry enters, and it can only add gating.

The hook reads no registry, so it refuses an update when the repository cannot be read or the walk meets a missing commit. When the repository holds none of the name's anchors it lets the update through, shallow or not, since it cannot tell a truncated copy of a protected repository from any shallow clone that has a branch of that name; `git-guard check` answers 2 there when the repository is shallow. With `core.ignorecase` set, as on the default macOS volume, an update of a ref whose name differs from a protected one only by case (`refs/heads/MAIN`, `refs/HEADS/main`) is the same file and is checked as the protected ref.

Each project lists the branch names it protects (`project_protected_branches`, one row per name and anchor); a new project lists none. A checkout's default branch is metadata and protects nothing. A listed branch can be **listed but not in effect in this repository**: its history there contains none of the name's anchors, because the protection predates anchors and the upgrade could not read the branch in a registered checkout (it was shallow, unreadable or absent), or because the branch was rewritten from a new root. In a registered checkout of the listing project, merges into it stay gated. The projects view reads each branch's state from `GET /api/repos/:id/protection`, which answers for the branches whose name some rule uses: a protected branch's row carries a protected mark, and a branch whose protection is not confirmed shows the Problem "Not in effect" with the Protect Branch command on its row. The Protected Branches dialog shows the same notice for the same state, and shows it without the command on a listed branch that none of the project's registered checkouts holds.

The operator adds or removes protection from the project's menu in the app, with `mandible project protect|unprotect <project> <branch>...`, or through `GET`/`PUT /api/projects/:ref/protected-branches` (`{"branches": [...], "repository": "<path>"}`; `GET` also returns `unheld`, the listed branches no registered checkout of the project holds, and with `?repository=<path>`, `not_in_effect`, the listed branches with commits there that are not protected there). Each change is a signed trust change, and either adds or removes: a `PUT` that does both is refused, and so is a repository path with a control character; see [Approvals and the Touch ID gate](approvals.md). Protecting a branch reads it from the one repository `repository` names: the CLI names the repository of the current directory, and the app the repository the dialog was opened on. The signed change records the branch's anchor and its tip, and the sheet shows the repository and the short tip. The anchor is read with grafts, replace objects, a shallow file and the commit-graph off. A branch with no commits, or one whose history the repository does not hold in full, cannot be protected.

Protect Branch makes a branch protected in the named repository. When it already is, nothing is signed and the recorded tip stays as it was; the CLI says it is already protected and exits 0. Otherwise one signed change records this repository's anchor and tip, whether or not the project already lists the name. Anchors recorded earlier for the name stay, so older copies keep their protection; rows for the name with no anchor are removed. Unprotecting a branch removes every row for the name.

`mandible git-guard check <branch>` answers whether `<branch>` is protected in the repository of the current directory, with the hook's test and projection and without calling the daemon: exit 0 protected, 1 not protected, 2 cannot tell (no projection, a malformed one, not in a Git repository, a repository that cannot be read or whose walk meets a missing commit, or a shallow repository that holds no anchor). Tools that need this answer, such as `commit-linked`, ask it rather than keeping a list of their own. `mandible request target <branch>` answers from the same projection whether `<branch>` is a landing target, protected or the default branch of the repository's main checkout, with the same exit codes; `wt merge` asks it, because work reaches a landing target only through `mandible request merge`. It reports 2 for a projection written before default branches were projected.

## Signer rule

A protected branch may point only at a commit signed by an active `ssh_key` credential of the configured operator: the enrolled approval key, which signs each approved merge and each direct commit (`mandible commit`) after a Touch ID match. Agent users hold none. Enrolling the key and changing which branches are protected are themselves signed actions; see [Approvals and the Touch ID gate](approvals.md).

The rule lives in [`src/protected-branch-signers.ts`](../src/protected-branch-signers.ts), the one implementation shared with the protected-base history audit. The audit has Mandible's record of its merges and direct commits, so a recorded one passes whatever key signed it, while a commit Mandible did not record passes only with an operator `ssh_key`.

## Hook decisions

In the `prepared` state, for each update of a `refs/heads/<name>` that is protected (tested on the ref's current value, or on its new value when it does not exist yet):

| Update | Decision |
| --- | --- |
| New value equals the current value | allowed (no change) |
| Loose-ref prune by `git pack-refs` (same value already in `packed-refs`) | allowed |
| Creation at a commit that a remote-tracking ref (`refs/remotes/<remote>/*` of a remote with a URL) already contains, now or as the same transaction sets it | allowed |
| New tip is a commit signed by an operator key | allowed |
| Fast-forward to a commit the branch's remote-tracking upstream already contains | allowed |
| Deletion of an existing protected branch | refused |
| Anything else | refused |

A refusal names the branch and says that it is protected: merge into it with `mandible request merge`, or, as the operator, commit staged changes with `mandible commit -m <message>`, which signs the commit with the approval key, or lift its protection in the project's menu.

The creation rule lets `git clone`, `git worktree add` and `git checkout -b <b> origin/<b>` make a protected branch from the remote's history, whoever signed it. Resetting a protected branch to an orphan history, and deleting it and recreating it at a commit no remote-tracking ref holds, are refused. Bare and mirror clones, and fetches into them, write `refs/heads/*` straight from the remote and are refused, as a push into a local repository is.

The upstream rule lets `git pull --ff-only` and similar syncs bring in collaborators' or hosting-provider merges that the operator did not sign. It applies only to a fast-forward, only to the branch's configured upstream under `refs/remotes/<remote>/`, and only when that remote has a URL. A local process can still forge a remote-tracking ref; the protected-history check of umbrella 0cda998 surfaces such commits when Mandible next reads the branch. The same holds for the creation rule: in a repository that has no `<b>` yet, a process can point `refs/remotes/<r>/<b>` at a rogue commit and create protected `<b>` from it. It cannot move a protected branch that exists this way. The rogue commits are above the signed tip and unsigned, so the base audit of every merge request into that branch lists them, and the branch is still gated.

## Projection

The hook never calls the daemon. The production daemon writes two files under `$MANDIBLE_HOME/git-guard/` (default `~/.mandible/git-guard/`) at startup and whenever the protection rules, a checkout's registration or default branch, the operator identity, or an operator signing credential changes:

- `protected-refs`: a header line; `names<TAB><ref>...` listing every protected ref name; `folded<TAB><pattern> <ref>...` giving each name a shell pattern that matches it in any ASCII case; then `<anchor><TAB>refs/heads/<name>` per protection rule; then `default<TAB><git common dir><TAB>refs/heads/<name>` per repository whose main checkout has a default branch. The hook reads as rules only lines whose first field is a full object id (40 or 64 hex digits). For an update of a ref whose name is listed, one `git cat-file` start tells which of that name's anchors the repository has; when one is present, `git for-each-ref` reads the ref's value and `git merge-base --is-ancestor` tests each anchor present. A name that matches only a folded pattern costs one `git config` start to read `core.ignorecase`. The default lines key a repository by its Git common directory, with symlinks resolved, so all of its worktrees match. A projection from an older guard (header `v3` or older) is refused for protected names and answered 2 by `check` and `target`; restarting Mandible rewrites it.
- `allowed_signers`: the operator's signing keys in ssh-keygen allowed-signers format.

Both are generated from the protection rules, the checkout registry's default branches and the user registry (`src/protected-branch-guard.ts`) and are not edited by hand. Preview and copy instances never write them.

## Failure behavior

- No `protected-refs` file: Mandible is not set up and nothing is protected, so the update is allowed.
- An error while checking a protected ref (missing signer list, no registered operator key, `/usr/bin/ssh-keygen` unavailable, repository not readable, a walk that meets a missing commit): that update is refused, except that an upstream fast-forward still passes.
- Updates of refs whose name no rule uses return before any check and never fail. A same-named branch whose history lacks every anchor passes after one `git` start.

## Cost

Git runs the hook in every transaction state, and a plain `git fetch` opens one transaction per updated ref. The hook therefore reads small transactions with shell builtins and dismisses branches whose name no rule uses with the projection's `names` line, so its cost over an empty hook is well under a millisecond per call. A same-named branch in an unrelated repository costs one `git` start, about 1 ms over the name check (15.0 ms against 14.0 ms per transaction, measured). Checking a protected update adds one `git for-each-ref` start and the ancestry test, 0 to 12 ms, to `git` and `ssh-keygen` calls that take tens of milliseconds. `mandible git-guard` execs the hook from the launcher (`bin/mandible`) before any runtime starts, so in the `prepared` state the installed route costs three `sh` starts: the dotfiles dispatcher, the launcher and the hook, about 10 ms. The other states exit in the dispatcher.

## Installation and limits

The global hooks directory owned by dotfiles (`~/.config/git/hooks`) runs this guard from its `reference-transaction` dispatcher. Git hooks do not bind a same-user process that overrides `core.hooksPath`, and Git's files backend creates the target of `git branch -m <old> <new>` without a ref transaction, so renaming a branch onto a missing protected name is not seen. The guard stops mistakes; the protected-history check makes bypasses visible.

A process that writes a repository's files so that a branch no longer has the protected history, and removes that history, has made a different repository. If it is a registered checkout of the project that lists the branch, merges into the branch stay gated and the branch shows "Not in effect"; an unregistered copy is unprotected. In a truncated copy that lacks the anchor the hook does not refuse direct commits, and merge requests into it are gated. `git init` followed by `git pull <path-or-url> <branch>` into a protected branch is refused when the upstream's tip is not operator-signed, because no remote has a URL; bare and mirror clones are refused for the same reason.

The same holds for the files the guard reads. A same-user process can rewrite `allowed_signers` or `protected-refs`, or the hook itself, and no local mechanism stops it. What it cannot do is produce the approval key's signature, so a commit it places on a protected branch fails the protected-history check and `git verify-commit` against the approval key. The Touch ID gate proves that a matching finger touched, not what the operator meant to approve; an unexpected Touch ID prompt should be cancelled.
