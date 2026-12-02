# Fura fork notes

Behaviour this fork (`fulara/oh-my-pi`, branch `fork-stuff`) carries on top of upstream
`can1357/oh-my-pi`. Upstream `CHANGELOG.md` files stay byte-identical to upstream so
rebases never conflict there; record fork changes here instead.

Add a bullet to the package section when a fork commit changes behaviour; remove it when
the patch is dropped or upstream supersedes it.

## coding-agent

- Fura RPC extensions, also in the generated wire schema, the Python/Rust/Go clients and the
  contract fixtures (`scripts/generate-rpc-contract-fixtures.ts`):
  - isolated `/btw` side channel (`btw_start`, `btw_release`, `btw_promote`, `btw_update`; `btw_cancel`
    selects Fura's channel by `btwId` and upstream's persisted topic by `recordId`), including the
    visible in-flight assistant response in a promoted branch;
  - session-scoped skills (`get_session_skills`, `set_session_skills`, `session_skills_updated`);
  - session activity and persisted idle recaps (`get_activity`, `get_activity_detail`,
    `get_session_recap`; `--no-recap` suppresses generation for an `rpc-ui` host);
  - host background jobs (`host_tool_result.background`, `host_job_settle`, `host_job_cancel`);
  - `set_active_tools`; per-prompt image counts for branching;
  - optional `clientMessageId` on `prompt`/`steer`/`follow_up`, kept through queues, skill expansion
    and persisted history;
  - `get_state.cwd`: the directory the session actually runs in.
- Session switches let the host quiesce first and run a cleanup after the transition succeeds or
  fails (`setSessionBeforeSwitchReconciler`), so a `/btw` run never crosses a session change.
- Resuming through a symlink alias of the current project is not treated as a cross-project cwd
  change.
- The `grep` tool description states that no matches is a successful result.
- Processes are signalled only through an identity pinned at spawn or adoption, never by reopening
  a PID or falling back to a process group nothing pinned anchors; a missing identity is reported
  and the resource left alone:
  - eval kernels and runtime probes (probes run through `ptree`);
  - browsers this host launches (local headless, spawned apps, sign-in, WebKit host): closed or
    killed through the identity pinned at launch with the original child's exit as proof;
    connected, relay and shared-daemon browsers are never killed;
  - per-user daemon units: pipe children through their spawn-pinned `Process`, PTY units through
    `PtySession.signal`/`kill`, detached and adopted units through a pinned handle; the store keeps
    the exact `Process.identity()` and a process is re-adopted or stopped after a daemon restart
    only on an exact match, otherwise it stays on the board as `failed` and is never signalled;
  - MCP stdio servers stop through their pinned identity.
- Stopping a PTY daemon unit sends SIGTERM through its pinned child and escalates to KILL only past
  the stop timeout; adopting a pid under the name of an unverified unit is refused.
- A disasm worker whose identity cannot be verified after a daemon restart keeps its database lock
  for the daemon's lifetime.
- The RPC `branch` command returns the selected images with the text.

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
  group ownership before escalation. The ancestor walk ends at parent 0 (containers) and at an
  ancestor owned by another user (protected with its group), instead of refusing every kill.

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
