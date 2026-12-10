# Approvals and the Touch ID gate

Mandible acts on an operator approval in one of two ways. A signed action takes a signature from the operator's approval key, which the Mac's Secure Enclave produces only after it has matched an enrolled fingerprint. A courtesy action takes one click. The interface labels each one, and the ledger records them differently.

The Touch ID gate covers exactly four things: merges into protected branches through Mandible's merge path, the operator's direct commits to protected branches, changes to the trust set (the approval key and which branches are protected), and the operator's review outcomes (submitting a briefing round, returning a request, and approving a request). Nothing else is gated. An approved request runs whatever command it carries, including one that runs `git update-ref` on a protected branch, and nothing run outside Mandible passes through the gate at all. The protected-branch guard and the base audit can show such changes afterwards; they cannot prevent them.

## Signed actions

These need one Touch ID match each:

- A merge into a protected branch. The approval key signs the merge commit itself, so the protected history is checkable with stock `git verify-commit` against the approval key, and GitHub shows it as Verified if the key is registered there as a Signing key.
- A direct commit to a protected branch with `mandible commit` (see [Committing directly](#committing-directly)). The approval key signs that commit in the same way.
- A change to whom the gate trusts or what it covers: enrolling the approval key, and adding or removing a project's protected branch. A branch is protected exactly when its project lists it; see [Protected-branch guard](protected-branch-guard.md#what-counts-as-protected). Protecting a branch also signs the commit it points at in the repository it is read from, and the sheet names that commit: the history up to it is what the owner protected.
- A review outcome: submitting a briefing round, returning a request, or approving a request that is not a merge. The approval key signs a statement of the submission itself: its round, the outcome, each reviewed document, every comment with its body, every answer with its value, and any frozen change-edit commit. Approving a merge signs the merge commit, which carries the statement's digest in a `Mandible-Review` trailer, so the one touch covers both. See [Signed review submissions](#signed-review-submissions).

Mandible verifies every signature against the enrolled public key before it acts. A yes/no answer from macOS LocalAuthentication is never treated as authorization, because any process running as the operator can produce the same answer.

The approval key is the operator's only signing key; Mandible trusts no key held elsewhere, such as a YubiKey. Buttons name the action ("Approve", "Return", "Submit", "Save"); a signed outcome is shown afterwards as "Signed". With no usable approval key, a signed action is refused before Mandible does any work, and the interface says "Touch ID is not set up" with a link to Settings → Approvals.

One click opens one sheet. Mandible runs one signed action at a time: while a sheet is open, any other signed action is refused at once without a sheet. **Cancel any other Touch ID prompt.**

## Courtesy actions

Every other operator action is a courtesy action. Examples include commenting, drafting and freezing edits, replying to and resolving comment threads, writing standing notes, rejecting a request, approving a briefing-group conversion, and changing unsigned settings. Each action keeps its identity and capability checks. Its evidence records the authenticated caller with `verified: false`.

A courtesy action is never shown as operator-verified: any process running as the operator can perform one through Mandible's local API, the socket, or the CLI. None of these actions lets such a process do anything it could not already do directly. A merge into an unprotected target needs no approval at all; it is neither signed nor a courtesy approval.

## Signed review submissions

Agents act on what the operator submits: they apply approved wording, implement requested fixes, and merge. A submission is the user's word only when its attestation is `signed`. Every projection of a submission carries `attestation`, which Mandible computes on each read by verifying the stored submission, and never reads from a stored flag:

| State | Meaning |
| --- | --- |
| `signed` | The enrolled approval key signed a statement naming exactly this submission of this round, and the stored comments, answers, documents and change edit equal what it names. The result gives the key's fingerprint and the time it was signed. |
| `unattested` | `legacy`: recorded before submissions were signed. `checkpoint`: a freeze of edits, which decides nothing; the return or approval that names its edit commit is signed. |
| `invalid` | The signature, the key's enrollment, the statement's submission or round, or the stored content does not match; `reason` says which. |

`mandible review verify <submission>` prints the signed statement and exits 0 only for `signed`. `mandible briefing show` and `mandible request review show` print the attestation with the submission.

## One-touch merge approval

Pending requests accept selected-text comments and full-file drafts. Freeze edits to review the whole candidate against its protected base. Mandible builds an unsigned edit commit directly on the requester's head and uses it as the second parent of the ordinary signed merge. If you revise your wording again, re-freeze and review the new candidate. Each freeze creates a new immutable review revision and reruns applicable package acceptance.

1. The operator clicks Approve or uses their own terminal (see [Approving from a terminal](#approving-from-a-terminal)). Approval names the shown lifecycle revision and exact review proof, including the identities of submitted comments and directive answers. Mandible refuses stale input before raising the sheet and builds the exact merge commit using the reviewed tree.
2. The Touch ID sheet appears, right after the click or the command and at no other time. It names the branches, the repository and the request's short id.
3. The enclave signs the commit. Cancelling, any refusal from the helper, or leaving the sheet open past 60 seconds leaves the request pending with nothing changed.
4. Mandible writes the signed commit object and the approval evidence, which names that commit. No branch refers to the commit yet.
5. The executor moves the protected branch to that commit by compare-and-swap and runs what follows a merge. During a Mandible update, an approval may be signed and queued before its executor starts. Dispatch waits for the new runtime receipt or for the old daemon to reopen admission after a failed update. It checks the stored signed commit against the current approval key and confirms the reviewed request, base, and custody still match before publishing. A changed request returns for a new approval and names the reason. The operator can withdraw a queued request before dispatch.

Approval certifies the reviewed candidate: the pinned merge of one head commit onto the base, with the Description, verification and issue closures written for that head. A pending merge request's head branch is therefore always at its reviewed head. When the head branch moves or is deleted, Mandible returns the request to its responsible agent, with the old and new head as the cause, before any read or use of it shows it: the approval queue, the request and its review, approval itself, startup, a check every 5 minutes, and `mandible work-unit activate`, which `commit-linked` runs after each commit. The agent supersedes it with `mandible request merge --supersedes <id>` once the branch is ready, or withdraws it. A base-only move leaves the request pending; approval re-pins the candidate onto the new base. A preview instance, which cannot read host Git state, leaves requests as they are.

Re-pinning onto a moved base depends on whether the target is protected when the check runs. Protection belongs to the repository the merge runs in: its checkout's project, whatever project name the request gives, and a request whose name is not that project is refused. Anything may land on an unprotected branch, so there approval requires only that the reviewed base is still in the current base's history; a rewritten base refuses with `base_not_descendant`. On a protected branch, every commit from the reviewed base to the current one must be at or below a commit signed when the branch was protected, or else, at most 32 of them, the approved merge or recorded direct commit of a completed request, carrying its approver's signature.

A request into a protected branch carries the protected-base audit: the commits since the newest approved Mandible merge, or since a commit signed when the branch was protected, whichever is newer, that are not signed by an operator, each with what it is: a recorded Mandible merge without a verified approval, a commit signed by a key the ledger knows or by an unknown key, a commit with an invalid signature, or an unsigned commit. A branch protected before Mandible signed these commits has only the merges. The request shows their counts by kind and lists them on demand. Approval refuses a finding it had not shown, giving the counts. A request into an unprotected branch has no audit.

The same queue holds the approvals of requests that are not merges. Dispatch checks the reviewed command, hook plan, and custody. The durable execution transition precedes the command, so interruption recovery can distinguish a queued approval from a command that may have run. After a restart, an abandoned predecessor publication or an unverifiable receipt returns its queued requests for fresh approval.

The approval dialog follows what the approval helper reports:

| State | Meaning |
| --- | --- |
| Waiting for Touch ID | The sheet is up. Mandible takes no focus; click the sheet if it is behind another window. |
| Cancelled | Nothing was signed or changed. |
| Touch ID unavailable | For example the lid is closed with no Touch ID keyboard. There is no password approval; approval waits until Touch ID is available. |
| Touch ID locked | macOS locked Touch ID after failed matches. Unlocking the Mac with the account password re-enables it. |
| No login session | The helper cannot show a sheet without a logged-in session. |
| Touch ID is not set up | No key is enrolled, the key file is missing, or the enrolled fingerprints changed and the enclave will not use the key again. Enroll in Settings → Approvals. |

## Approving from a terminal

`mandible request approve <request> --revision <n>` is the operator's terminal approval for a request with nothing submitted in its review round. Use the observed revision from `mandible request show <request>`. For a round with operator comments or directive answers, or with frozen edits, capture its exact review using `mandible request review approval <request> > review.json`. Review that receipt with its pinned Git comparison and approve it using `mandible request approve <request> --review review.json`. Mandible refuses an outdated proof and raises a single Touch ID sheet. The command waits for settlement and exits 0 for completion, 1 for refusal or execution failure, and 2 for usage errors. Interrupting it cancels the sheet and leaves the request pending.

`mandible request deliver <branch> --title <text> --message <text> --verification <text> [--caveats <text>]` is the operator's whole delivery of a branch from its checkout: it uses `--issue`, or the open issue with exactly that title, or files one (kind `feature` unless `--kind` says otherwise); activates the work unit; withdraws a pending request for the same branches; submits a request that closes the issue; and approves it with one touch. It ends merged, or with no pending request left and the issue open for a rerun.

Both commands refuse agent and managed sessions before they contact Mandible, and Mandible itself refuses approval from any agent identity, so an agent cannot approve through them. The touch remains the gate: without it nothing is signed.

## Committing directly

`mandible commit -m <message>`, run in a checkout of a protected branch with staged changes, is the operator's `git commit` there. It commits the index onto the branch after one Touch ID match and leaves the checkout on the new tip. Plain `git commit` cannot do this, because the protected-branch guard accepts only commits signed with the approval key.

1. Mandible builds the commit from the index, with the branch tip as its only parent, the message cleaned as `git commit -m` cleans it, and the operator's name and email from Mandible's user record as author and committer.
2. The Touch ID sheet names the direct commit, the repository, the branch, the message's subject and the number of files changed.
3. The approval key signs the commit, and Mandible checks the signature with `git verify-commit` against the enrolled key.
4. The branch moves to the signed commit by compare-and-swap from the tip it was built on. Unstaged and untracked changes are left as they were.

It refuses, with nothing committed and no sheet, when the message breaks the commit subject rule (see `mandible commit-message check` in the [CLI reference](cli-reference.md)), when nothing is staged, when the branch is not protected (plain `git commit` works there), or when the checkout is not on a branch; and with nothing committed after the sheet when the touch is cancelled or the branch or HEAD moved in the meantime. Interrupting the command cancels the sheet. Commit hooks do not run, and nothing that follows a merge, such as approval hooks or a runtime rebuild, runs after it.

A published commit is recorded as a completed `commit` request with its message, pinned change inventory, and resulting commit. The operator opens its changed files from the same Changes view used for merges. Its signature evidence lets the protected-base audit and pending merges recognize the direct commit as recorded protected history. Like `request approve`, the command is for the operator's own terminal.

## What the gate proves, and what it does not

- **It proves a matching finger touched, not what the operator believed they were approving.** An agent running as the operator can raise its own Touch ID sheet. If the operator touches it, the enclave signs whatever that agent asked for. A hardware key would have the same limit. Mandible's sheet appears immediately after the operator clicks Approve, Return or Submit, or runs `mandible request approve`, `mandible request deliver` or `mandible commit`, and at no other time, so **cancel any Touch ID prompt you did not expect.**
- **The name on the sheet proves nothing.** The sheet names the requesting app, "Mandible", and the reason text Mandible supplies. Another program can show a sheet with the same name and text.
- **It does not stop a same-user process that bypasses Mandible.** Everything Mandible owns, and every repository, is writable by the operator's macOS user, and agents run as that user. A process that replaces Mandible's key list, guard files, or code, or moves a branch with plain git and hooks disabled, is not stopped by any local mechanism. The remaining gate is the remote: a push to GitHub needs a physical YubiKey touch, provided no token able to push exists. Forged history is still detectable, because no such process can produce the approval key's signature.
- **The approval key lives and dies with this Mac's enclave.** It cannot be exported or backed up. It does not survive erasing the Mac or moving to a new Mac, and macOS invalidates it when the enrolled fingerprints change. In each case the operator enrolls a new key in Settings. With no usable key to sign the change, the new enrollment is a recorded bootstrap event. Someone who knows the account password can enroll a new fingerprint and then a new key; Settings → Approvals shows a warning for the latest bootstrap that replaced a key, and the record is how the operator sees that it happened.

macOS offers no attestation that a public key is enclave-bound with a fingerprint rule, so trust in the approval key is established at enrollment. Every later change to the key set is either signed by the current approval key or recorded as a bootstrap event.

## Settings

Settings → Approvals shows Touch ID as Enrolled, with a button that copies the approval key's OpenSSH public key (GitHub accepts it as a Signing key), or an Enroll button. A key that is missing or invalidated is not enrolled. Enrolling replaces any enrolled key, which is revoked; merges it signed before its revocation still verify. When the latest enrollment replaced a key without that key's signature (a bootstrap), one line says so. The trust-change history is returned by `GET /api/users/operator/signing-key`.

See also [Protected-branch guard](protected-branch-guard.md) for the Git hook that refuses unsigned updates of protected branches, and [Approvals end to end](guides/request-workflow.mdx) for the request lifecycle.
