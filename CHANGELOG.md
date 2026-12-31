# Changelog

**English** | [简体中文](CHANGELOG.zh-CN.md)

All notable changes to Herald are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html). Before 1.0, minor versions may contain breaking changes.

## [Unreleased]

## [0.2.3] - 2026-12-31

- Report independent database, backup and component manifest versions through the SDK. The existing backup header remains readable.
- Batch dashboard refreshes with fresh permission checks. Limit document reads per workspace and wake idle deliveries when due.
- Select channels, extensions and harnesses at startup. Run without the dashboard or CLI and share a startup budget across local instances.
- Develop and test extensions outside the server checkout. A versioned client API supports scoped tasks, decisions and task events.
- Close confirmed private cards by issuer and receipt. Task selection uses less memory when queues contain long prompts.
- Guest workspaces have a 10 GiB limit. Existing files remain available for download and deletion.

## [0.2.2] - 2026-12-31

### Added

- **Bilingual dashboard.** Choose English or Simplified Chinese at sign-in. Once signed in, each account’s saved preference takes priority, even when several people share a browser.
- **Reply language.** Choose a separate language for agent replies. Administrators can set a workspace default, and conversation managers can choose a language for a thread.
- **Extension translations.** The server and dashboard SDKs expose the `i18n` feature. Extensions can supply bilingual messages with placeholders and select a language for the current user or task.
- **Extension tools.** Add a conversation side panel, request a scoped owner decision, and expose tools to tasks received by a specific webhook. The host filters unavailable tools and waits for the receiver to finish starting.
- **Chats and cards.** Fetch updates in batches, combine rapid follow-ups and retire superseded interactive cards. Session handoffs keep multiline titles on one line.
- **CLI.** Use `--lang` or `HERALD_LANG` to select English or Simplified Chinese.

### Configuration

- Use Node.js 26.15.1 or later and pnpm 12.31.0. Reinstall dependencies and rebuild the dashboard before restarting.

- Herald defaults to `en`. Set `"defaultLocale": "zh-CN"` in `config/profile.json` for a Simplified Chinese dashboard by default. The existing `language` setting still controls the agent’s default reply language.

## [0.2.1] - 2026-12-30

### Added

- **Shared conversations.** Invite members, bind channel identities to workspace accounts and pin conversations. Each turn uses its own execution session with a limited history of published messages. Personal skills stay in private conversations.
- **Model routing and usage.** Assign execution profiles by workspace and role. Extensions can choose among eligible profiles, observe token costs and cache hits, and tune the cache lifetime. OpenCode and Pi support profiles. Custom harnesses can also use the Gemini relay.
- **Authorization and channels.** Extensions can pause a task for external consent and resume it after verification. Channels can provide a setup wizard, declare card capabilities and handle forms. Feishu adds document comments, timelines, selection fields and retryable card submissions.
- **SDK tooling.** Run `node scripts/sdk.mjs features` to inspect host capabilities. Declare required interfaces with `requiresSdk`, validate independent channels with `check-channel` and load them with `HERALD_CHANNELS`. The SDK includes task and conversation APIs, scoped skill directories and opt-in examples.

### Changed

- Team group chats retain their workspace policy. Connections that bind the owner, a private chat or the supervisor require an owner with write access to all spaces.
- Extensions can request larger webhook limits when the deployment explicitly permits them. Existing limits remain in effect by default.

### Fixed

- **CLI.** `herald status <id> --json -t <seconds>` now includes `timedOut: true` in the latest snapshot when the wait expires, even after receiving progress. The client exits with code 124 and the task keeps running.
- Recheck permissions after queueing and before retries. Rebinding a channel account invalidates stale form submissions.
- Keep invalid requests from pausing a model profile for other users. Preserve reasoning token counts across streaming updates.

## [0.2.0] - 2026-12-30

### Added

- **Standalone extensions.** Run `node scripts/sdk.mjs init ../team-portal` for a working server and dashboard example with a local type package. Use `@herald/sdk` and `@herald/sdk/web` for versioned services, task events, identity bindings and lifecycle cleanup.
- **MCP management.** Owners can import, disable and test servers and check transport support by harness. Imports skip duplicates by default. A disabled managed entry also masks lower-priority definitions with the same name.
- **Tasks and conversations.** Search paginated history by title or task ID, keep drafts and attachments per thread, and answer pending questions in chat.
- **Modular micro-kernel & domain SDK (`core/sdk/`, `#herald/sdk`, `@herald/web-sdk`)**: decomposed oversized modules into focused domains (`core/db/`, `core/api/chat/`, `core/knowledge/kb/`, `core/knowledge/memory/`, `core/broker/self-code/`, `core/conversation/inbound/`, `core/tasks/retention.ts`), added `zod` `parseBody()` validation helper, transactional `plugin_migrations`, `users.meta`, pluggable `AuthProvider`, `inbound` hooks/commands, `outboundChecks`, `routeTask`/`selectHarness`, `schedules`, `runtimeFacts`, `onEvent`/`emitCoreEvent`, and frontend `pages`/`navOverrides`/`settingsTabs`/`sidebarWidgets`/`onboardingSteps`/`auth`/`theme`/`slots` with external plugin bundling via `HERALD_EXTENSIONS`.
- **Universal Model Relay Engine & next-gen harnesses (`core/protocols/`, `harnesses/{opencode,pi,acp}/`)**: unified streaming relay supporting OpenAI `/v1/responses`, `/v1/chat/completions`, Anthropic `/v1/messages`, and Gemini streaming with key-ring cooldown failover, concurrency semaphore, 429 backoff/fast-fail, atomic budget reservations, and SSRF checks; added native OpenCode (`run` JSON and `acp`), Pi (`rpc` LF JSONL and `json`), and generic ACP stdio harnesses.
- **Team mode RBAC, Web Chat & multi-instance isolation**: added `mode: 'personal' | 'team'`, `users`/`user_identities`/`space_members`/`web_threads` (idempotent `admin` → `users` migration), `req.actor` guards across core APIs, Web Chat with presence tracking and 3-layer message coalescing (debounce, queued merge, safe interrupt), parallel thread forks (`~p<hex>`), and `INSTANCE_TAG` / `instanceShmDir()` multi-instance deployment support.
- **Warm Paper 6-theme UI redesign**: modular `web/styles/` with 6 selectable themes (`warm-paper`, `forest-sage`, `slate-indigo`, `apricot-dusk`, `mono-ink`, `charcoal-dark`), dependency-free `<Markdown>` renderer, CJK IME composition guard, searchable `SettingsShell`, and upgraded `Sidebar`, `Chat`, `Login`, `Models`, `Overview`, `Usage`, and `Users` views.
- **Strict TypeScript & CI gates**: enabled `strict: true` in both root `tsconfig.json` and `tsconfig.web.json`, added `core/profile.d.mts`, hardened `scripts/check` so non-zero exit codes are never swallowed by `grep`, added `deploy/egress/test_policy.py`, and upgraded CI with build, Python egress, and security audit jobs.
- **Example team portal plugin**: added `extensions/example-team-portal/` demonstrating zero-core-edit customization.

### Changed

- **Performance & reliability**: tuned SQLite WAL PRAGMAs and unified missing indexes, added nightly retention pruning (`checkpoints`, `events`, `outbox`, `archive/*.jsonl`, backups, dep-cache), converted `kbSyncAsync`, `scrypt`, and maintenance sweeps to async, replaced `operations.ts` global state with `AsyncLocalStorage`, bounded in-memory maps, removed duplicate index DDL and legacy files, and upgraded graceful `SIGTERM`/`SIGINT` shutdown.
- **Channel & prompt-cache improvements**: added `resolveReplyTarget()` to reverse known `omt_` thread IDs, anchored text-first multi-attachment Feishu thread replies, added `missing_scope` 6h backoff and opt-out polling (`HERALD_FEISHU_POLL`), kept Claude Code `--tools` fixed across modes, and trimmed repeated context on warm continuation turns.
- **CLI performance, ergonomics & English copy**: single-pass streaming SHA-256 and preflight-skip for small single-chunk uploads, concurrent multi-file uploads (`put -j/--jobs` and `ask -f`), adaptive backoff in `follow()`, request timeouts with `429`/`504` retries, parallel extension loading and `whoami` checks, `--json` output for `status` and `files`, server-side in-memory SHA-256 for single-chunk uploads and short TTL `du` caching, `pollSecret` enforcement in login polling, and English-only CLI help/notes.
- **Anti-loop, error clarity & noise reduction**: added a shared MCP anti-loop & repeated-error breaker (`createToolGuard` in `mcp/server.mjs`), proper `400`/`403`/`404` status codes on attachment checks (stopping false HTTP 500s), automatic fallback when Antigravity rejects a stale model name plus filtering of empty internal checkpoints, suppression of misleading `siblings`/`warm` prompts on `ownerApproved` work tasks, and stripping stale `thinking` blocks on relayed model HTTP 400 retries.

### Security

- Fixed temporary download symlink TOCTOU by copying verified regular files into root-owned `control/downloads/` and serving via `O_NOFOLLOW` FD streams.
- Hardened CLI upload/download against symlink escapes and concurrent chunk races with component-wise `lstatSync` checks, `O_NOFOLLOW`, and per-file async mutexes.
- Restricted `self_code` and `secret` `op=remove` strictly to owner-spoken tasks (owner-approved tasks may run `secret` `define`/`list`/`save`, while overwriting an existing non-empty field still waits for direct owner approval), expanded sensitive paths, blocked host execution of staged test files in `op=check`, replaced shell interpolation in restart watchdog with JSON rollback plan, and hardened GitLab archive extraction and GitHub/GitLab URL-encoded traversal checks.
- Fixed egress proxy DNS rebinding TOCTOU (`server_connect`), fail-closed DNS errors, tightened `/git-upload-pack` content-type/size checks, hardened Antigravity `/gemini/*` relay & `/dev/shm` token storage with refresh locks, added redirect-checked SSRF guards for WeChat/QQ attachments, added Feishu OAuth CSRF `oauth_state` cookie binding, and capped `ops` SQL queries with `temp_downloads` hidden.

### Upgrade notes

- Back up the database and library before upgrading. Startup applies the new tables and indexes. Rebuild or refresh the worker image before using OpenCode or Pi.
- Built-in execution roles are `work`, `listen`, `light` and `cli`. Direct requests from human chat members run as delegated daily work by default. The old `memberWork` switch has been removed. Overheard handovers remain read-only, and answering a question cannot grant approval.
- If you allowlist extensions and use the intranet monitor, include `intranet`. External identity sign-in requires an explicit local account binding.

## [0.1.8] - 2026-12-29

### Added

- **CLI `--sha256` verification**: `herald get --sha256` prints the downloaded file's SHA-256 digest after saving, and `sha256Of` is now exposed in the CLI extension context (`channels/cli/herald.mjs`) so extension pull commands can verify checksums locally.
- **File-based secret saves**: `secret` `op=save` accepts `file` (with `jsonKey`/`jsonMap`/`keepFile`), `values`/`value`, and `match`, removing temporary source files automatically after sealing.
- **Remote HTTP MCP support for Antigravity**: forwards remote HTTP `task.mcpServers` entries (`url`) into `harnesses/antigravity/driver.mjs`.

### Changed

- **Aligned owner controls and approved work tasks**: owner controls in `core/broker/desk.ts` can be triggered in group chats (keeping task self-approval blocked on `self_code.deploy`), `ownerApproved` work tasks are aligned across `core/sdk.ts`, `core/access/disclosure.ts`, `core/access/policy.ts`, `core/tools/github.ts`, `core/tools/gitremote.ts`, `core/broker/self-code.ts`, and `channels/feishu/`.

### Fixed

- **Reduced false-positive outbound holds**: refined `ELSEWHERE` and release-claim checks in `core/conversation/sent-checks.ts` and tightened sibling echo detection in `core/conversation/outbound.ts` (3-minute window, 0.88 bigram overlap).

## [0.1.7] - 2026-12-28

### Added

- **DM-only guard on sensitive `owner_config` writes**: added `ownerPrivateSeat()` requiring an owner direct message for `secret`, `grant`, `friend` approve/revoke/role/issue/link, global executor order/routes, extension lifecycle, `ownerAliases`, and `ownerDirectGithub`, keeping `memberWork` default off.
- **Dashboard type checking and error boundary**: wired `tsconfig.web.json` (`npm run typecheck`) into `npm run build` and wrapped the React root in `PageErrorBoundary` (`web/App.tsx`).
- **Usage attribution & standard cache hit rate**: added shared provider/cost attribution (`core/usage-model.ts`), standard Prompt Cache Hit Rate (`cacheRead / (input + cacheWrite + cacheRead)`), and asynchronous Harness & `lark-cli` version queries in system state.
- **`self_code` deploy resilience**: backs up and restores `dist/` alongside source files, verifies both `systemctl is-active` and local HTTP health (`/api/auth/status`, 5 retries) before finalizing, and posts completion/rollback notices back to `sourceOrigin` after restart.

### Changed

- **Prompt-cache-friendly static-first layout**: moved dynamic space/chat lines to the end of `prompts/system.mjs`, ordered `notes()` before `memory` in `claude-code`, and kept `toolManifest` identical across `owner`/`member` via `manifestVisible` while enforcing runtime permissions in `extensionCall`.
- **Antigravity host driver hardening**: switched to deterministic collision-free `runHome` (`control/agy-homes/<space>-<prefix>-<hash12>`), verified `conversations` symlink, credential cleanup in `finally`, nightly `sweepAgyHomes(14)` pruning, `AGY_CLI_AUTO_COMPACT_OVERRIDE=512K`, `orchestrator` effort skip, atomic token writeback, proxy env forwarding, and accurate delta usage + single-step peak `contextTokens`.

### Fixed

- **Feishu/Lark OAuth & cards**: added recursive `deepString`/`deepArray` parsing (fixing `userScopes` arrays), strict `extractLarkUserIdentity` (never falling back to bot `openId`), background OAuth `startAutoPoll()`, and explicit `cardOf()` warnings when unsafe buttons are stripped.
- **Conversation routing & connector freshness**: switched `connectors.ts` to live `credential(space, kind)` lookups, tightened `woke()` detection (`\n\n【唤醒】` + result checkpoint), split `explicitAddressed` vs `implicitThread` (allowing `[静默]` in unmentioned threads), and added `shouldBypassTrivialAck()` (bypassing card taps, bot-quote replies, DM/explicit `@` greetings, recent bot-question acks, and repeat messages after `handled='reacted'`).

## [0.1.6] - 2026-12-26

### Added

- **Shared container caches**: extended persistent dep/tool caches (`XDG_CACHE_HOME`, `UV_PYTHON_INSTALL_DIR`, `UV_TOOL_DIR`, `PNPM_STORE_DIR`, `YARN_CACHE_FOLDER`, `BUN_INSTALL_CACHE_DIR`, `CARGO_HOME`, `RUSTUP_HOME`, `R_LIBS_USER`), read-only shared `/opt/tools/ms-playwright`, and ephemeral `/tmp/codex-tmp` symlink cleanup for Codex runs.
- **Controlled `self_code` self-deploy**: added `owner_config action=self_code` (`status|check|deploy|rollback|restart`) with staged syntax/type/test checks, versioned backups, watchdog auto-rollback, and per-op approval on sensitive core paths.
- **`ownerDirectGithub` policy**: allows owner-initiated work tasks to run routine GitHub PR/commit operations directly with audit notices while keeping `invite` and `public` approval-gated.

### Fixed

- **Backup snapshot accounting & hygiene**: removed double-subtraction of excluded guest workspace bytes, kept 1 verified daily archive before pruning, and excluded `.elan` and `codex/.tmp` from snapshots.
- **Group silent report & cross-sender merge**: stripped leading silent-tag lines in driver/outbound checks so woken group deliverables stay visible, required same sender or explicit reply for active-task merging, and excluded handed-off tasks from `chatSiblings()`.
- **False-positive outbound/taint blocks**: stopped self-tainting on same-chat history, `peerSpaces`, and read-only document/help calls; honored `peerSpaces` in cross-company checks and ignored backticked silent markers.

## [0.1.5] - 2026-12-25

### Added

- **Conditional `/api/cli/client` caching (`ETag` / `304`)**: authenticates every request before evaluating `If-None-Match`, caches the verified client payload under `~/.config/herald/client-cache.json` (`0600`, keyed by SHA-256 of the token), and removes the cache on logout or revocation.
- **`--timeout` and explicit `-c <id>` in `ask`**: `ask` (and `status <id>`) supports `-t`/`--timeout <sec>` (returns exit code `124` while the task continues on the server) and `-c [id]` to continue a specific previous task ID.

### Changed

- **Strict CLI option parsing**: `parse()` now supports `--`, `--flag=value`, optional value flags, and strict rejection of unknown `-flags` (exit `2`) on `ask`, `status`, `files`, `put`, `get`, and `rm` instead of silently folding typos into prompt text.

## [0.1.4] - 2026-12-25

### Added

- **Antigravity host driver** (`harnesses/antigravity/driver.mjs`): runs Google OAuth-authenticated `agy` sessions on the host with isolated per-run `HOME` (copying `.gemini/antigravity-unified-session` and config alongside the token), `--no-server --sandbox`, per-session conversation persistence with stale-ID auto-recovery, `authFailed`/`limitReset` failover hooks, `SIGTERM` interruption handling, container cleanup in `finally`, and `modelHasEffort` guard across both `driver.mjs` and `run.mjs`.
- **Configurable read-only cross-space context sharing** (`profile.sharedContext` + `peerSpaces`): lets selected spaces share read-only knowledge, tasks, documents, and recall while keeping writes scoped per space and cross-company leak checks intact via `taint` and `companyMarkers`.
- **Owner-only `ownerAliases` setting**: lets the owner explicitly designate trusted chat senders whose requests pass personal-data gates; excluded from member value-only edits.
- **Cross-chat handoff notices**: sending a message from a private or other session into a group posts a public-only `task_notices` entry to active tasks in that group, and freshly-seen groups can receive messages before periodic chat-list sync flips `member=1`.

### Changed

- **30-second ETA receipt reminders**: lowered first reminder from 1 minute to 30 seconds across private and group chats, requiring an explicit time estimate (`roughly N minutes`). Group self-report receipts caught by `alreadySent` are routed to the owner's DM instead of posted to the group, overheard rounds explicitly instruct `NO_REPLY` after `send_message`, and failover retries retain ETA reminders.
- **Auth outage cooldown & silent failover**: extended `AUTH_PAUSE_MS` to 24 hours, added `clearLimited()`, and only alerts the owner when no backup harness is ready.
- **Archive exclusion**: nightly archives now exclude the entire `spaces/guest/workspace` directory.
- **QQ attachment preloading**: preloads non-voice files (including `type='file'`), preserves original filenames, adds 24-hour backfill (up to 20 files / 60 MB), checks `content-length` before buffering, and tightens trigger keywords.

### Fixed

- **In-flight send deduplication**: added `'sending'` status across `sent-checks.ts`, `messages.ts`, and `outbound.ts`; broadened `TOLD_REPLY` to catch bare `回`, `我在群里…`, `已在话题补上`, and `已完成并发送到群里` without false-positiving on real answers like `已回滚` or `已通知产品组：`.
- **False-positive outbound holds**: stopped flagging ordinary self-introductions (`分身`), generic prompt writing notes, and open-source tech stack mentions.
- **Question-card continuation scope**: owner replies to question cards keep the original asker's origin with `ownerApproved: true` instead of escalating untrusted prompts to `isOwner: true`.
- **Recurring wake alert scope**: only inspects task title and `【唤醒】` segment so one-off tasks mentioning daily limits do not false-alarm.
- **Feishu fallback 4xx handling**: wrapped `createDirect` fallback errors into `refused(...)` like the primary path.

## [0.1.3] - 2026-12-21

### Added

- **Shared toolchain caches** (`core/tasks/dep-cache.ts`): pool-scoped shared caches mounted at `/cache` for Go, npm/pnpm, Corepack, pip, uv, Playwright, Lean (`ELAN_HOME`), PyTorch Hub (`TORCH_HOME`), matplotlib (`MPLCONFIGDIR`), and Hugging Face Hub (`HF_HUB_CACHE`).
- **Recurring wake alert**: alerts the owner when a task that previously ran on a schedule finishes without booking its next wake or stating that it stopped.
- **Chat CLI key issuance** (`owner_config friend op=issue`): creates an active CLI account or issues a new key for an existing one and sends the key directly to the owner's DM without entering model context or logs.
- **Per-role harness exclusions** (`denyRoles`): exclude a harness from automatic routing or failover for specific roles (e.g. `cli`).
- **Antigravity dashboard login card**: interactive Google OAuth login (`agy login --no-browser`) with 10-minute timeout and cleanup.

### Changed

- **Slimmer archives**: `ARCHIVE_EXCLUDES` now also skips `.lake`, `pydeps-build`, `.venv`, `venv`, and `venv_*`.
- **Composite and hot-path SQLite indexes**: fixed duplicate index names with `tasks_status_space` and `outbox_status_created`, and added `tasks_scheduled_wake`, `tasks_origin_chat`, `outbox_origin_chat`, and `events_task_created`.
- **Trace export cache**: `claude-code` skips re-reading unchanged `.jsonl` transcript and subagent files.
- **Antigravity version cache**: cached `agy --version` by binary `mtimeMs`.

### Fixed

- **Feishu/Lark reply fallback**: avoids calling `reply` on `omt_` thread IDs and falls back to sending directly to the chat when the target message is invalid or withdrawn (both HTTP reject and non-zero API code paths).
- **Idle compaction starvation**: a queued or running `distill` pass no longer blocks other idle sessions from compacting inside their warm prompt-cache window.
- **`friend op=issue` duplicate-name guard**: rejects ambiguous names with `409` and asks for `id`.
- **`mainHarness(role)` fallback**: preserves `allowsRole(id, role)` in the fallback chain.
- **Antigravity readiness**: `ready()` reports ready only when `apiKey` is configured until OAuth runtime execution is wired up.

## [0.1.1] - 2026-12-17

### Added

- **Agent notes per audience**: each audience (the owner, each group, each other person, each CLI user) has its own notes folder under `<data>/spaces/<space>/agent-memory/`; Claude Code uses it as its native auto-memory, other harnesses get `MEMORY.md` at the start of a conversation. Overheard rounds and tainted turns don't write to it, and a turn that ends tainted has its changes put back. Distillation now runs only for harnesses without native memory.
- **`transfer` tool**: a message can be handed to another still-warm session of the same chat instead of opening a new one.
- **Cards**: `send_message card` with a headline, large key figures, link buttons and up to six reply buttons (never a label that would decide an approval or run a command); channels can redraw a sent message in place (`Channel.redraw`, implemented for Feishu/Lark).
- **CLI ↔ chat identity link**: `owner_config friend op=link` ties a person's chat identity to their CLI account, and `op=rename` renames a friend.
- **`write:web` grant**: opens the egress write proxy for the work it covers; each start counts as one use of the grant.
- **Rule merges**: `owner_config rule_add replaces=[ids]` merges rules and keeps their scope; a full rule list is refused instead of dropping the oldest rule.
- **Watchdog**: running tasks are patrolled for stalls and run-time limits and requeued a bounded number of times.

### Changed

- **Restarts no longer wait for running tasks**: container harnesses run detached and are re-adopted by the next server process.
- **Sessions** rotate only when the prompt cache has gone cold and the context is large; topic threads rotate to `<key>-rN`.
- **Group discipline before sending**: per-round caps on messages to a group, near-repeats returned to the model (override with `repeat=true`), and final answers that only echo a sibling's message, only report what the task already sent, are raw API JSON in a main group, or claim a grant that was never made are kept out of chats.
- **Approvals and waiting requests** expire quietly after two days; a refusal posts nothing in groups.
- **Bursts**: consecutive messages from one person within 5 s are merged (waiting at most 30 s). `unsend` has no age or count limit; `send_message at` reaches 14 days ahead.
- **Defaults**: replies to other agents capped at 20 per hour, output up to 16,000 tokens, owner rules capped at 120 and tidied daily.
- **Code layout**: large modules split (`core/conversation/{outbound,sent-checks,chats,owner-commands,chat-state}.ts`, the scheduler, harness registry, extension loader and CLI server); the old files re-export.
- **Worker image** on Node 26.15.

### Fixed

- Task input files are replaced rather than written through, so a symlink left in a workspace cannot redirect them.
- Claude Code's weekly-limit message is recognised, so failover happens.
- A QQ message made only of face tags counts as a greeting (an emoji reaction, no reply).

## [0.1.0] - 2026-12-06

First public release.

### Added

- **Kernel** (`core/`): a control service with an encrypted SQLite store, a scheduler that runs every task in its own container, task lifecycle (`awaiting_approval`, `queued`, `scheduled`, `running`, `complete`, `blocked`, `paused`, `cancelled`) and pick-up of running tasks after a restart.
- **Spaces**: per-space credentials, knowledge base, sessions and working folders, with source marking that blocks leaks across spaces.
- **Broker**: every outside action from a task container (messages, knowledge base, Git, extension tools) goes through the control service and is checked by identity, space and grant; containers hold no credentials and reach the web only through a read-only egress proxy.
- **Approvals and access**: owner approvals for risky or irreversible operations, roles for owner, members and guests, and grants managed from the dashboard and chat.
- **Harnesses**: Claude Code, Codex and Antigravity as ordered, interchangeable executors, with hand-over (conversation and outputs) when one runs out of quota or fails.
- **Channels**: Feishu/Lark, QQ and WeChat connectors, plus the `herald` CLI (single-file client with self-update and a public help page).
- **Dashboard** (`web/`): React dashboard with first-admin setup token, password + TOTP login and recovery codes; connections for harnesses and channels; tasks, approvals, usage and settings.
- **Extensions**: SDK (`core/sdk.ts`, `web/sdk.ts`) for tools, HTTP routes, dashboard cards, CLI commands, prompt hooks and background jobs; version ranges checked on load; `extensions/example` as a starting point.
- **Knowledge and memory**: per-space library, conversation recall, skills read on demand, MCP servers from `config/mcp.json`, and a shared MCP tool server (`mcp/server.mjs`) for all harnesses.
- **Configuration**: deployment settings in `config/profile.json` (agent name, owner, time zone, language, public URL, enabled extensions), persona and guides in `config/`, neutral English default prompts.
- **Operations**: worker image (`image/`), systemd unit, Caddy and HTTPS settings, egress proxy, Git helper container, install script, encrypted backups and safe restart (`deploy/`).
- **Tooling**: `scripts/check` (type checks, SDK-only import rule, `.mjs` syntax), `scripts/fetch-skills` for third-party skills, and a `node --test` suite.

### Known limitations

- The dashboard and server messages are in Chinese; strings are not yet extracted for translation.

[Unreleased]: https://github.com/jgwy/herald/compare/v0.2.3...HEAD
[0.2.3]: https://github.com/jgwy/herald/compare/v0.2.2...v0.2.3
[0.2.2]: https://github.com/jgwy/herald/compare/v0.2.1...v0.2.2
[0.2.1]: https://github.com/jgwy/herald/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/jgwy/herald/compare/v0.1.8...v0.2.0
[0.1.8]: https://github.com/jgwy/herald/compare/v0.1.7...v0.1.8
[0.1.7]: https://github.com/jgwy/herald/compare/v0.1.6...v0.1.7
[0.1.6]: https://github.com/jgwy/herald/compare/v0.1.5...v0.1.6
[0.1.5]: https://github.com/jgwy/herald/compare/v0.1.4...v0.1.5
[0.1.4]: https://github.com/jgwy/herald/compare/v0.1.3...v0.1.4
[0.1.3]: https://github.com/jgwy/herald/compare/v0.1.1...v0.1.3
[0.1.1]: https://github.com/jgwy/herald/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/jgwy/herald/releases/tag/v0.1.0
