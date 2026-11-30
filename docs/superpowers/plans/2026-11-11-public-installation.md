# Public documentation and source installer

> **For agentic workers:** Use subagent-driven-development; isolate changes from the unfinished report delivery work.

**Goal:** A new user can understand the preview's limits, prepare a validated plugin from source, install it with Orca's explicit approval flow, configure Feishu, and diagnose common failures.

**Architecture:** A dependency-free Node installer runs from the repository root regardless of the caller's working directory. It uses argv-based subprocesses, locks the build destination to a source-local staging directory, and delegates installation to Orca on the local host. Public documentation is explicitly allowlisted into distributable bundles; development acceptance notes and plans stay outside bundles.

**Constraints:** Node >=22; use npm lockfile; never auto-approve, mutate host during tests, alter credentials, delete state, or default to remote installation. Orca minimum matches manifest; verified native compatibility is 1.4.255 and macOS, not an assurance of other hosts. No invented repository URLs or release assets. Do not claim cloud publishing/runtime report action complete. Existing uncommitted src/test report changes belong to another task and must remain untouched/uncommitted.

## Task 1: Installer and distributable boundary

- [x] Add installer behavior tests before implementation: dry-run side effects, missing/old prerequisites, failure short circuit, source paths with spaces, literal argv/explicit approval and local host, preparation without install, version/manifest alignment.
- [x] Implement `scripts/install.mjs`, POSIX `install.sh`, and `npm run install:plugin`. Document commands and meaning of exit 3. Use supported `plugin validate` and `plugin install` commands, no background watch or privilege escalation.
- [x] Build to a staging path separate from `dist/cingcing` so normal tests or preparation never hot-reload the running development plugin. Only install after dependencies, checks, tests, build and offline manifest validation succeed. Dry-run must not install dependencies/build/change host. Prepare-only must not install/approve.
- [x] Replace recursive docs copying with explicit public document allowlist, remove stale internal docs from a previously built destination, and derive package version from manifest/package consistently. Test clean output and stale private-document exclusion.
- [x] Run focused installer/bundle tests and independent spec/quality review. Commit only owned files.

## Task 2: Public documentation

- [x] Rewrite README as a short entry with quick start, support matrix, current limits and guide links.
- [x] Add installation/upgrades/uninstall, Feishu configuration, usage, troubleshooting and architecture guides; add CONTRIBUTING.md, SECURITY.md, release checklist.
- [x] Distinguish source install, installed plugin, and development loading; avoid simultaneous workers. Explain installed local source identity, first approval and no automatic feature registration/credential capture. Include recovery/backups and never blindly replay uncertain tasks.
- [x] Describe every current CLI action and exact parameter examples without real identifiers, secrets, user paths or document links. Reports cloud-doc workflow remains explicitly in progress. Privacy cleanup of reachable repository history remains a release blocker; excluding bundle docs is insufficient to sanitize Git history.
- [x] Review links/commands against code and installer. Run check, complete tests and isolated build. Commit only owned documentation.

## Final gate

- [x] Fresh independent review of installer safety and documentation truthfulness; address defects.
- [x] Verify dry-run and isolated build/offline Orca validation. Do not install or reload current live plugin for this documentation task.
- [x] Reply via the bound project CLI with actual delivered files, checks, and unresolved previous release blockers. No public GitHub publication.
