# Installed commands

The installed release exposes one public command at its manifest's `entrypoints.cli`. On macOS the path is `<Mandible.app>/Contents/Resources/bin/mandible`, for example:

```sh
/Applications/Mandible.app/Contents/Resources/bin/mandible help
```

Native setup and user-owned command wrappers invoke that absolute path. They do not locate a checkout, start an ambient Bun, or invoke internal shell scripts. An installation may be relocated; registrations that store an absolute app path must be explicitly refreshed when the user moves it.

The public command retains the existing CLI grammar, argument boundaries, stdin/stdout/stderr, exit status, inherited claimed identity and local transport selection. It also provides these integration entrypoints:

| Invocation | Contract |
| --- | --- |
| `mandible identity exec -- <command> [args...]` | Scope inherited identity; when there is an agent execution context or one was inherited, export `MANDIBLE_EXECUTION_CONTEXT` plus exact `MANDIBLE_AGENT_REF`, otherwise leave both unset so the command authenticates as a direct call would; then exec outside the installed runtime with the same PID, streams and exit status |
| `mandible settings read` | Settings JSON from `/api/settings` through the CLI local transport and identity |
| `mandible hook pre-tool-use` | Claude PreToolUse JSON on stdin; return a per-call Bash `updatedInput`, preserving permission decisions |
| `mandible hook session-start` | Project the native Claude ID into `CLAUDE_ENV_FILE`, and attach the process and navigation metadata |
| `mandible hook session-end` | End this native Claude session without ending an inherited parent |
| `mandible hook subagent-start` | Register the child and open an optional configured transcript pane |
| `mandible hook subagent-stop` | End the child and write an existing transcript directory’s completion sentinel |
| `mandible hook ingest-nudge` | Claude hook JSON on stdin; best-effort ingestion nudge |
| `mandible hook notification` | Claude notification JSON on stdin |
| `mandible hook statusline` | Claude statusline JSON on stdin; chained statusline output on stdout |
| `mandible hook session-execution claude` | Queue a native Claude execution observation from stdin |
| `mandible hook session-execution codex` | Queue a native Codex execution observation from stdin |
| `mandible hook notices <claude\|codex\|antigravity>` | Provider hook JSON on stdin (Claude and Codex UserPromptSubmit, PostToolUse, Stop, SubagentStop, SessionStart; Antigravity PreInvocation, Stop); print what is owed to this agent in that event's output form and confirm its delivery. At the main agent's turn end it also lists the open items other than rules of the agenda the session holds if `mandible agenda` has not run that turn, and at a SessionStart after a compaction it prints each rule of the session's agenda in full, then one line per other open item; it ignores other SessionStart sources. The forms are in `src/parsers/hook-adapters.ts` |
| `mandible git-guard <phase>` | Git reference-transaction phase argument and transaction stdin; nonzero refuses the update |
| `mandible git-guard check <branch>` | Branch name; exit 0 protected in the current repository's project, 1 not protected, 2 cannot tell |
| `mandible request target <branch>` | Branch name; exit 0 landing target (protected, or the default branch of the repository's main checkout), 1 not, 2 cannot tell |

Generated Claude settings invoke this command with session attribution and any chained statusline in environment assignments. Provider settings unrelated to Mandible remain user-owned. CLI identity scoping remains in the existing CLI implementation; hook inputs retain their provider identity contracts.

Lifecycle exports use the existing Mandible-owned hooks and share their payload identity rules. They complement execution observations, which do not replace process attachment, native ID projection or navigation. Optional Zellij panes invoke the user's `agent-viewer` and `zj-query` tools by name, or explicit `MANDIBLE_AGENT_VIEWER` and `MANDIBLE_ZELLIJ_QUERY` paths. These external terminal adapters are not resolved through a Mandible checkout or personal dotfiles root.

`identity exec` requires the `--` separator so every following token, including options and empty arguments, belongs to the executed command. The process stays the same across dispatch; a caller's PID-based recursion guard remains valid.

A Git hook that dispatches to this command must propagate execution failure. Missing installed code must never be interpreted as permission to update a protected branch. The guard continues to read the daemon's durable protection projection; it does not contact the daemon during Git ref transactions.

## Resource and platform roles

`MANDIBLE_RELEASE_ROOT` explicitly selects the installed release locator and must be absolute. The public command also recognizes its own colocated `release.json`. The release contract validates installed entrypoints and native roles. Missing or incompatible installed resources fail without trying a source checkout or a runtime store. Prebuilt helpers live in `dist/`; instruction rendering loads `cli/command-syntax.cjs` and `cli/instructions-contract.md` directly through the shared resource resolver.

The launcher `bin/mandible` is a POSIX sh script that starts no runtime of its own. It sources `scripts/installed-environment.sh`, which staging generates from the release's native roles with the same function that defines `installedRuntimeEnvironment` in `scripts/installed-release.mjs`, then execs `cli/main.zsh`, or the pinned runtime directly on a compiled module for `hook pre-tool-use`, `hook session-execution` and `hook notices`; `git-guard` and `request target` exec the guard script before either. Each step is an `exec`, which preserves process identity, parentage, standard streams and signal behavior. Launchers that predate the fragment exec the selected release's `scripts/installed-command.mjs`, which forwards to its `bin/mandible`. The bundle includes `cli/main.zsh`, the complete `hooks/` tree and all compiled CLI helpers. System tools such as Git, curl, jq and diff are provided by the qualified macOS platform; no Homebrew or developer runtime is required. Native revision diff invocation is isolated in `src/platform-tools.ts`.

Linux and Windows installers will supply native bootstrap/layout adapters for the same logical command and resource roles. Linux can use the POSIX command implementation. Windows needs a native command launcher and command/tool adapter, including the revision-diff role, before its installed command is enabled. The command grammar, transport and attribution contracts do not change by platform. These adapters are not implemented by the macOS release.

## Projected Cowork client

The app contains `cowork-runtime/`: the generic pinned Bun selector, identity lock, version and hash-verified Bun archives for the host and Linux clients. The materializer projects these assets beside the shell CLI, renderer and instruction/reference resources. It removes obsolete files named by its prior manifest. Runtime extraction and verification receipts stay under the disposable projected cache, not in the app or a developer store. No source SQLite module or host-absolute selector shim is projected.

The projected client serves file-RPC commands in the mounted cache. Commands requiring host-local compiled helpers fail explicitly and must be invoked on the host through its installed public command. Linux archives are preserved for portable clients; including an archive is not evidence of execution qualification for that architecture. Linux execution qualification and Windows packaging remain separate delivery gates.

## Development and proof

Invoking a source checkout's `bin/mandible` without an installed release selection uses that checkout's explicit development runtime and TypeScript helpers. Previews and builds retain their own source workflow. Instruction installation uses only explicit configured destinations; an empty destination list writes no instruction files. Optional integration choices are available in Settings.

After staging an app payload, run:

```sh
scripts/bun-runtime.sh --exec --no-install scripts/prove-installed-commands.mjs /absolute/Mandible.app/Contents/Resources
```

The macOS sandbox proof denies the checkout, dotfiles, developer runtime store, ambient developer tools and external runtime downloads. It exercises CLI grammar, prebuilt SQLite access, native-log inspection and parsed blocks, instruction rendering, generated hook attribution and chained output, execution outbox, guarded Git updates and offline projected-client grammar. It is command evidence; exact signed candidate acceptance remains the production gate.

The focused lifecycle/public-export proof uses the same staged resource root:

```sh
scripts/bun-runtime.sh --exec --no-install scripts/prove-installed-exports.mjs /absolute/Mandible.app/Contents/Resources
```

It runs a real private-socket fixture with isolated ledger state and denies the source repository, dotfiles and developer runtime stores to the invoked product. It checks identity-scoped exec PID/streams/arguments/exits, settings read, native ID projection, process/navigation registration, parent isolation, child lifecycle and optional terminal adapter invocation.

Co-Authored-By: Codex (GPT) <codex@openai.com>

`cli/ledger-client.sh` exposes `mandible_current_agent_ref`, backed by `api_current_agent_ref` in `cli/api.sh`. It prints the canonical exact-agent ref, or no output when exact execution evidence is unavailable. Claude refs include both the enclosing session and executor IDs; ambient Claude session markers alone do not identify the executor.
