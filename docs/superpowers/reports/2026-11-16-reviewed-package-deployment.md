# Reviewed package deployment — 2026-11-16

User explicitly requested deployment of completed unpublished changes. Deployed source is **b38085f**, built separately and validated before cutover. Unmerged B Runtime consumer 7030316/d4f11f2 is excluded; its genuine Main/operator/auth mounting remains unfinished.

## Actual result

- Plugin is running, startup complete/ready; **9 active projects, 9 connected** in the post-cutover metadata snapshot. This is connection evidence, not proof of every inbound message.
- Project-scoped owner notification obtained a real Feishu sent receipt: local delivery `3ab221d1-7d13-4e2b-b0ba-c446a1bb9b98`. No uncertain prior message was replayed.
- SQLite migrated transactionally **v4 → v5**; post-cutover integrity check returned `ok`. All 17 preexisting tables have nondecreasing row counts. Original Core project/message/delivery/decision IDs remain present.
- Package and manifest capabilities are unchanged. Main SHA256 `f17caa8e4d68cb0c3de2254d36649c128afb32ba4ceaabbb0f83664ed895abd5`; context worker `4853117c1753edace24556a6a65f863724ec48e374e8439dcdf4563d9bb22c2e`.

Queue diagnostics and removal of daily count quotas are deployed. Session/authority/delivery storage foundations, authentication mechanism and standalone isolated worker artifacts are packaged. **Default activation remains legacy**: no managed live authentication/execution, isolated transport selection, automatic guard or group routing has been enabled. Packaging an unavailable path is not feature activation.

## Verification and disclosed failure

JavaScript/manifest checks, isolated build and plugin validation passed. Full serial command `node --test --test-concurrency=1 test/*.test.mjs` recorded **2741/2742**, no skips, in `/tmp/cingcing-predeploy-b38085f-full.log`. The one failed disabled-path synthetic Worker test returned only `fixture_failed`; its cause is not established. Exact one-time isolated rerun passed **1/1**, `/tmp/cingcing-predeploy-bad-close-isolated.log`. These are distinct runs, not a wholly green full suite. Static release review found no concrete default-path production blocker.

Old plugin was unloaded before the consistent state/SQLite backup and complete package-directory swap. Initial load returned an already-approved but transient errored record (`changed or no longer approved`); explicit revalidation/reload then reported running without new consent/capabilities. No approval bypass was used.

## Backup and rollback

Private stopped-state backup, consistent v4 SQLite backup, old plugin artifacts, hashes and pre/post metadata are retained under `.superpowers/releases/deploy-b38085f/`. Source customer data is not copied into this report.

**The old context worker refuses schema v5.** Do not roll it back alone, manually reduce `user_version`, or restore the old database over post-cutover writes. Any rollback must stop writers and reconcile subsequent writes before restoring the paired backup. This deployment does not certify power-loss durability or resolve every historical uncertain delivery.

Follow-up development continues on real Main/worker/operator composition. This report does not claim that the large-prompt replacement or other still-unmounted features are live.
