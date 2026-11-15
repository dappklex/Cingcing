// Dedicated fixed controlled child. Production has no entry/factory/env override.
import { ConversationStore } from "../../src/conversation-store.mjs";
import { randomUUID, createHash } from "node:crypto";
import { fork } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createContextControl } from "../../src/context-control.mjs";
import { createManagedProviderConfig } from "../../src/managed-provider-config.mjs";
import { buildCodexInput } from "../../src/codex-managed.mjs";
import {
  AUTHORITY_CHANNEL,
  MANAGED_ROUTE_CHANNEL,
  validateManagedRouteFrame,
  validateManagedRouteReply,
  publicControlError,
} from "../../src/context-protocol.mjs";
if (process.argv[2] === "provider") {
  // Synthetic provider has no SDK/auth/model/network. It supplies real OS exit
  // and IPC close receipts to the real registry; no emitted fake exit flags.
  process.on("message", (m) => {
    if (m === "stop") process.disconnect();
  });
  process.on("disconnect", () => process.exit(0));
} else {
  const bootId = randomUUID(),
    scope = { projectId: "p", channelId: "private:chat", agentId: "owner" };
  let holdDispatchRoute = false,
    holdRoute = false,
    completeTurn,
    holdAck = false,
    holdAttach = false,
    holdClose = false,
    closeRequested = false,
    orphanClose = false,
    closeId,
    physicalRelease;
  const inputs = [];
  let opens = 0,
    submits = 0,
    control,
    store,
    providerChild;
  const routeQueued = [],
    queued = [],
    active = new Set(),
    retired = new Set(),
    tokens = new Set(),
    grantScopes = new Map(),
    grantFences = new Map();
  const scopeKey = (s) => JSON.stringify([s.projectId, s.channelId, s.agentId]);
  const service = {
    endpoint: "fixture-no-network",
    grant(s) {
      if (grantFences.get(scopeKey(s))) throw Error("synthetic scope denied");
      const token = randomUUID();
      tokens.add(token);
      grantScopes.set(token, { ...s });
      return token;
    },
    revoke(t) {
      tokens.delete(t);
      grantScopes.delete(t);
    },
    revokeChannel() {
      tokens.clear();
      grantScopes.clear();
    },
    async close() {},
  };
  const post = (m) => {
    if (process.connected) process.send(m);
  };
  const finish = () => {
    post({ id: closeId, result: orphanClose ? { state: "orphaned" } : true });
    setImmediate(() => process.disconnect());
  };
  process.on("message", (m) => {
    if (m?.fixtureId) {
      if (m.op === "holdDispatchRoute") holdDispatchRoute = true;
      if (m.op === "loseDispatchReply") {
        holdDispatchRoute = false;
        for (let i = routeQueued.length - 1; i >= 0; i--)
          if (routeQueued[i].action === "dispatch") {
            const { result, ...header } = routeQueued.splice(i, 1)[0];
            post({
              ...header,
              error: {
                code: "context_control_failed",
                outcome: "outcome_unknown",
              },
            });
          }
      }
      if (m.op === "holdRoute") holdRoute = true;
      if (m.op === "complete") completeTurn?.();
      if (m.op === "releaseRoute") {
        holdRoute = false;
        for (const r of routeQueued.splice(0)) post(r);
      }
      if (m.op === "badRoute")
        for (const r of routeQueued)
          for (const patch of [
            { bootId: "foreign" },
            { nonce: "foreign" },
            { activationId: "foreign" },
            { attachmentId: "foreign" },
            { version: 2 },
            { extra: "unknown" },
          ])
            post({ ...r, ...patch });
      if (m.op === "orphanClose") orphanClose = true;
      if (m.op === "holdAck") holdAck = true;
      if (m.op === "holdAttach") holdAttach = true;
      if (m.op === "releaseAttach") {
        holdAttach = false;
        for (let i = queued.length - 1; i >= 0; i--)
          if (queued[i].action === "attach") post(queued.splice(i, 1)[0]);
      }
      if (m.op === "releaseAck") {
        holdAck = false;
        for (const ack of queued.splice(0)) post(ack);
      }
      if (m.op === "badAck")
        for (const ack of queued)
          for (const patch of [
            { bootId: randomUUID() },
            { nonce: randomUUID() },
            { attachmentId: randomUUID() },
            { digest: "0".repeat(64) },
            { extra: "unsupported" },
          ])
            post({ ...ack, ...patch });
      if (m.op === "holdClose") holdClose = true;
      post({
        fixtureId: m.fixtureId,
        data: {
          routeQueued: routeQueued.length,
          active: active.size,
          retired: retired.size,
          closeRequested,
          opens,
          submits,
          inputs,
          tokens: tokens.size,
          providerAlive:
            !!providerChild &&
            providerChild.exitCode === null &&
            providerChild.signalCode === null,
        },
      });
      if (m.op === "releaseClose") {
        holdClose = false;
        physicalRelease?.();
        if (closeRequested && !providerChild) finish();
      }
      return;
    }
    if (m?.channel === MANAGED_ROUTE_CHANNEL) {
      try {
        validateManagedRouteFrame(m);
      } catch {
        return;
      }
      const head = {
        channel: MANAGED_ROUTE_CHANNEL,
        version: 1,
        bootId,
        nonce: m.nonce,
        action: m.action,
        activationId: m.activationId,
        attachmentId: m.attachmentId,
      };
      const reply = (value) => {
        const packet = { ...head, ...value };
        validateManagedRouteReply(packet);
        if (holdRoute || (holdDispatchRoute && packet.action === "dispatch"))
          routeQueued.push(packet);
        else post(packet);
      };
      void Promise.resolve()
        .then(() => control.managedRouteFrame(m))
        .then(
          (result) => reply({ result }),
          (e) => reply({ error: publicControlError(e) }),
        )
        .catch(() => {});
      return;
    }
    if (m?.channel === AUTHORITY_CHANNEL) {
      try {
        const ack = control.authorityFrame(m);
        if (ack.ok) {
          if (m.action === "attach") active.add(m.attachmentId);
          else {
            active.delete(m.attachmentId);
            retired.add(m.attachmentId);
          }
        }
        if (
          (holdAck && m.action === "retire") ||
          (holdAttach && m.action === "attach")
        )
          queued.push(ack);
        else post(ack);
      } catch {}
      return;
    }
    if (m?.action === "init") {
      store = new ConversationStore(m.args.databasePath);
      store.registerAgent({ projectId: "p", agentId: "owner" });
      store.registerChannel({
        ...scope,
        kind: "private",
        mainAgentId: "owner",
      });
      const workspace = join(dirname(m.args.databasePath), "workspace");
      const providerConfig = createManagedProviderConfig({
        mode: "fixture",
        authorizedWorkspaces: [workspace],
        profiles: [
          {
            id: "profile",
            mode: "fixture",
            executable: "/synthetic-fixture",
            model: "synthetic",
            contractVersion: "contract-v1",
            contract: "Synthetic fixed contract",
          },
        ],
        buildCodexInput,
      });
      control = createContextControl({
        store,
        service,
        authorityBoot: bootId,
        scopeGrantBinding({ service: source, scope: s }) {
          if (source !== service || grantFences.has(scopeKey(s)))
            throw Error("synthetic producer mismatch");
          const inventory = [...grantScopes]
            .filter(([, g]) => scopeKey(g) === scopeKey(s))
            .map(([token, scope]) => ({ token, scope }));
          grantFences.set(scopeKey(s), false);
          return {
            inventory,
            fence() {
              grantFences.set(scopeKey(s), true);
              for (const [token, g] of grantScopes)
                if (scopeKey(g) === scopeKey(s)) {
                  grantScopes.delete(token);
                  tokens.delete(token);
                }
            },
          };
        },
        managedOptions: {
          providerConfig,
          policy: { check() {} },
          providerFactory: async (options) => {
            opens++;
            const threadId = "synthetic-" + opens;
            providerChild = fork(fileURLToPath(import.meta.url), ["provider"], {
              execPath: process.execPath,
              execArgv: [],
              stdio: ["ignore", "ignore", "ignore", "ipc"],
              env: { LANG: "C.UTF-8" },
            });
            const child = providerChild;
            options.processRegistry.track({ role: "app-server", child });
            let listener;
            return {
              capabilities: {
                providerVersion: "0.167.0",
                ownedThread: true,
                tools: true,
                images: false,
                resume: false,
              },
              readTurn: () => ({ status: "ready", threadId }),
              subscribe(fn) {
                listener = fn;
                return () => {
                  listener = null;
                };
              },
              submit(items) {
                if (inputs.length < 2) {
                  const parsed = JSON.parse(items[0].text);
                  inputs.push({
                    itemCount: items.length,
                    type: items[0].type,
                    keys: Object.keys(parsed).sort(),
                    currentKeys: Object.keys(parsed.current).sort(),
                    bodyHash: createHash("sha256")
                      .update(parsed.current.body)
                      .digest("hex"),
                    bodyBytes: Buffer.byteLength(parsed.current.body),
                    referenceCount: parsed.references.length,
                    wireBytes: Buffer.byteLength(JSON.stringify(items)),
                  });
                }
                submits++;
                listener?.({
                  status: "accepted",
                  threadId,
                  turnId: "synthetic-actual-turn-" + submits,
                });
                return new Promise((resolve) => {
                  const turnId = "synthetic-actual-turn-" + submits;
                  completeTurn = () => {
                    const terminal = {
                      status: "completed",
                      threadId,
                      turnId,
                      text: "Synthetic fixed result",
                    };
                    listener?.(terminal);
                    resolve(terminal);
                  };
                });
              },
              async close() {
                if (holdClose)
                  await new Promise((resolve) => {
                    physicalRelease = resolve;
                  });
                await new Promise((resolve) => {
                  child.once("close", resolve);
                  child.send("stop");
                });
              },
            };
          },
        },
      });
      post({ id: m.id, result: { endpoint: service.endpoint, bootId } });
      return;
    }
    if (m?.action === "close") {
      closeRequested = true;
      closeId = m.id;
      void control.close().then(
        async () => {
          store.close();
          if (holdClose)
            await new Promise((resolve) => {
              physicalRelease = resolve;
            });
          finish();
        },
        (e) => post({ id: m.id, error: publicControlError(e) }),
      );
      return;
    }
    void control.handle(m.action, m.args).then(
      (result) => post({ id: m.id, result: result ?? null }),
      (e) => post({ id: m.id, error: publicControlError(e) }),
    );
  });
  process.on("disconnect", () => {
    providerChild?.kill("SIGTERM");
    process.exit(0);
  });
}
