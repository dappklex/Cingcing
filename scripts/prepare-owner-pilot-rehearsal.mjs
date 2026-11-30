// Prepare an executable bundle confined to an existing disposable Orca profile.
import { buildOwnerCutoverEntry } from "./fixtures/build-owner-cutover-entry.mjs";
import {
  cp,
  lstat,
  mkdir,
  realpath,
  rename,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { Store, applyDecision, createProject } from "../src/core.mjs";
import {
  reviewedLogin,
  reviewedTrial,
} from "../src/managed-owner-pilot-contract.mjs";
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const [folder, pid] = process.argv.slice(2);
const dir = await realpath(folder);
const home = await realpath(join(dir, "home"));
if (
  !/^\/private\/tmp\/cingcing-pilot-cutover-[\w.-]+$/.test(dir) ||
  home !== join(dir, "home") ||
  (await lstat(dir)).mode % 512 !== 0o700 ||
  (await lstat(dir)).uid !== process.getuid() ||
  !Number.isSafeInteger(Number(pid)) ||
  Number(pid) <= 1
)
  throw Error(
    "Expected a private temporary rehearsal profile and its running Orca PID",
  );
const loader =
  "/Applications/Orca.app/Contents/Resources/app.asar.unpacked/out/main/plugin-host-entry.js";
const command = execFileSync("/bin/ps", ["-p", pid, "-o", "command="], {
  encoding: "utf8",
});
if (
  !command.startsWith("/Applications/Orca.app/Contents/MacOS/Orca ") ||
  !command.includes("--user-data-dir=" + join(dir, "user-data"))
)
  throw Error("Wrong Orca supervisor");
const candidate = join(dir, "candidate");
await mkdir(candidate, { mode: 0o700 }); // Never overwrite a prior run.
await cp(join(dir, "rollback"), candidate, { recursive: true });
await buildOwnerCutoverEntry({
  root,
  home,
  supervisor: Number(pid),
  loader,
  candidate,
});
// A separate approved root prevents an old scope reviving at rollback.
const rollbackHost = join(dir, "rollback-host");
await mkdir(rollbackHost, { mode: 0o700 });
await cp(join(dir, "rollback"), rollbackHost, { recursive: true });
await rename(
  join(rollbackHost, "main.mjs"),
  join(rollbackHost, "legacy-main.mjs"),
);
await writeFile(
  join(rollbackHost, "main.mjs"),
  `import {homedir} from "node:os";
import {realpathSync} from "node:fs";
import legacy, {deactivate} from "./legacy-main.mjs";
export {deactivate};
export default function activate(host) {
  if (process.ppid !== ${Number(pid)} || realpathSync(homedir()) !== ${JSON.stringify(home)})
    throw Error("Wrong private rehearsal host");
  return legacy({...host, host: {has:host.host.has, async call(name,input) {
    if (name === "secrets.get") return {value:["token:pilot-lab","token:ordinary-lab"].includes(input?.key) ? "7".repeat(64) : null};
    if (name === "statusBar.update") return host.host.call(name,input);
    throw Error("Private fallback refuses external operations");
  }}});
}
`,
  { flag: "wx", mode: 0o600 },
);
const stateDir = join(home, ".local/share/cingcing");
await mkdir(stateDir, { recursive: true, mode: 0o700 });
for (const id of ["pilot-lab", "ordinary-lab"])
  await mkdir(join(home, "workspaces", id), { recursive: true, mode: 0o700 });
const store = new Store(join(stateDir, "state.json"));
await store.load();
await store.transact((s) => {
  if (s.projects.length) throw Error("Refusing to seed an existing Core");
  for (const projectId of ["pilot-lab", "ordinary-lab"]) {
    const project = createProject({
      id: projectId,
      name: projectId,
      workspacePath: join(home, "workspaces", projectId),
      worktreeId: "isolated-" + projectId,
      terminalHandle: "unavailable-lab-terminal",
      harness: "codex",
      ownerId: "lab-owner",
      appId: "app-" + projectId,
      introductionEstablished: true,
    });
    s.projects.push(project);
    if (projectId !== "pilot-lab") continue;
    const { workspacePath, worktreeId, terminalHandle, harness } = project;
    const target = {
      id: "owner",
      workspacePath,
      worktreeId,
      terminalHandle,
      harness,
    };
    project.nativeSessions = {
      owner: {
        terminalHandle,
        anchor: {
          version: 1,
          workspacePath,
          worktreeId,
          harness,
          providerKey: "session_id",
          providerId: "00000000-0000-4000-8000-000000000001",
          transcriptPath: join(home, "synthetic.jsonl"),
        },
      },
    };
    const now = Date.now();
    for (const card of [reviewedTrial, reviewedLogin]) {
      const messageId = "lab-" + card.id,
        eventId = "event-" + card.id;
      const value = {
        projectId,
        decisionId: card.id,
        version: card.version,
        choice: card.choice,
      };
      s.decisions.push({
        id: card.id,
        projectId,
        version: 1,
        title: "Rehearsal",
        target,
        messageId,
        options: card.optionIds.map((id) => ({ id, label: id })),
        status: "pending",
        createdAt: now - 2000,
        expiresAt: now + 60000,
      });
      s.messages.push({
        id: "out-" + card.id,
        projectId,
        direction: "outbound",
        kind: "decision",
        decisionId: card.id,
        target,
        status: "sent",
        externalId: messageId,
        sentAt: now - 1000,
      });
      if (
        applyDecision(
          s,
          {
            ...value,
            actorId: project.ownerId,
            eventId: projectId + ":card:" + eventId,
          },
          now,
        ).status !== "applied"
      )
        throw Error("Failed to prepare original card fixture");
      s.messages.push({
        id: "in-" + card.id,
        projectId,
        direction: "inbound",
        kind: "decision",
        target,
        status: "received",
        createdAt: now,
        source: {
          eventId,
          messageId,
          chatId: "lab-dm",
          actorId: project.ownerId,
          value,
        },
      });
    }
  }
  s.contextService = {
    nodeExecutable: process.execPath,
    projectIds: ["pilot-lab", "ordinary-lab"],
    status: "ready",
  };
});
console.log(
  JSON.stringify({ candidate, rollback: join(dir, "rollback"), stateDir }),
);
