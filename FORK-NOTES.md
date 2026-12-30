# Fura fork notes

Behaviour this fork (`fulara/oh-my-pi`, branch `fork-stuff`) carries on top of upstream
`can1357/oh-my-pi`. Upstream `CHANGELOG.md` files stay byte-identical to upstream so
rebases never conflict there; record fork changes here instead.

Add a bullet to the package section when a fork commit changes behaviour; remove it when
the patch is dropped or upstream supersedes it.

## coding-agent

- Fura RPC extensions, also in the generated wire schema, the Python/Rust/Go clients and the
  contract fixtures (`scripts/generate-rpc-contract-fixtures.ts`):
  - session-scoped skills (`get_session_skills`, `set_session_skills`, `session_skills_updated`);
  - session activity and persisted idle recaps (`get_activity`, `get_activity_detail`,
    `get_session_recap`; `--no-recap` suppresses generation for an `rpc-ui` host);
  - host background jobs (`host_tool_result.background`, `host_job_settle`, `host_job_cancel`);
  - `set_active_tools`; per-prompt image counts for branching;
  - optional `clientMessageId` on `prompt`/`steer`/`follow_up`, kept through queues, skill expansion
    and persisted history;
  - `get_state.cwd`: the directory the session actually runs in; `get_state.preferredModel`: the
    model a usage fallback stands in for;
  - on-demand composer assists, side turns on the session's model and context that never enter
    history and journal their usage (`predict_message`: up to four next-message alternatives;
    `revise_prompt`: a draft rewritten per instructions in the user's voice, usage purpose
    `prompt-revision`); both fail with `session_busy` while the session streams or compacts.
  - `btw.working`: answers as the working agent with the `<inject>` block first, like the TUI's
    `steeringTarget: aside`; implies `inject`.
- The fork's idle recaps skip models whose side turns never share the conversation's prompt cache
  (`side-turn-cache: never`), like upstream's `IdleMaintenance`.
- The `grep` tool description states that no matches is a successful result.
- Processes are signalled only through an identity pinned at spawn or adoption, never by reopening
  a PID or falling back to a process group nothing pinned anchors; a missing identity is reported
  and the resource left alone:
  - eval kernels and runtime probes (probes run through `ptree`); a Python package installer run
    in its own group (Linux without procfs) has that group killed while its unreaped leader
    still anchors the group id;
  - browsers this host launches (local headless, spawned apps, sign-in, WebKit host): closed or
    killed through the identity pinned at launch with the original child's exit as proof; a
    spawned app parked after its last tab keeps that identity and is killed only through it;
    connected, relay and shared-daemon browsers are never killed; relay `stopBrowser` force-kills
    through `chromiumKill`, which signals the identities held since its own listing;
  - at exit, a temporary profile's browser is killed only when it is still provably this host's
    own child; another live process under its PID is left alone and the profile kept.
    Puppeteer's own exit listener still kills the group of a browser it launched;
  - per-user daemon units: pipe children through their spawn-pinned `Process`, PTY, detached and
    adopted units through a pinned handle (PTY: `PtySession.pinnedProcess()`, a direct signal through
    `PtySession.signal`); a stop never touches a launch newer than itself; the store keeps
    the exact `Process.identity()` and a process is re-adopted or stopped after a daemon restart
    only on an exact match, otherwise it stays on the board as `failed` and is never signalled;
  - MCP stdio servers stop through their pinned identity.
- Adopting a pid under the name of an unverified daemon unit is refused.
- The shared browser's profile is not prepared or reused while a Chrome that the daemon could not stop or
  verify still holds it.
- A disasm worker whose identity cannot be verified after a daemon restart keeps its database lock
  for the daemon's lifetime.
- The RPC `branch` command returns the selected images with the text.
- When RPC stdout delivery fails (spool limit or spool I/O error, a stalled reader at shutdown, or a
  closed or broken stdout), the reason is also written to stderr as
  `RPC output delivery failed: …` before the process exits with code 1.
- RPC `tool_execution_update` frames of `bash` omit the live shell trace (`details.trace`), and while
  the reader lags only the latest progress frame per tool call and async state is kept, so a script
  that loops no longer overruns the output spool and ends the session.
- Background jobs record the owner's logical session (`ownerSessionId`; the originating tool call is
  upstream's `toolCallId`); a hand-off to the parent (`transferJobs`) moves the job to the parent's session. Session-skill
  guidance changes are a sanctioned prefix move (`notePrefixRewrite`). Idle recaps wait out a
  project move (`isProjectMoveHeld`).

## agent

- `Agent.addContextTransform` registers a synchronous transform applied to main requests only, never to
  live-steering batches (session skills; loop hook `transformMainContext`).

## ai

- `UserMessage.clientMessageId`: client correlation metadata, never part of provider text.

## natives

- `Process.identity()` compares pinned operating-system process instances across daemon recovery.
- PTY runs pin the child at spawn (before `onStart`) and at adoption; kills and
  `PtySession.signal(signal)` go only through that identity, never the terminal's foreground group.
- Process-tree termination protects Unix host ancestors and their groups and revalidates pinned
  group ownership before escalation: once the root is gone, its group is killed only while the
  unreaped root or a pinned member still anchors the group id. While a service cleans up, what joins
  its group is pinned; a helper it started too late for that is left alone, and the daemon logs it and
  says so in the unit's `exitReason`. The ancestor walk ends at parent 0 (containers) and at an
  ancestor owned by another user (protected with its group), instead of refusing every kill.
- `chromiumKill` kills a Chromium browser's processes through the pinned listing (handles on
  Windows); Linux `chromiumExit` sends its SIGTERM the same way.

## utils

- `ptree` cleanup retains the original native process handle instead of reopening its PID. Unix
  timeouts refuse an unproven process-group signal after the root exits, report the remaining
  pipe-holding resources, and still finish output collection at the deadline.

## pi-shell

- `timeout`/`kill` escalation reaches an external only while its start time matches the one
  recorded at spawn, so a reused PID is never signalled.
- `sys::tty::open_pty` opens both sides close-on-exec with `posix_openpt` (redriven on macOS
  `EREDRIVEOPEN`) and names the slave with `ptsname_r`, so concurrent pty opens no longer fail.
- Like zsh, ZLE redraws after a `zle -F` handler or a `sched` event only when it gave the display up
  or the handler left a message or bell.

## builtins

- `rg -m0` reads nothing from a live pipe.
