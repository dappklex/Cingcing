import { independentLoginRenewal } from "./managed-owner-pilot-contract.mjs";
import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import { isAbsolute } from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { isDeepStrictEqual, types } from "node:util";
import {
  claimManagedAuthorityAttachment,
  claimManagedAuthorityInteractiveProfile,
} from "./managed-authority-relay.mjs";
import { pilotShape, pilotId } from "./managed-pilot-profile.mjs";
import { claimManagedInteractiveAuthSource, managedInteractiveAuthDeadline } from "./managed-interactive-auth-source.mjs";
import {
  INTERACTIVE_AUTH_CHANNEL,
  nextSelectionStage,
  interactiveAuthFrame,
  interactiveAuthWire,
} from "./managed-interactive-auth-protocol.mjs";
import {
  validateControl,
  publicControlError,
  controlError,
  AUTHORITY_CHANNEL,
  validateAuthorityFrame,
  MANAGED_ROUTE_CHANNEL,
  validateManagedRouteFrame,
  validateManagedRouteReply,
  MANAGED_OUTBOUND_READY_CHANNEL,
  validateManagedOutboundReady,
  validManagedRouteSourceKey,
} from "./context-protocol.mjs";

import { createManagedOutboundFork } from "./context-outbound-fork.mjs";
import { MANAGED_OUTBOUND_CHANNEL } from "./managed-outbound-protocol.mjs";
import { claimForkManagedOutboundSenderDrain } from "./managed-outbound-fork-sender.mjs";

const authorityServices = new WeakMap();
const interactiveServices = new WeakMap();
export function claimContextInteractiveAuthService(service) {
  const port = interactiveServices.get(service);
  if (!port) throw controlError("policy_unavailable");
  return port;
}
const managedRouteServices = new WeakMap();
const managedOutboundSourceServices = new WeakMap();
// No waiting beyond the existing 15-minute managed session lease budget.
const outboundReadyMs = 900000;

// Internal lineage only. These handles do not certify readiness or permission.
export function claimContextManagedOutboundSource(input) {
  if (
    !pilotShape(input, ["service", "routeAssociation", "sourceKey"]) ||
    !validManagedRouteSourceKey(input.sourceKey)
  )
    throw controlError("activation_unconfirmed");
  const port = managedOutboundSourceServices.get(input.service);
  if (!port) throw controlError("activation_unconfirmed");
  return port.claim(input.routeAssociation, input.sourceKey);
}
export function readContextManagedOutboundSource(input) {
  if (!pilotShape(input, ["service", "source"]))
    throw controlError("activation_unconfirmed");
  const port = managedOutboundSourceServices.get(input.service);
  if (!port) throw controlError("activation_unconfirmed");
  return port.read(input.source);
}
export function waitContextManagedOutboundReady(input) {
  if (!pilotShape(input, ["service", "source"]))
    throw controlError("activation_unconfirmed");
  const port = managedOutboundSourceServices.get(input.service);
  if (!port) throw controlError("activation_unconfirmed");
  return port.waitReady(input.source);
}
// INTERNAL passive join. Only the original accepted enroll and dispatch
// decisions qualify. Completion and lookup receipts remain reconciliation facts.
export function readContextManagedOutboundEnrollment(input) {
  if (
    !pilotShape(input, [
      "service", "source", "association", "binding", "sourceKey", "packet", "check",
    ])
  )
    throw controlError("activation_unconfirmed");
  const port = managedOutboundSourceServices.get(input.service);
  if (!port) throw controlError("activation_unconfirmed");
  return port.readEnrollment(input);
}

// Internal access on the original factory service AND source handle only.
export function claimContextManagedOutboundBridge(input) {
  if (!pilotShape(input, ["service", "source"]))
    throw controlError("activation_unconfirmed");
  const port = managedOutboundSourceServices.get(input.service);
  if (!port) throw controlError("activation_unconfirmed");
  return port.bridge(input.source);
}

export function bindContextManagedOutboundSender(input) {
  if (!pilotShape(input, ["service", "source", "bridge", "sender"]))
    throw controlError("activation_unconfirmed");
  const port = managedOutboundSourceServices.get(input.service);
  if (!port) throw controlError("activation_unconfirmed");
  return port.bindSender(input);
}

export function assertContextManagedOutboundSourceCurrent(input) {
  if (!pilotShape(input, ["service", "source", "bridge", "owner", "domain"]))
    throw controlError("activation_unconfirmed");
  const port = managedOutboundSourceServices.get(input.service);
  if (!port) throw controlError("activation_unconfirmed");
  port.assertSourceCurrent(input);
}

const capturedThen = Promise.prototype.then;
const NativePromise = Promise,
  routeSpecies = Object.freeze({ [Symbol.species]: NativePromise });
export function claimContextManagedRouteService(service) {
  const port = managedRouteServices.get(service);
  if (!port) throw controlError();
  return port;
}
function routeDeferred() {
  let resolve, reject;
  const promise = new NativePromise((a, b) => {
    resolve = a;
    reject = b;
  });
  Object.defineProperty(promise, "constructor", { value: routeSpecies });
  Reflect.apply(capturedThen, promise, [() => {}, () => {}]);
  return { promise, resolve, reject };
}
function freezeRouteData(value) {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freezeRouteData(child);
    Object.freeze(value);
  }
  return value;
}
// Only a service actually constructed here can supply this private fixed port.
// It exposes no raw postMessage, executable/factory override or public action.
export function claimContextAuthorityService(service) {
  const port = authorityServices.get(service);
  if (!port) throw controlError();
  return port;
}
// After attempting send, absent trustworthy receipt is never retry permission.
const transportError = (message, outcome = "outcome_unknown") =>
  Object.assign(new Error(message), {
    code: "context_control_failed",
    outcome,
  });
export async function startContextProcess({
  databasePath,
  nodeExecutable = process.execPath,
}) {
  if (!isAbsolute(databasePath) || !isAbsolute(nodeExecutable))
    throw new TypeError("Absolute service paths required");
  const child = fork(
    fileURLToPath(new URL("./context-worker.mjs", import.meta.url)),
    [],
    {
      execPath: nodeExecutable,
      execArgv: [],
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      env: { PATH: process.env.PATH ?? "", LANG: "C.UTF-8" },
    },
  );
  const pending = new Map(),
    authorityPending = new Map(),
    managedPending = new Map(),
    managedRecords = new Map(),
    managedAssociations = new WeakMap();
  let managedBytes = 0;
  const senderDrains = [];
  let outboundClosing = false,
    readyClosing = false;
  const post = child.send.bind(child);
  const outbound = createManagedOutboundFork({
    post,
    alive: () => !stopped && !closing && child.connected,
  });
  const authSources = new Map(),
    authBySource = new WeakMap();
  let bootId,
    childClosed = false,
    closeAcknowledged = false,
    finishPhysical;
  const physical = new Promise((resolve) => {
    finishPhysical = resolve;
  });
  Object.defineProperty(physical, "constructor", {
    value: Object.freeze({ [Symbol.species]: Promise }),
  });
  Reflect.apply(capturedThen, physical, [() => {}, () => {}]);
  const physicalCheck = () => {
    if (childClosed && closeAcknowledged) finishPhysical();
  };
  child.once("close", () => {
    childClosed = true;
    managedClosed();
    physicalCheck();
  });
  let stopped = false;
  function terminate() {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null)
      return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timers = [];
      const done = () => {
        for (const timer of timers) clearTimeout(timer);
        resolve();
      };
      child.once("exit", done);
      timers.push(setTimeout(() => child.kill("SIGTERM"), 2000));
      timers.push(setTimeout(() => child.kill("SIGKILL"), 4000));
      timers.push(
        setTimeout(() => {
          child.removeListener("exit", done);
          reject(transportError("Context service termination unconfirmed"));
        }, 6000),
      );
    });
  }
  const fail = () => {
    stopped = true;
    fenceReady();
    outbound.lost();
    for (const r of authSources.values()) authFence(r);
    for (const p of managedPending.values())
      p.rejectDecision(
        controlError("context_control_failed", "outcome_unknown"),
      );
    for (const p of authorityPending.values()) {
      clearTimeout(p.timer);
      p.decide(false);
    }
    // Unknown originals remain retained separately from the bounded decision.
    // Only actual acknowledged close + ChildProcess close releases physical.

    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(
        transportError(
          "Context service unavailable; mutation outcome may be uncertain",
        ),
      );
    }
    pending.clear();
  };
  child.on("error", fail);
  child.on("exit", fail);
  child.on("disconnect", fail);
  child.on("message", (message) => {
    if (message?.channel === MANAGED_OUTBOUND_CHANNEL) {
      outbound.receive(message);
      return;
    }
    if (message?.channel === INTERACTIVE_AUTH_CHANNEL) {
      authMessage(message);
      return;
    }
    if (message?.channel === MANAGED_ROUTE_CHANNEL) {
      managedReply(message);
      return;
    }
    if (message?.channel === MANAGED_OUTBOUND_READY_CHANNEL) {
      managedReady(message);
      return;
    }
    if (message?.channel === AUTHORITY_CHANNEL) {
      const p = authorityPending.get(message.nonce);
      if (!p) return;
      if (
        Object.getPrototypeOf(message) !== Object.prototype ||
        Object.keys(message).length !== 7 ||
        message.bootId !== bootId ||
        message.attachmentId !== p.frame.attachmentId ||
        message.action !== p.frame.action ||
        message.digest !== p.digest ||
        message.ok !== true
      )
        return;
      clearTimeout(p.timer);
      authorityPending.delete(message.nonce);
      p.decide(performance.now() < p.deadline);
      return;
    }
    const item = pending.get(message?.id);
    if (!item) return;
    pending.delete(message.id);
    clearTimeout(item.timer);
    if (
      !message ||
      Object.keys(message).some(
        (k) => !["id", "error", "result"].includes(k),
      ) ||
      Object.hasOwn(message, "error") === Object.hasOwn(message, "result")
    )
      item.reject(controlError("context_control_failed", "outcome_unknown"));
    else if (Object.hasOwn(message, "error")) {
      const e = publicControlError(message.error);
      const receipt = message.error;
      if (
        !receipt ||
        typeof receipt !== "object" ||
        Array.isArray(receipt) ||
        Object.keys(receipt).some((k) => !["code", "outcome"].includes(k)) ||
        receipt.code !== e.code ||
        !["not_submitted", "outcome_unknown"].includes(receipt.outcome)
      )
        item.reject(controlError("context_control_failed", "outcome_unknown"));
      else item.reject(controlError(e.code, e.outcome));
    } else item.resolve(message.result);
  });
  function rawControl(action, args = {}) {
    try {
      if (action !== "init") validateControl(action, args);
    } catch (e) {
      return Promise.reject(e);
    }
    if (stopped || !child.connected)
      return Promise.reject(
        transportError("Context service unavailable", "not_submitted"),
      );
    if (pending.size >= 100)
      return Promise.reject(
        transportError("Context control queue full", "not_submitted"),
      );
    return new Promise((resolve, reject) => {
      const id = randomUUID();
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(
          transportError(
            "Context control timeout; mutation outcome may be uncertain",
          ),
        );
      }, 10000);
      pending.set(id, { resolve, reject, timer });
      const sendFailed = () => {
        const p = pending.get(id);
        if (p) {
          clearTimeout(timer);
          pending.delete(id);
          p.reject(transportError("Context control transport lost"));
        }
      };
      try {
        post({ id, action, args }, (error) => {
          if (error) sendFailed();
        });
      } catch {
        sendFailed();
      }
    });
  }
  function control(action, args = {}) {
    if (action !== "close") return rawControl(action, args);
    try {
      validateControl(action, args);
      fenceOutboundClose();
    } catch (e) {
      return Promise.reject(e);
    }
    return outbound.claimed() ? closeWithOutbound() : rawControl(action, args);
  }
  let endpoint, ledgerFileId;
  try {
    ({ endpoint, bootId, ledgerFileId } = await rawControl("init", { databasePath }));
  } catch (error) {
    await terminate();
    throw error;
  }
  let closing;
  function fenceOutboundClose() {
    readyClosing = true;
    fenceReady();
    for (const drain of senderDrains) drain();
    outboundClosing = true;
    outbound.fence();
  }
  const acknowledgeClose = (receipt) =>
    receipt === true ||
    (receipt &&
      Object.getPrototypeOf(receipt) === Object.prototype &&
      Object.keys(receipt).length === 1 &&
      receipt.state === "stopped");
  async function closeWithOutbound() {
    if (closing) return closing;
    // Fence and join before caching close or posting any irreversible stop.
    await outbound.drain();
    fenceOutboundClose();
    if (closing) return closing;
    const operation = routeDeferred();
    closing = operation.promise;
    for (const r of authSources.values()) authFence(r);
    let timer;
    void (async () => {
      try {
        const receipt = await rawControl("close");
        closeAcknowledged = acknowledgeClose(receipt);
        physicalCheck();
        if (!closeAcknowledged)
          throw transportError("Context cleanup unconfirmed");
        await Promise.race([
          physical,
          new Promise((_, reject) => {
            timer = setTimeout(
              () => reject(transportError("Context cleanup unconfirmed")),
              10000,
            );
          }),
        ]);
        operation.resolve(receipt);
      } catch (e) {
        operation.reject(e);
      } finally {
        clearTimeout(timer);
      }
    })();
    return closing;
  }
  const service = {
    pid: child.pid,
    endpoint,
    control,
    close() {
      try {
        fenceOutboundClose();
      } catch (error) {
        return Promise.reject(error);
      }
      if (outbound.claimed()) return closeWithOutbound().then(() => undefined);
      for (const r of authSources.values()) authFence(r);
      return (closing ??= (async () => {
        try {
          if (!stopped) {
            const receipt = await rawControl("close");
            closeAcknowledged = acknowledgeClose(receipt);
            physicalCheck();
          }
        } finally {
          await terminate();
        }
      })());
    },
  };
  function authHead(r, action, nonce = randomUUID()) {
    return {
      channel: INTERACTIVE_AUTH_CHANNEL,
      version: 1,
      bootId,
      attachmentId: r.data.attachmentId,
      sourceId: r.data.sourceId,
      nonce,
      action,
    };
  }
  function authPost(r, frame) {
    const canonical = interactiveAuthWire(frame);
    r.port.assertCurrent();
    if (r.closed || stopped || closing || !child.connected)
      throw controlError("policy_unavailable");
    if (
      (frame.action === "challengeReceipt" || frame.action === "scopeChecked") &&
      (!Number.isFinite(r.authDeadline) || Date.now() >= r.authDeadline)
    )
      throw controlError("policy_unavailable");
    if (frame.action === "declare") r.sent = true;
    post(canonical, () => {});
  }
  function authFence(r) {
    if (r.closed) {
      r.port?.close();
      return;
    }
    r.closed = true;
    clearTimeout(r.timer);
    r.port?.close();
    r.pending.reject(
      controlError(
        "policy_unavailable",
        r.sent ? "outcome_unknown" : "not_submitted",
      ),
    );
    if (r.data && !stopped && child.connected) {
      try {
        post(interactiveAuthWire(authHead(r, "revoke")), () => {});
      } catch {}
    }
  }
  function authMessage(input) {
    let frame;
    try {
      frame = interactiveAuthFrame(input);
    } catch {
      return;
    }
    const r = authSources.get(frame.sourceId);
    if (
      !r ||
      r.closed ||
      frame.bootId !== bootId ||
      frame.attachmentId !== r.data.attachmentId
    )
      return;
    if (frame.action === "revoke") {
      authFence(r);
      return;
    }
    if (frame.action === "declared") {
      if (frame.nonce !== r.frame.nonce) return;
      clearTimeout(r.timer);
      if (!frame.ok || performance.now() >= r.deadline) {
        authFence(r);
        return;
      }
      try {
        r.port.assertCurrent();
        if (r.closed || closing || stopped) throw 0;
        r.declared = true;
        r.pending.resolve();
      } catch {
        authFence(r);
      }
      return;
    }
    if (frame.action === "scopeCheck") {
      try {
        if (!r.declared || r.checkingSelection || r.data.binding.approvalId !== independentLoginRenewal ||
            frame.stage !== nextSelectionStage(r.scopeStage) ||
            (frame.stage === "beforeLogin" ? !!r.challenge : !r.challenge?.confirmed || r.challenge.runId !== frame.runId))
          throw controlError("policy_unavailable");
        r.checkingSelection = true;
        r.authDeadline = managedInteractiveAuthDeadline(r.data.profile,frame.grantDeadline);
        r.port.beginRun({runId:frame.runId,grantDeadline:frame.grantDeadline});
        const check = r.port.confirmSelection();
        Reflect.apply(capturedThen, check, [() => {
          try {
            r.checkingSelection = false;
            r.scopeStage = frame.stage;
            authPost(r,{...authHead(r,"scopeChecked",frame.nonce),stage:frame.stage,runId:frame.runId});
          }
          catch { authFence(r); }
        }, () => authFence(r)]);
      } catch { authFence(r); }
      return;
    }
    if (frame.action !== "challenge") return;
    if (r.data.binding.approvalId === independentLoginRenewal && r.scopeStage !== "beforeLogin") {
      authFence(r);
      return;
    }
    // Keep correlation evidence, never the verification code itself. Only an
    // identical original repeat can join without re-invoking the private sink.
    const digest = createHash("sha256")
      .update(JSON.stringify(interactiveAuthWire(frame)))
      .digest("hex");
    if (r.challenge) {
      if (r.challenge.digest === digest) return;
      authFence(r);
      return;
    }
    r.challenge = {
      nonce: frame.nonce,
      runId: frame.runId,
      loginId: frame.loginId,
      digest,
    };
    let job;
    try {
      r.authDeadline = managedInteractiveAuthDeadline(r.data.profile, frame.grantDeadline);
      if (Date.now() >= r.authDeadline) throw 0;
      r.port.assertCurrent();
      r.port.beginRun({
        runId: frame.runId,
        grantDeadline: frame.grantDeadline,
      });
      job = r.port.challenge({
        runId: frame.runId,
        loginId: frame.loginId,
        verificationUrl: frame.verificationUrl,
        userCode: frame.userCode,
      });
    } catch {
      authFence(r);
      return;
    }
    Reflect.apply(capturedThen, job.decision, [
      () => {
        const receipt = {
          ...authHead(r, "challengeReceipt", frame.nonce),
          runId: frame.runId,
          loginId: frame.loginId,
          outcome: "completed",
        };
        try {
          r.challenge.confirmed = true;
          authPost(r, receipt);
        } catch {
          authFence(r);
        }
      },
      () => {
        authFence(r);
      },
    ]);
    // The source owns its original completion independently of this fork's
    // decision/timeout/exit. No Promise wrapper can release that Owner hold.
  }
  interactiveServices.set(
    service,
    Object.freeze({
      assertDeclared(source, attachmentId) {
        const r = authBySource.get(source);
        if (!r?.declared || r.closed || stopped || closing || r.data.attachmentId !== attachmentId)
          throw controlError("policy_unavailable");
        r.port.assertCurrent();
        if (r.closed || stopped || closing) throw controlError("policy_unavailable");
      },
      declare(source) {
        if (!source || typeof source !== "object") {
          const denied = routeDeferred();
          denied.reject(controlError("policy_unavailable"));
          return denied.promise;
        }
        const prior = authBySource.get(source);
        if (prior) {
          try {
            if (prior.closed || stopped || closing || prior.checking) throw 0;
            if (!prior.declared) return prior.pending.promise;
            prior.checking = true;
            try {
              prior.port.assertCurrent();
            } finally {
              prior.checking = false;
            }
            if (prior.closed || stopped || closing) throw 0;
            return prior.pending.promise;
          } catch {
            const denied = routeDeferred();
            denied.reject(controlError("policy_unavailable"));
            return denied.promise;
          }
        }
        const r = { pending: routeDeferred(), closed: false };
        authBySource.set(source, r);
        try {
          if (authSources.size >= 64) throw 0;
          r.port = claimManagedInteractiveAuthSource({ source, service });
          r.data = r.port.declaration;
          if (
            r.closed ||
            r.data.bootId !== bootId ||
            authSources.has(r.data.sourceId) ||
            closing ||
            stopped
          )
            throw 0;
          authSources.set(r.data.sourceId, r);
          r.deadline = performance.now() + 5000;
          r.frame = interactiveAuthFrame({
            ...authHead(r, "declare"),
            declaration: r.data,
          });
          r.timer = setTimeout(() => authFence(r), 5000);
          authPost(r, r.frame);
        } catch {
          authFence(r);
        }
        return r.pending.promise;
      },
      revoke(source) {
        const r = authBySource.get(source);
        if (!r) throw controlError("policy_unavailable");
        authFence(r);
      },
    }),
  );
  function managedRemove(p) {
    if (managedPending.get(p.frame.nonce) !== p) return;
    managedPending.delete(p.frame.nonce);
    managedBytes -= p.bytes;
    clearTimeout(p.timer);
  }
  function managedClosed() {
    fenceReady();
    for (const p of [...managedPending.values()]) {
      const e = controlError("context_control_failed", "outcome_unknown");
      p.rejectDecision(e);
      p.completion.reject(e);
      managedRemove(p);
    }
    // Original records/failed facts remain retained; closed is never permission.
  }
  function refuseReady(p) {
    p.readyClosed = true;
    p.readyDispatch = undefined;
    const waiter = p.readyWaiter;
    p.readyWaiter = undefined;
    if (waiter) {
      clearTimeout(waiter.timer);
      waiter.reject(controlError("activation_unconfirmed"));
    }
  }
  function fenceReady(attachmentId) {
    for (const route of managedRecords.values()) {
      if (
        attachmentId !== undefined &&
        route.claim?.attachmentId !== attachmentId
      )
        continue;
      for (const original of route.sources.values()) refuseReady(original);
    }
  }
  function readyLive(p) {
    const connected = Object.getOwnPropertyDescriptor(child, "connected");
    return (
      !readyClosing &&
      !stopped &&
      !closing &&
      !childClosed &&
      connected &&
      Object.hasOwn(connected, "value") &&
      connected.value === true &&
      !p.readyClosed &&
      p.r.enrolled &&
      p.r.enrollment &&
      p.attempted &&
      performance.now() < p.readyDeadline
    );
  }
  function deliverReady(p) {
    const waiter = p.readyWaiter;
    if (
      !waiter ||
      waiter.registering ||
      !p.readyDispatch ||
      p.readyDispatch !== p.outboundAdmission?.dispatchId
    )
      return;
    p.readyWaiter = undefined; // The exact waiter was claimed before any callback.
    p.readyDispatch = undefined;
    clearTimeout(waiter.timer);
    try {
      if (!readyLive(p)) throw controlError("activation_unconfirmed");
      managedCurrent(p.r, p.sourceCheck);
      if (!readyLive(p)) throw controlError("activation_unconfirmed");
      waiter.resolve();
    } catch {
      refuseReady(p);
      waiter.reject(controlError("activation_unconfirmed"));
    }
  }
  function managedReady(message) {
    try {
      validateManagedOutboundReady(message);
    } catch {
      return;
    }
    const { activationId, attachmentId, sourceKey, dispatchId } = message,
      original = managedRecords.get(activationId)?.sources.get(sourceKey);
    if (
      message.bootId !== bootId ||
      !original ||
      original.frame?.attachmentId !== attachmentId ||
      !readyLive(original) ||
      (original.decided &&
        (!original.accepted ||
          original.outboundAdmission?.dispatchId !== dispatchId)) ||
      original.readyDispatch ||
      (original.readyClaimed && !original.readyWaiter)
    )
      return;
    original.readyDispatch = dispatchId; // At most one early notice per original.
    deliverReady(original);
  }
  function syncRouteGuard(check) {
    if (typeof check !== "function")
      throw controlError("activation_unconfirmed");
    let value;
    try {
      value = check();
    } catch (e) {
      const safe = publicControlError(e);
      throw controlError(
        safe.code === "context_control_failed"
          ? "activation_unconfirmed"
          : safe.code,
      );
    }
    if (value !== undefined) {
      if (types.isPromise(value))
        try {
          Reflect.apply(capturedThen, value, [() => {}, () => {}]);
        } catch {}
      throw controlError("activation_unconfirmed");
    }
  }
  function managedCurrent(r, sourceCheck) {
    const active = () => {
      if (
        stopped ||
        closing ||
        childClosed ||
        !child.connected ||
        !r.claim ||
        r.claim.bootId !== bootId
      )
        throw controlError("authorization_changed");
    };
    const authority = () => {
      try {
        r.claim.assertCurrent();
      } catch {
        throw controlError("authorization_changed");
      }
    };
    active();
    authority();
    syncRouteGuard(r.check);
    authority();
    if (sourceCheck) {
      syncRouteGuard(sourceCheck);
      authority();
    }
    syncRouteGuard(r.check);
    authority();
    active();
  }
  function managedFlight(r, action, input, sourceCheck) {
    const decision = routeDeferred(),
      completion = routeDeferred();
    const packet = Object.freeze({
      decision: decision.promise,
      completion: completion.promise,
    });
    const p = {
      r,
      action,
      input,
      sourceCheck,
      decision,
      completion,
      packet,
      decided: false,
      deadline: performance.now() + 5000,
      attempted: false,
    };
    p.rejectDecision = (e) => {
      if (p.decided) return;
      p.decided = true;
      if (p.action === "dispatch") refuseReady(p);
      clearTimeout(p.timer);
      decision.reject(e);
    };
    p.accept = (result) => {
      if (p.decided) return false;
      p.decided = true;
      p.accepted = true;
      if (
        p.action === "dispatch" &&
        p.readyDispatch !== p.outboundAdmission?.dispatchId
      )
        p.readyDispatch = undefined;
      if (p.action === "inspect") p.r.inspected = true;
      if (p.action === "enroll") p.r.enrolled = true;
      clearTimeout(p.timer);
      decision.resolve(result);
      return true;
    };
    return p;
  }
  function managedSend(p) {
    const r = p.r;
    try {
      if (managedPending.size >= 128)
        throw controlError("activation_unconfirmed");
      const frame = {
        channel: MANAGED_ROUTE_CHANNEL,
        version: 1,
        bootId,
        nonce: randomUUID(),
        action: p.action,
        activationId: r.activationId,
        attachmentId: r.claim.attachmentId,
        binding: r.claim.binding,
        input: p.input,
      };
      validateManagedRouteFrame(frame);
      p.frame = JSON.parse(JSON.stringify(frame));
      p.bytes = Buffer.byteLength(JSON.stringify(p.frame));
      if (managedBytes + p.bytes > 2 * 1024 * 1024)
        throw controlError("activation_unconfirmed");
      managedPending.set(p.frame.nonce, p);
      managedBytes += p.bytes;
      p.timer = setTimeout(
        () =>
          p.rejectDecision(
            controlError("context_control_failed", "outcome_unknown"),
          ),
        Math.max(0, p.deadline - performance.now()),
      );
      managedCurrent(r, p.sourceCheck);
      if (performance.now() >= p.deadline)
        throw controlError("activation_unconfirmed");
      p.attempted = true;
      if (p.action === "dispatch")
        p.readyDeadline = performance.now() + outboundReadyMs;
      post(p.frame, (e) => {
        if (e)
          p.rejectDecision(
            controlError("context_control_failed", "outcome_unknown"),
          );
      });
    } catch (e) {
      const safe = publicControlError(e),
        fault = controlError(
          safe.code,
          p.attempted ? "outcome_unknown" : "not_submitted",
        );
      p.rejectDecision(fault);
      if (!p.attempted) {
        p.completion.reject(fault);
        if (p.frame) managedRemove(p);
      }
    }
  }
  function managedReply(message) {
    try {
      validateManagedRouteReply(message);
    } catch {
      return;
    }
    const p = managedPending.get(message.nonce);
    if (!p) return;
    const f = p.frame;
    if (
      message.bootId !== bootId ||
      message.action !== f.action ||
      message.activationId !== f.activationId ||
      message.attachmentId !== f.attachmentId
    )
      return;
    if (
      !message.error &&
      message.action === "inspect" &&
      (!isDeepStrictEqual(
        message.result.snapshot.scope,
        p.r.claim.binding.scope,
      ) ||
        message.result.snapshot.workspacePath !==
          p.r.claim.binding.workspaceRealpath)
    )
      return;
    managedRemove(p);
    if (message.error) {
      const e = controlError(message.error.code, message.error.outcome);
      p.completion.reject(e);
      p.rejectDecision(e);
      return;
    }
    const result = freezeRouteData(JSON.parse(JSON.stringify(message.result)));
    // Install the exact original receipt before publishing completion, even if
    // the decision expired or today's authority refuses the result.
    if (p.action === "dispatch" && result.state === "admitted")
      p.outboundAdmission = result;
    if (p.action === "enroll") p.r.enrollment = result;
    p.completion.resolve(result);
    if (p.decided || performance.now() >= p.deadline) {
      p.rejectDecision(
        controlError("context_control_failed", "outcome_unknown"),
      );
      return;
    }
    try {
      managedCurrent(p.r, p.sourceCheck);
      if (performance.now() >= p.deadline)
        throw controlError("activation_unconfirmed");
      p.accept(result);
    } catch (e) {
      p.rejectDecision(
        controlError(publicControlError(e).code, "outcome_unknown"),
      );
    }
  }
  const managedPort = {
    inspect(input, check) {
      if (
        !pilotShape(input, ["relay", "attachment", "activationId"]) ||
        !pilotId(input.activationId)
      )
        throw controlError();
      const { relay, attachment, activationId } = input,
        old = managedRecords.get(activationId);
      if (old) {
        if (
          old.relay !== relay ||
          old.attachment !== attachment ||
          old.check !== check
        )
          throw controlError("activation_unconfirmed");
        return old.inspectPacket;
      }
      if (managedRecords.size >= 64 || stopped || closing)
        throw controlError("activation_unconfirmed");
      const association = Object.freeze({}),
        r = {
          relay,
          attachment,
          activationId,
          check,
          claim: null,
          sources: new Map(),
          inspected: false,
          enrolled: false,
        };
      const p = managedFlight(r, "inspect", null);
      r.activationDeadline = p.deadline;
      r.expired = false;
      r.inspectPacket = Object.freeze({ association, ...p.packet });
      managedRecords.set(activationId, r);
      managedAssociations.set(association, r);
      try {
        r.claim = claimManagedAuthorityAttachment({
          relay,
          attachment,
          service,
        });
        managedSend(p);
      } catch {
        const e = controlError("authorization_changed");
        p.rejectDecision(e);
        p.completion.reject(e);
      }
      return r.inspectPacket;
    },
    enrollFresh(association) {
      const r = managedAssociations.get(association);
      if (!r) throw controlError("activation_unconfirmed");
      if (r.enrollPacket) return r.enrollPacket;
      if (!r.inspected) throw controlError("activation_unconfirmed");
      if (r.expired || performance.now() >= r.activationDeadline) {
        r.expired = true;
        throw controlError("activation_unconfirmed");
      }
      const p = managedFlight(r, "enroll", null);
      p.deadline = Math.min(p.deadline, r.activationDeadline);
      r.enrollPacket = p.packet;
      managedSend(p);
      return p.packet;
    },
    dispatchPilot(association, input, check) {
      const r = managedAssociations.get(association);
      if (!r || !r.enrolled) throw controlError("activation_unconfirmed");
      if (typeof check !== "function")
        throw controlError("activation_unconfirmed");
      const candidate = {
        channel: MANAGED_ROUTE_CHANNEL,
        version: 1,
        bootId,
        nonce: randomUUID(),
        action: "dispatch",
        activationId: r.activationId,
        attachmentId: r.claim.attachmentId,
        binding: r.claim.binding,
        input,
      };
      validateManagedRouteFrame(candidate);
      const copy = JSON.parse(JSON.stringify(input)),
        old = r.sources.get(copy.sourceKey);
      if (old) {
        if (!isDeepStrictEqual(old.input, copy))
          throw controlError("admission_conflict");
        return old.packet;
      }
      if (r.sources.size >= 2) throw controlError("dispatch_budget");
      const p = managedFlight(r, "dispatch", copy, check);
      r.sources.set(copy.sourceKey, p);
      managedSend(p);
      return p.packet;
    },
    lookupPilotDispatch(association, sourceKey) {
      const r = managedAssociations.get(association),
        source = r?.sources.get(sourceKey);
      if (!r?.enrolled || !source) throw controlError("activation_unconfirmed");
      if (source.lookupPacket) return source.lookupPacket;
      const p = managedFlight(r, "lookup", { sourceKey });
      source.lookupPacket = p.packet;
      managedSend(p);
      return p.packet;
    },
  };
  for (const fn of Object.values(managedPort)) Object.freeze(fn);
  managedRouteServices.set(service, Object.freeze(managedPort));
  const outboundSources = new WeakMap();
  managedOutboundSourceServices.set(
    service,
    Object.freeze({
      waitReady(source) {
        const original = outboundSources.get(source);
        if (
          !original?.accepted ||
          !original.outboundAdmission ||
          !readyLive(original) ||
          original.readyClaimed
        )
          throw controlError("activation_unconfirmed");
        original.readyClaimed = true;
        const waiter = routeDeferred();
        waiter.registering = true;
        original.readyWaiter = waiter;
        waiter.timer = setTimeout(
          () => refuseReady(original),
          Math.max(0, original.readyDeadline - performance.now()),
        );
        waiter.timer.unref?.();
        try {
          managedCurrent(original.r, original.sourceCheck);
          if (!readyLive(original)) refuseReady(original);
        } catch {
          refuseReady(original);
        }
        waiter.registering = false;
        deliverReady(original);
        return waiter.promise;
      },
      readEnrollment({ source, association, binding, sourceKey, packet, check }) {
        const route = managedAssociations.get(association),
          original = outboundSources.get(source),
          connected = Object.getOwnPropertyDescriptor(child, "connected");
        if (
          !route?.enrolled ||
          !route.enrollment ||
          route.claim.binding !== binding ||
          !original?.accepted ||
          !original.outboundAdmission ||
          original.r !== route ||
          route.sources.get(sourceKey) !== original ||
          original.packet !== packet ||
          original.sourceCheck !== check ||
          outboundClosing ||
          stopped ||
          closing ||
          childClosed ||
          !connected ||
          !Object.hasOwn(connected, "value") ||
          connected.value !== true
        )
          throw controlError("activation_unconfirmed");
        return route.enrollment;
      },
      claim(association, sourceKey) {
        const route = managedAssociations.get(association);
        const original = route?.sources.get(sourceKey);
        if (
          !route?.enrolled ||
          !original?.attempted ||
          original.outboundClaiming
        )
          throw controlError("activation_unconfirmed");
        const checkKnown = () => {
          if (
            !original.outboundAdmission &&
            (original.decided || performance.now() >= original.deadline)
          )
            throw controlError("activation_unconfirmed", "outcome_unknown");
        };
        checkKnown();
        original.outboundClaiming = true;
        try {
          managedCurrent(route, original.sourceCheck);
          checkKnown();
          if (!original.outboundSource) {
            original.outboundSource = Object.freeze(Object.create(null));
            outboundSources.set(original.outboundSource, original);
          }
          return original.outboundSource;
        } finally {
          original.outboundClaiming = false;
        }
      },
      bridge(source) {
        const original = outboundSources.get(source);
        if (!original) throw controlError("activation_unconfirmed");
        if (original.outboundBridge) return original.outboundBridge;
        if (outboundClosing) throw controlError("activation_unconfirmed");
        const { frame, r, sourceCheck } = original;
        const raw = outbound.bind({
          bootId: frame.bootId,
          activationId: frame.activationId,
          attachmentId: frame.attachmentId,
          sourceKey: frame.input.sourceKey,
          lineage: () => original.outboundAdmission,
          check: () => managedCurrent(r, sourceCheck),
        });
        original.rawOutboundBridge = raw;
        const unbound = Object.fromEntries(
          ["prepare", "begin", "complete", "uncertain", "lookup"].map(
            (name) => [
              name,
              (...args) => {
                if (original.sender || original.bridgeInvoking)
                  throw controlError("activation_unconfirmed");
                original.bridgeInvoking = true;
                try {
                  const result = raw[name](...args);
                  original.bridgePosted = true;
                  return result;
                } finally {
                  original.bridgeInvoking = false;
                }
              },
            ],
          ),
        );
        return (original.outboundBridge = Object.freeze(unbound));
      },
      bindSender(input) {
        const original = outboundSources.get(input.source);
        if (
          !original ||
          original.outboundBridge !== input.bridge ||
          original.bridgePosted ||
          original.bridgeInvoking ||
          original.sender ||
          outboundClosing ||
          stopped ||
          senderDrains.length >= 2
        )
          throw controlError("activation_unconfirmed");
        const drain = claimForkManagedOutboundSenderDrain(input);
        original.sender = input.sender;
        senderDrains.push(drain);
        return original.rawOutboundBridge;
      },
      assertSourceCurrent({ service, source, bridge, owner, domain }) {
        const original = outboundSources.get(source);
        const passive = () => {
          if (
            !original ||
            original.rawOutboundBridge !== bridge ||
            !original.sender ||
            !original.outboundAdmission ||
            outboundClosing ||
            stopped ||
            closing ||
            childClosed ||
            !child.connected
          )
            throw controlError("activation_unconfirmed");
        };
        passive();
        const { r, sourceCheck } = original;
        // The relay already issues this exact Owner/Domain-to-attachment join.
        // Only its attachment identity is needed here, independent of auth.
        const associated = claimManagedAuthorityInteractiveProfile({
          relay: r.relay,
          attachment: r.attachment,
          service,
          owner,
          domain,
        });
        if (associated.attachment !== r.claim)
          throw controlError("activation_unconfirmed");
        managedCurrent(r, sourceCheck);
        passive();
      },
      read(source) {
        const original = outboundSources.get(source);
        if (!original) throw controlError("activation_unconfirmed");
        const { frame, outboundAdmission, decided } = original;
        return Object.freeze({
          bootId: frame.bootId,
          attachmentId: frame.attachmentId,
          activationId: frame.activationId,
          binding: original.r.claim.binding,
          sourceKey: frame.input.sourceKey,
          state: outboundAdmission
            ? "admitted"
            : decided || performance.now() >= original.deadline
              ? "outcome_unknown"
              : "pending",
          admission: outboundAdmission ?? null,
        });
      },
    }),
  );
  function request(frame, digest, guard, startedAt = performance.now()) {
    validateAuthorityFrame(frame);
    if (frame.bootId === bootId && frame.action === "retire")
      fenceReady(frame.attachmentId);
    if (
      frame.bootId !== bootId ||
      stopped ||
      closing ||
      !child.connected ||
      authorityPending.size >= 128
    )
      return Promise.resolve(false);
    if (!Number.isFinite(startedAt) || startedAt > performance.now())
      return Promise.resolve(false);
    const deadline = startedAt + 5000;
    return new Promise((resolve) => {
      let decided = false;
      const decide = (value) => {
        if (!decided) {
          decided = true;
          resolve(value);
        }
      };
      const timer = setTimeout(
        () => decide(false),
        Math.max(0, deadline - performance.now()),
      );
      authorityPending.set(frame.nonce, {
        frame,
        digest,
        decide,
        timer,
        deadline,
      });
      try {
        // Guard reentry cannot change the captured canonical frame or post.
        // No property read/callback/await between the liveness recheck and post.
        if (guard() !== undefined) throw controlError();
        if (
          stopped ||
          closing ||
          !child.connected ||
          performance.now() >= deadline
        )
          throw controlError();
        post(frame, (error) => {
          if (error) {
            clearTimeout(timer);
            decide(false);
          }
        });
      } catch {
        clearTimeout(timer);
        decide(false);
      }
    });
  }
  authorityServices.set(
    service,
    Object.freeze({
      bootId,
      databasePath,
      ledgerFileId,
      physical,
      request,
      isCurrent: () =>
        !stopped && !closing && child.connected && typeof bootId === "string",
      stop: () =>
        service.close().then(() => {
          if (!closeAcknowledged)
            throw transportError("Context cleanup unconfirmed");
        }),
    }),
  );
  return service;
}
