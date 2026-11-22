// Disposable, build-time-pinned Orca loader rehearsal. Never included in a release.
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import {
  createAtomicPlugin,
  createIsolatedFeishuAdapter,
} from "../../src/main.mjs";
import { createOwnerDomainResolver } from "../../src/plugin-owner-domain.mjs";
import { createCredentialBootstrapIssuer } from "../../src/credential-bootstrap.mjs";
import { CODEX_RESTRICTED_170_LAUNCH } from "../../src/codex-restricted-app-server-profile.mjs";

const spec = __CINGCING_PRIVATE_REHEARSAL__;
const stateDirectory = join(spec.home, ".local", "share", "cingcing");
const lockPath = join(stateDirectory, "worker.lock");
let plugin, fd, ingressHandler;
const unavailable = () => {
  throw new Error("Private rehearsal binding unavailable");
};
const same = (left, right) => left.dev === right.dev && left.ino === right.ino;
function platform() {
  return (
    process.ppid === spec.supervisor &&
    process.versions.electron &&
    realpathSync(homedir()) === spec.home &&
    process.argv[1] === spec.loader &&
    lstatSync(spec.home).ino === spec.homeInode
  );
}
function exclusive() {
  return (
    fd !== undefined &&
    same(fstatSync(fd), lstatSync(lockPath)) &&
    readFileSync(lockPath, "utf8") === String(process.pid)
  );
}
function release() {
  if (!exclusive()) unavailable();
  unlinkSync(lockPath);
  closeSync(fd);
  fd = undefined;
}
export default async function activate(host) {
  if (
    !platform() ||
    createHash("sha256").update(readFileSync(spec.loader)).digest("hex") !==
      spec.loaderDigest
  )
    unavailable();
  fd = openSync(
    lockPath,
    constants.O_WRONLY |
      constants.O_EXCL |
      constants.O_CREAT |
      constants.O_NOFOLLOW,
    0o600,
  );
  writeFileSync(fd, String(process.pid));
  // No request to the real host secrets backend is possible in this rehearsal.
  // The real worker API still owns panel registrations and status bar requests.
  const readonlyHost = Object.freeze({
    ...host,
    host: Object.freeze({
      has: host.host.has,
      async call(name, input) {
        if (name === "secrets.get") {
          const seeded =
            input?.key === "token:pilot-lab" ||
            input?.key === "token:ordinary-lab";
          return { value: seeded ? "7".repeat(64) : null };
        }
        if (name === "statusBar.update") return host.host.call(name, input);
        unavailable();
      },
    }),
  });
  const resolver = createOwnerDomainResolver({
    verifyPlatformEvidence: (e) => e === host && !!platform(),
    verifyMigrationEvidence: (e) => e === readonlyHost && exclusive(),
  });
  const domain = await resolver.resolveOwnerDomain({
    namespaceOwnerRoot: stateDirectory,
    stateDirectory,
  });
  const qualification = resolver.qualifyOwnerDomain({
    domain,
    platformEvidence: host,
    migrationEvidence: readonlyHost,
  });
  const bootstrapIssuer = createCredentialBootstrapIssuer({
    verifyPreJournalSettlementEvidence: (e) =>
      e === readonlyHost && !!platform() && exclusive(),
  });
  plugin = createAtomicPlugin(
    readonlyHost,
    {
      domain,
      qualification,
      bootstrapIssuer,
      issueBootstrapProof: (owner) =>
        bootstrapIssuer.issue({ owner, domain, evidence: readonlyHost }),
      connectionFactory: createIsolatedFeishuAdapter,
      ownerPilotStartupInputs: {
        sourceCommit: CODEX_RESTRICTED_170_LAUNCH.buildSourceCommit,
        stableAdministratorInputs: true,
        independentConfigServer: "absent",
      },
    },
    { native: null },
  );
  let live;
  try {
    live = await plugin.ready;
  } catch (error) {
    if (error.code === "atomic_owner_busy") release(); // Actual Owner was never acquired.
    throw error;
  }
  // Only this static test event is reachable in the private package.
  ingressHandler = host.panels.handle("rehearse-inbound", async () => {
    await live.recovery;
    const id = "ordinary-lab";
    const event = {
      source: "feishu",
      actorId: "lab-owner",
      senderType: "user",
      chatId: "lab-other-dm",
      chatType: "p2p",
      eventId: "rehearsal-event",
      messageId: "rehearsal-inbox-post-cutover",
      text: "private rehearsal",
    };
    const result = await live.runtime.incoming(id, event);
    const state = live.store.snapshot();
    const delivery = state.deliveries.find(
      (row) =>
        row.projectId === id && row.source?.messageId === event.messageId,
    );
    // With no Feishu credentials this target cannot flush. Exercise the same
    // original ContextJournal writer that flush uses, including its dedupe.
    const fact = await live.runtime.contextJournal.record(
      state.projects.find((row) => row.id === id),
      delivery,
    );
    return {
      status: result.status,
      deliveryId: delivery.id,
      messageId: fact.messageId,
      taskId: fact.taskId,
    };
  });
}
export async function deactivate() {
  ingressHandler?.dispose();
  await plugin.close();
  release();
}
