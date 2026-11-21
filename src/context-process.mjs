import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import { isAbsolute } from "node:path";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual, types } from "node:util";
import { claimManagedAuthorityAttachment } from "./managed-authority-relay.mjs";
import { pilotShape, pilotId } from "./managed-pilot-profile.mjs";
import {
  validateControl,
  publicControlError,
  controlError,
  AUTHORITY_CHANNEL,
  validateAuthorityFrame,
  MANAGED_ROUTE_CHANNEL,
  validateManagedRouteFrame,
  validateManagedRouteReply,
  validManagedRouteSourceKey,
} from "./context-protocol.mjs";

const authorityServices = new WeakMap();
const managedRouteServices = new WeakMap();
const managedOutboundSourceServices = new WeakMap();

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
  const post = child.send.bind(child);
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
    if (message?.channel === MANAGED_ROUTE_CHANNEL) {
      managedReply(message);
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
  function control(action, args = {}) {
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
  let endpoint;
  try {
    ({ endpoint, bootId } = await control("init", { databasePath }));
  } catch (error) {
    await terminate();
    throw error;
  }
  let closing;
  const service = {
    pid: child.pid,
    endpoint,
    control,
    close() {
      return (closing ??= (async () => {
        try {
          if (!stopped) {
            const receipt = await control("close");
            closeAcknowledged =
              receipt === true ||
              (receipt &&
                Object.getPrototypeOf(receipt) === Object.prototype &&
                Object.keys(receipt).length === 1 &&
                receipt.state === "stopped");
            physicalCheck();
          }
        } finally {
          await terminate();
        }
      })());
    },
  };
  function managedRemove(p) {
    if (managedPending.get(p.frame.nonce) !== p) return;
    managedPending.delete(p.frame.nonce);
    managedBytes -= p.bytes;
    clearTimeout(p.timer);
  }
  function managedClosed() {
    for (const p of [...managedPending.values()]) {
      const e = controlError("context_control_failed", "outcome_unknown");
      p.rejectDecision(e);
      p.completion.reject(e);
      managedRemove(p);
    }
    // Original records/failed facts remain retained; closed is never permission.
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
      clearTimeout(p.timer);
      decision.reject(e);
    };
    p.accept = (result) => {
      if (p.decided) return false;
      p.decided = true;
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
      if (p.action === "inspect") p.r.inspected = true;
      if (p.action === "enroll") p.r.enrolled = true;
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
