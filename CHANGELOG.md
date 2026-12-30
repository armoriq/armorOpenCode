# Changelog

All notable changes to the ArmorOpenCode plugin are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

To release, open a pull request that sets `version` in `package.json` and renames `Unreleased` to `[x.y.z] - YYYY-MM-DD`. When it reaches `main`, the Release workflow tags `vx.y.z` and publishes a GitHub release with that section as its notes.

## [Unreleased]

### Added
- The plugin is published to npm as `@armoriq/armoropencode`. When a release is cut, the Release workflow publishes that version to npm, with provenance, once its GitHub release exists. It publishes the commit the release tag names, never a later one, and it runs in the `npm-publish` environment through npm trusted publishing, so no long-lived token is stored. The first publish, before the package exists on npm, takes a token scoped to this package from that environment's `NPM_TOKEN` secret, which is revoked afterwards. `opencode plugin add @armoriq/armoropencode` installs it on OpenCode 2, and `"plugin": ["@armoriq/armoropencode"]` on OpenCode 1. An npm install does not update itself.

### Changed
- The plugin moves off `@armoriq/sdk` 0.8.24, and every ArmorIQ call goes through the SDK's plugin entry, one connection per login, to the `/v1` routes: audit rows through the SDK audit queue, the workspace policy bundle through the SDK bundle store, the login's state through the SDK posture, intent tokens through a token keeper that mints, re-anchors and revokes, held calls through one `/v1/check`, and the workspace mode, usage and traces through the login's edge. The plugin's own requests to the `/iap` routes, its audit outbox and its health probe are gone; rows still in the outbox move to the SDK queue and are sent from there. A lint rule and a CI step keep the plugin's source off the network outside the SDK.
- With the ArmorIQ backend unreachable, a write or shell call now waits up to 2.5 s before it is blocked `backend_unreachable`, instead of 2 s: it waits out the SDK's hook budget on the policy bundle fetch rather than the old health probe. Reads still run at once.
- A slow or failing token request leaves the plan pending while the plugin keeps trying; a plan ArmorIQ refuses is dropped, and the reply says why.
- This build installs `@armoriq/sdk-dev` 1.3.0 (as `@armoriq/sdk`), and the sign in command is `npx -y @armoriq/sdk-dev@^1.3.0 login`. It needs a backend that takes version 2 plans, which staging does and production does not yet. Intent plans are version 2, built with the SDK's `planFromStated`: each step names its server and tool, and must state every argument its call will pass, as an exact value, `{"free": null}` for text written at call time, or `{"deferred": "step 1"}` for a value an earlier step returns. A step that states no arguments is rejected with what it lacks, before any request. The plugin plans bash and task descriptions, and the bash timeout and background options, as free, so a held bash call is no longer blocked over its description. The mint and every re-anchor carry the trigger of the user's message. A call held for approval whose arguments its plan step does not admit is blocked by the plugin with the step and argument named, without asking ArmorIQ.

### Fixed
- Audit rows written just before OpenCode exits, including on `Ctrl+C` or `SIGTERM` to `opencode serve` on OpenCode 1, are sent before the process ends.
- After a change of ArmorIQ login, calls no longer run on the earlier login's intent token, and that token is revoked.
- After a switch from Quiet to Block, the first turn already asks the model to register a plan.
- A revoked API key and an exhausted quota are reported as such, not as an unreachable backend. A request ArmorIQ refuses as bad data no longer marks the backend unreachable.
- A re-run of the stable installer over a staging install says it moved the install to production, instead of reading like a question.
- Calls held for approval reach ArmorIQ's audit log. They were sent with the status `held`, which ArmorIQ has refused from plugins since 2026-11-20, so the rows were dropped; they are now sent as `blocked`, with `approval_required` in the error message. A plan revision no longer sends its own `held` row; ArmorIQ records the re-anchor.
- A plan ArmorIQ refuses for its format (`plan_format` at `/version`) no longer tells the model to correct and resubmit it, which it could never do: the reply says not to register again and to tell the user ArmorOpenCode needs an update, and the plugin does not retry it. A refusal of one part of the plan names that part. A revision ArmorIQ refuses this way leaves the previous plan, its token and its step position in effect, and the reply quotes the path and message.
- Revoking a plan (`trust_revoke`, and the revoke when a session is deleted) and re-anchoring a revised plan now send the intent token the backend issued for that plan. They sent a placeholder before, so every revoke failed. The token is kept with the session snapshot, so it survives a restart. A session restored from a snapshot written by an earlier version has no token: its next side-effecting call asks the model to register the plan again, and the revision that follows skips the re-anchor.

## [0.2.4] - 2026-12-03

### Changed
- The plugin, installer and uninstaller now use the production SDK package `@armoriq/sdk` 0.8.24 instead of `@armoriq/sdk-dev`, and the sign in command is `npx -y @armoriq/sdk@^0.8.24 login`. Every SDK call is still given the configured backend, so a staging install (`ARMORIQ_BACKEND_URL=https://staging-api.armoriq.ai` or a `backendUrl` plugin option) keeps reporting to staging. Existing logins in `~/.armoriq/credentials.json` carry over.

## [0.2.3] - 2026-11-30

- Workspace v2 folder rules now cover direct file reads and shell calls that name a file path (#231).

### Added
- Workspace Monitor. Signed in, the plugin follows the mode set on the Tools Monitor page: Quiet (the default) runs every call and records on its audit row what Block would have done (`would_be`, `would_be_code`, `would_be_reason`); Show in chat also shows a notice for each such call; Block enforces as before. In Quiet and Show in chat no intent plan is required, no approval request is filed and a backend outage blocks nothing. `ARMORIQ_ORG_MODE=enforce` forces Block on one machine. Requests send `X-ArmorIQ-Monitor-Aware: 1`.

### Fixed
- Signed in, a workspace policy bundle that could not be loaded, or that has not been confirmed recently, now blocks every non-read call until it loads. A backend that answers 403 or 404 for the bundle, or a bundle with no entry for this agent, still leaves the decision to the local policy, as in ArmorClaude and ArmorCodex. `/armor status` says when only read calls run.
- The reachability check now uses the authenticated policy bundle request, so a failing bundle counts as an outage. A 401 from it leaves no bundle, so non-read calls stay blocked. In a workspace confirmed as Monitor, a missing bundle stops nothing.
- On OpenCode 2, a guard that fails to start now blocks every tool call with an error instead of leaving the location unguarded.
- Workspace Monitor: calls that start before a session has the workspace answer wait for it, so a workspace in Block blocks them from the first call, parallel calls included. The saved answer is tied to its workspace, so a switch of account does not reuse another workspace's mode. `would_be` is written only for calls that ran under workspace Monitor. A notice is shown only by the plugin instance whose session made the call. A failed save of the mode leaves no temp file.
- A workspace mode the plugin has never confirmed (first start offline, a failing mode request, a missing or unreadable saved answer, or an answer saved for another workspace) now resolves to Block instead of Monitor. The last answer the backend confirmed is still used when the request fails. `/armor status` says when the mode is not confirmed yet.
- When the backend rejects the saved API key (401), non-read calls are blocked with `login_required` and a message naming the login command, instead of running unguarded. Read calls still run. `/armor status` shows the same.

## [0.2.2] - 2026-11-17

A release with no functional change, cut to carry the first self-update: every 0.2.1 install moves to it by itself.

### Changed
- Version 0.2.2. The plugin and installer are the same as in 0.2.1.

## [0.2.1] - 2026-11-16

Self-update. From this release on, ArmorOpenCode installs newer releases by itself. Installs on 0.2.0 cannot update themselves, so run the installer once more to move to 0.2.1; after that, releases arrive without it.

### Added
- The plugin updates itself (#186). Once a day it checks the repository it was installed from; a stable install moves to the newest release tag and a dev channel install follows the `dev` branch. The new build is staged beside the install, swapped in when OpenCode exits, and runs from the next start; a build that has waited three days for a clean exit is applied at the next start instead. `ARMOROPENCODE_NO_AUTO_UPDATE=1` turns it off.
- An anonymous daily usage ping, local counts of plans and blocks while signed out, and a daily sign-in reminder, each with its own off switch (#182, #183, #184).
- The installer shows the ArmorIQ wordmark, including on a piped install (#178, #179).
- The installer's `--skip-login` flag and `ARMOROPENCODE_SKIP_LOGIN=1` install without signing in.

### Fixed
- A skipped, declined or failed sign-in no longer aborts the install. The plugin is installed in monitor mode, which records tool calls without blocking any, and the installer prints the command to sign in later.
- Re-running the installer kept a branch install on a detached commit and a release install without its tag, so neither could tell what to update to. It now keeps the branch checked out and fetches the tag (#186).
- A stable install that an earlier dev install had pointed at the staging backend is moved to production (#175).

## [0.2.0] - 2026-10-15

OpenCode 2 support. OpenCode 2 drops plugins written for OpenCode 1 without an error, so a user who ran `opencode upgrade --major` kept working with no ArmorIQ guardrails and no telemetry. This release guards both majors from the same package and the same `armoropencode` product: same login, console, policies and billing. OpenCode 1 stays supported.

### Added
- OpenCode 2 support: the plugin loads in OpenCode 2.0 through a root `index.ts`, and one default export serves both majors (OpenCode 1 calls `server`, OpenCode 2 calls `setup`) (#130). The OpenCode 1 hooks moved behind a host-neutral interface with no behavior change (#143).
- OpenCode 2 guard: tool calls are allowed, blocked and audited as on OpenCode 1, with the same deny text, the same audit rows and the same `~/.armoriq` built-in block (#130).
- OpenCode 2 intent plans, drift blocks and the `/armor` command, answered locally without a model turn (#131, #132).
- OpenCode 2 session lifecycle: policy is in force on the first tool call, the intent token is revoked when a session is deleted, and the outbox flushes on unload (#133).
- OpenCode 2 token usage, model ids and traces, built from OpenCode 2's step events so console totals equal `opencode stats` (#135).
- The installer detects OpenCode 1, OpenCode 2 or both and writes an entry both majors load; after `opencode upgrade --major` the existing entry keeps working (#136, #137).
- CI runs the unit suite and a real headless session on OpenCode 1.19 and 2.0, on Linux and macOS (#138).
- The ArmorOpenCode plugin for OpenCode 1.18: per-session intent plans with tokens from the ArmorIQ backend, local and remote policy on every tool call, audit rows, hourly token usage and traces, and the `/armor` command.
- The intent token carries the OpenCode session id as the plan's context id, so the dashboard joins a plan to its session's usage (#94).
- The usage upload carries one call record per model call (#95).

### Changed
- Requires `@armoriq/sdk-dev` 0.8.16 (#93).
- The installer installs the newest release tag instead of `main` (#98).

### Removed
- The installer's npm mode (`ARMOROPENCODE_VERSION`): the package was never published to npm (#98).
