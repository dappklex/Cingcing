// Production-only build target. Its paths and predecessor observations are
// compiled into the reviewed package. The ordinary default build is unchanged.
import { lstatSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { createAtomicPlugin } from "../../src/main.mjs";
import { createOwnerDomainResolver } from "../../src/plugin-owner-domain.mjs";
import { createCredentialBootstrapIssuer } from "../../src/credential-bootstrap.mjs";
import { createIsolatedFeishuAdapter } from "../../src/feishu-isolated.mjs";
import { claudeLedgerFileId } from "../../src/managed-claude-ledger-identity.mjs";
import { checkStagedConnections, stagedStopEvidence } from "./staged-release-connections.mjs";
import { assertFrozenCreationLedger } from "./staged-creation-review.mjs";
import { isDeepStrictEqual } from "node:util";
import {
  assertFrozenExecutableMigration,
  assertPinnedExecutableLaunch,
  readFrozenExecutableReleasePin,
} from "./claude-executable-migration.mjs";
import { CODEX_RESTRICTED_170_LAUNCH as launch } from "../../src/codex-restricted-app-server-profile.mjs";
import {
  auditBalances,
  writerExclusion,
  assertHost,
  assertAtomicHandoff,
  assertRecordedCandidate,
  assertPredecessorsExited,
  assertRetired,
  identity,
  writableHolders,
  candidateGeneration,
  loader,
  need,
  sha,
} from "./owner-pilot-site.mjs";

const site = __CINGCING_OWNER_SITE__;
export { verifyWorkerOutboxState } from "../../src/core.mjs";
let interlock, plugin;
function current() {
  need(
    process.ppid === site.hostPid &&
      process.argv[1] === loader &&
      process.versions.electron &&
      realpathSync(homedir()) === site.home &&
      dirname(fileURLToPath(import.meta.url)) === site.candidate,
    "Unexpected owner pilot host or activation root",
  );
  assertRetired(site);
  interlock.check();
}
export default async function activate(host) {
  need(
    process.ppid === site.hostPid &&
      process.argv[1] === loader &&
      dirname(fileURLToPath(import.meta.url)) === site.candidate,
    "Unexpected production owner pilot loader",
  );
  assertHost(site);
  assertPredecessorsExited(site);
  assertRetired(site);
  const seal = JSON.parse(
    readFileSync(join(site.backup, "handoff.json"), "utf8"),
  );
  need(
    seal.stage === site.stage &&
      seal.runtimeId === site.runtimeId &&
      seal.oldWorker === site.oldWorker &&
      seal.oldContext === site.oldContext &&
      seal.stableAdministratorInputs === true &&
      seal.independentConfigServer === "absent",
    "Completed release handoff and administrator inputs required",
  );
  if (site.managedClaudeMigration || seal.managedClaudeMigration) {
    const pin = readFrozenExecutableReleasePin(site);
    need(pin && isDeepStrictEqual(pin, seal.managedClaudeMigration),
      "The executable migration does not match the stopped-state seal");
    const state = JSON.parse(readFileSync(join(site.stateDir, "state.json"), "utf8"));
    assertFrozenExecutableMigration(site, { state });
  }
  auditBalances(site.hostProfile);
  need(
    sha(readFileSync(join(site.candidate, "orca-plugin.json"))) ===
      site.manifestHash,
    "Plugin identity changed",
  );
  const dataPath = join(site.stateDir, "conversations.sqlite");
  need(
    identity(dataPath) === site.sqliteId &&
      realpathSync(launch.executableIdentity.realpath) ===
        launch.executableIdentity.realpath &&
      lstatSync(launch.executableIdentity.realpath).size ===
        launch.executableBytes,
    "Original ledger or restricted executable unavailable",
  );
  interlock = writerExclusion(site.stateDir);
  // Everything before createAtomicPlugin is pre-mutation. Compare the stopped
  // originals with the actual backup files under the legacy exclusion.
  try {
    current();
    if (site.atomicPredecessor) assertAtomicHandoff(site);
    for (const name of ["state.json", "conversations.sqlite", ...(site.initialSchema === 6 ? ["credential-intents.json"] : [])]) {
      const backed = sha(readFileSync(join(site.backup, name)));
      need(
        seal.files[name] === backed &&
          backed === sha(readFileSync(join(site.stateDir, name))),
        "Stopped-state originals do not match the release backup",
      );
    }
    if (site.recoveredR8 || ["r7","r8","r9","r10","r11-selection"].includes(site.atomicPredecessor?.release))
      need(Array.isArray(seal.connectedBeforeStop), "Missing sealed connection observation");
    const checkStagedSeal = () => {
      const observed = stagedStopEvidence(site);
      need(seal.stagedPredecessorSha === observed.hash,
        "Sealed predecessor observation changed");
      return observed.artifactsSha256;
    };
    if (site.admissionGate) checkStagedSeal();
    const resolver = createOwnerDomainResolver({
      verifyPlatformEvidence: (e) => {
        current();
        return e === host;
      },
      verifyMigrationEvidence: (e) => {
        current();
        return e === site;
      },
    });
    const domain = await resolver.resolveOwnerDomain({
      namespaceOwnerRoot: site.stateDir,
      stateDirectory: site.stateDir,
    });
    const qualification = resolver.qualifyOwnerDomain({
      domain,
      platformEvidence: host,
      migrationEvidence: site,
    });
    const issuer = createCredentialBootstrapIssuer({
      verifyPreJournalSettlementEvidence(e, ctx) {
        current();
        return e === site && ctx.namespaceRoot === site.stateDir;
      },
    });
    // Do not turn a lost loader ACK or reload into another live startup.
    writeFileSync(
      join(site.stage, "candidate-attempt.json"),
      JSON.stringify({
        pid: process.pid,
        birth: process.uptime(),
        hostPid: process.ppid,
      }),
      { flag: "wx", mode: 0o600 },
    );
    // The operator's read-only record-candidate step binds the actual
    // writer pair before the panel may initiate any account or model action.
    function assertOwnerPilotSiteCurrent() {
      try {
        current();
        const state = JSON.parse(readFileSync(join(site.stateDir,"state.json")));
        assertRecordedCandidate(site, process.pid, state);
      } catch (error) {
        if (["pilot_handoff_unconfirmed","pilot_site_identity_changed","pilot_site_roster_changed","pilot_feishu_unavailable"].includes(error.code))
          throw error;
        throw Object.assign(Error("pilot_site_identity_changed"), {code:"pilot_site_identity_changed"});
      }
    }
    const publishedHost = Object.freeze({
      ...host,
      panels: Object.freeze({
        ...host.panels,
        handle(name, fn) {
          if (!["start-owner-pilot","prepare-owner-pilot-successor","prepare-independent-owner-pilot"].includes(name)) return host.panels.handle(name, fn);
          return host.panels.handle(name, (...args) => {
            assertOwnerPilotSiteCurrent();
            return fn(...args);
          });
        },
      }),
    });
    // 私有日报的写者身份裁定：只有持有 writerExclusion 互斥的 owner-pilot
    // 本代进程生成日报；fallback 回退入口（owner-pilot-fallback.mjs）显式不
    // 传该选项——切换期任何时刻至多一个执行者结算，回退期日报暂停（marker
    // 在两包共用的 cingcing-retrospective 目录里持久化，回退期积压的日子由
    // 回补窗口如实处理，绝不静默跨日）。候选接纳（admit-candidate）之前，
    // Runtime 的 tick 不调度本任务：日报只属于已获准处理业务的这一代。
    plugin = createAtomicPlugin(publishedHost, {
      assertOwnerPilotSiteCurrent,
      ...(site.independentR10Operation && {recoveredOwnerOperationId: site.independentR10Operation}),
      ...(site.independentR9Operation && {recoveredOwnerOperationId: site.independentR9Operation}),
      ...(site.recoveredR8 && {recoveredOwnerOperationId:site.recoveredR8.operationId}),
      domain,
      qualification,
      bootstrapIssuer: issuer,
      issueBootstrapProof: (owner) =>
        issuer.issue({ owner, domain, evidence: site }),
      connectionFactory: (input) =>
        createIsolatedFeishuAdapter(input, { observeTextEgress: true }),
      ...(site.admissionGate && {
        confirmCandidateAdmission(_state, live) {
          current();
          const writer = JSON.parse(readFileSync(join(site.stage, "candidate-writer.json")));
          const generation = candidateGeneration(site, process.pid, writer.contextPid);
          const artifactsSha256 = checkStagedSeal();
          const state = JSON.parse(readFileSync(join(site.stateDir, "state.json")));
          const claudeLedger = join(site.stateDir, "managed-claude.sqlite");
          const holders = writableHolders(claudeLedger);
          need(identity(claudeLedger) === site.claudeLedgerId &&
            claudeLedgerFileId(state) === sha(site.claudeLedgerId) &&
            holders.length === 1 && holders[0] === process.pid,
            "Original Claude ledger writer changed");
          const connected = checkStagedConnections(site, state, live);
          assertFrozenCreationLedger(site, state);
          writeFileSync(join(site.stage, "candidate-complete.json"), JSON.stringify({
            generation, roster: site.activeProjects, connected, artifactsSha256, recordedAt: Date.now(),
          }) + "\n", { flag: "wx", mode: 0o600 });
        },
      }),
      ownerPilotStartupInputs: {
        sourceCommit: launch.buildSourceCommit,
        stableAdministratorInputs: seal.stableAdministratorInputs,
        independentConfigServer: seal.independentConfigServer,
      },
      ...(site.managedGroupRouting ? { managedGroupRouting: site.managedGroupRouting } : {}),
      ...(site.managedClaudeRouting ? { managedClaudeRouting: site.managedClaudeRouting } : {}),
      ...(site.managedClaudeMigration && {
        assertManagedClaudeExecutable(binary) {
          assertPinnedExecutableLaunch(site, binary);
        },
      }),
      ...(site.ownerPilotSettlementSite ? { ownerPilotSettlementSite: site.ownerPilotSettlementSite } : {}),
    }, { dailyRetrospective: true });
  } catch (error) {
    if (!plugin) interlock.release();
    throw error;
  }
  try {
    await plugin.ready;
  } catch (error) {
    if (error.code === "atomic_owner_busy") interlock.release();
    throw error;
  }
}
export async function deactivate() {
  if (!plugin) return;
  await plugin.close();
  interlock.release();
}
