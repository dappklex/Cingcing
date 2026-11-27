// Actual original worker + controlled fake app-server. No live producer.
import { readFile, writeFile } from "node:fs/promises";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import * as processModule from "../../src/context-process.mjs";
import { createManagedPilotProfiles } from "../../src/managed-pilot-profile.mjs";
import {
  createManagedInteractiveAuthSource,
  claimManagedInteractiveAuthSource,
} from "../../src/managed-interactive-auth-source.mjs";
import { profileRecord } from "./managed-pilot-fixture.mjs";
import { interactiveSourceFixture } from "./managed-interactive-auth-fixture.mjs";
const executable = fileURLToPath(
  new URL("../fixtures/codex-interactive-app-server.mjs", import.meta.url),
);
export async function workerInteractiveFixture(
  t,
  mode = "worker-normal",
  options = {},
) {
  const profiles =
    options.profiles ??
    createManagedPilotProfiles({
      records: [
        profileRecord({
          executableIdentity: {
            realpath: executable,
            sha256: createHash("sha256")
              .update(await readFile(executable))
              .digest("hex"),
          },
        }),
      ],
    });
  const f = await interactiveSourceFixture(t, {
      realWorker: true,
      workerEntry: options.workerEntry,
      profiles,
      observeWorker: options.observeWorker,
      workerPreload: options.workerPreload,
    }),
    challenges = [];
  await writeFile(
    join(f.workspace, ".interactive-mode.json"),
    JSON.stringify({ mode }),
  );
  const source = createManagedInteractiveAuthSource({
    ...f.options,
    ...(options.accountSelection ?? {}),
    onChallenge(v) {
      challenges.push(v);
      if (options.onChallenge) return options.onChallenge(v, f);
      writeFileSync(
        join(f.workspace, ".interactive-user-verified"),
        "synthetic user completion",
      );
    },
  });
  const auth = claimManagedInteractiveAuthSource({
    source,
    service: f.service,
  });
  f.sources.add(auth);
  const scope = f.record.scope;
  await f.service.control("registerAgent", {
    projectId: scope.projectId,
    agentId: scope.agentId,
  });
  await f.service.control("registerChannel", {
    projectId: scope.projectId,
    channelId: scope.channelId,
    kind: "private",
    mainAgentId: scope.agentId,
  });
  return {
    ...f,
    challenges,
    source,
    auth,
    async declare() {
      return processModule
        .claimContextInteractiveAuthService(f.service)
        .declare(source);
    },
    async enroll() {
      return f.service.control("managedEnroll", {
        scope,
        approvalId: "approval",
        authorizationVersion: 3,
        workspacePath: f.workspace,
        providerProfileId: "profile",
        origin: "new-owned",
        accessMode: "read-only",
        audience: "new",
      });
    },
    async dispatch(enrollmentId, sourceKey, body) {
      return f.service.control("managedDispatch", {
        enrollmentId,
        authorizationVersion: 3,
        sourceKey,
        actorId: "human",
        body,
        references: [],
        target: { ownerId: "human", endpointId: "endpoint-local-ref" },
      });
    },
    async trace() {
      let text;
      try {
        text = await readFile(
          join(f.workspace, ".interactive-trace.jsonl"),
          "utf8",
        );
      } catch (e) {
        if (e.code === "ENOENT") return [];
        throw e;
      }
      return text.trim().split("\n").filter(Boolean).map(JSON.parse);
    },
  };
}
