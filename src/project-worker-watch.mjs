// Operator-selected worker observation and the associated owner outbox.
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { inspectWorkerIncident } from "./agent-disconnect.mjs";
import {
  progressSweepNeeded,
  settleProgressHistory,
} from "./project-progress.mjs";

const capacity = 256;
const selector = /^ctx_[a-zA-Z0-9_-]{1,100}$/;
const digest = /^[a-f0-9]{64}$/;
const noticeUuid =
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-8[a-f0-9]{3}-[a-f0-9]{12}$/;
const statuses = [
  "original_task_completed",
  "original_task_failed",
  "provider_response_failed",
  "settlement_unverified",
  "worker_exited",
  "liveness_unverified",
  "previous_failure_unresolved",
  "no_failure_observed",
  "identity_unverified",
  "observation_unavailable",
];
const progressStates = [
  "completed",
  "waiting_for_human",
  "working",
  "waiting",
  "idle",
  "unverified",
];
const completed = (watch) =>
  ["original_task_completed", "original_task_failed"].includes(watch.status);
const projectBinding = (p) =>
  createHash("sha256")
    .update(
      JSON.stringify([
        p.worktreeId,
        p.workspacePath,
        p.terminalHandle,
        p.bindingRevision ?? 0,
        p.appId,
        p.ownerId,
        p.brand ?? "feishu",
        p.harness,
      ]),
    )
    .digest("hex");
const matches = (watch, project) =>
  project?.id === watch.projectId && projectBinding(project) === watch.binding;
const noticeKind = "worker-fault-notice";
const noticeStatuses = {
  queued: ["queued", "sending", "cancelled"],
  sending: ["sending", "queued", "sent", "uncertain", "cancelled"],
  sent: ["sent"],
  uncertain: ["uncertain", "sent"],
  cancelled: ["cancelled"],
};
const originalNoticeFields = [
  "id",
  "projectId",
  "kind",
  "direction",
  "purpose",
  "urgency",
  "ownerId",
  "target",
  "workerDispatchId",
  "workerOccurrence",
  "text",
  "createdAt",
];
const historicalNoticeText = (dispatchId) =>
  `子 Agent 原任务 ${dispatchId} 的提供方回合报错。请在 Orca 核对原聊天及任务进展。`;
export const workerFaultNoticeText = (dispatchId) =>
  `子 Agent 原任务 ${dispatchId} 的提供方回合报错，尚未确认原任务结算。请在 Orca 核对原聊天。【阻塞】`;
function noticeId(watch, occurrence) {
  const hex = createHash("sha256")
    .update(
      JSON.stringify([
        noticeKind,
        watch.projectId,
        watch.binding,
        watch.dispatchId,
        occurrence,
      ]),
    )
    .digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
function noticeBelongsTo(message, watch) {
  return (
    watch?.notifyOwner === true &&
    watch.projectId === message.projectId &&
    watch.dispatchId === message.workerDispatchId &&
    watch.cursor.split(".").slice(1).includes(message.workerOccurrence) &&
    message.id === noticeId(watch, message.workerOccurrence)
  );
}
function noticeBelongsToHistory(message, row) {
  return Boolean(
    row &&
      row.projectId === message.projectId &&
      row.dispatchId === message.workerDispatchId,
  );
}
// Once bounded history has aged out, the committed notice row is itself the
// retained dedup record. Its stable UUID and immutable fields still prevent a
// second enqueue; the retired watch is not needed to replay its delivery.
function noticeEvidenceRetained(message) {
  return (
    typeof message.workerOccurrence === "string" &&
    noticeUuid.test(message.id)
  );
}
function noticeMatchesProject(message, project) {
  return Boolean(
    project?.ownerId &&
      message.ownerId === project.ownerId &&
      ["workspacePath", "worktreeId", "terminalHandle", "harness"].every(
        (key) => message.target[key] === project[key],
      ),
  );
}
export function workerNoticeAuthorized(state, message) {
  const watch = state.workerWatches?.find(
    (row) => row.dispatchId === message.workerDispatchId,
  );
  const project = state.projects.find((p) => p.id === message.projectId);
  return Boolean(
    noticeBelongsTo(message, watch) &&
      !completed(watch) &&
      matches(watch, project) &&
      project.status === "active" &&
      !project.ownerTerminalHandoff &&
      noticeMatchesProject(message, project),
  );
}
export function validateWorkerNotices(state, before) {
  const records = state.messages.filter((m) => m.kind === noticeKind);
  if (!records.length && !before?.workerWatches?.some((w) => w.notifyOwner))
    return;
  const prior = new Map(
    before?.messages.filter((m) => m.kind === noticeKind).map((m) => [m.id, m]),
  );
  const watches = new Map(
    state.workerWatches?.map((watch) => [watch.dispatchId, watch]),
  );
  const history = new Map(
    state.progressHistory?.map((row) => [row.dispatchId, row]),
  );
  const seen = new Set();
  for (const row of records) {
    if (
      seen.has(row.id) ||
      !(
        noticeBelongsTo(row, watches.get(row.workerDispatchId)) ||
        noticeBelongsToHistory(row, history.get(row.workerDispatchId)) ||
        (!watches.has(row.workerDispatchId) &&
          !history.has(row.workerDispatchId) &&
          noticeEvidenceRetained(row))
      ) ||
      row.direction !== "outbound" ||
      row.purpose !== "progress" ||
      row.urgency !== "normal" ||
      typeof row.ownerId !== "string" ||
      !row.ownerId ||
      row.target?.id !== "owner" ||
      row.chatId !== undefined ||
      row.replyTo !== undefined ||
      row.decisionId !== undefined ||
      ![
        historicalNoticeText(row.workerDispatchId),
        workerFaultNoticeText(row.workerDispatchId),
      ].includes(row.text) ||
      !Number.isFinite(row.createdAt) ||
      !Object.hasOwn(noticeStatuses, row.status)
    )
      throw TypeError("Invalid worker fault notice");
    const original = prior.get(row.id);
    if (original) {
      if (
        !noticeStatuses[original.status].includes(row.status) ||
        originalNoticeFields.some(
          (key) => !isDeepStrictEqual(original[key], row[key]),
        )
      )
        throw TypeError("Original worker notice evidence changed");
      prior.delete(row.id);
    } else if (
      before &&
      (row.status !== "queued" || !workerNoticeAuthorized(state, row))
    ) {
      throw TypeError("Worker notice admission unavailable");
    }
    seen.add(row.id);
  }
  if (prior.size) throw TypeError("Original worker notice evidence missing");
}
function view(watch, project) {
  const {
    dispatchId,
    status,
    progress,
    noticeLimit,
    windowFull,
    completionMessageId,
  } = watch;
  return {
    dispatchId,
    status:
      !completed(watch) && project.status !== "active" ? "paused" : status,
    progress,
    noticeCount: watch.cursor.split(".").length - 1,
    noticeLimit,
    windowFull,
    completionMessageId,
  };
}
export function projectWorkerWatchView(state, project) {
  const watch = state.workerWatches?.findLast((row) => matches(row, project));
  if (!watch) return;
  const delivery = {
    queued: 0,
    sending: 0,
    sent: 0,
    uncertain: 0,
    cancelled: 0,
  };
  for (const message of state.messages ?? [])
    if (
      message.kind === noticeKind &&
      message.workerDispatchId === watch.dispatchId
    )
      delivery[message.status]++;
  return {
    ...view(watch, project),
    notifyOwner: watch.notifyOwner === true,
    delivery,
  };
}

export function validateProjectWorkerWatches(
  watches,
  before = [],
  history = [],
) {
  if (watches === undefined && before.length === 0) return;
  if (!Array.isArray(watches) || watches.length > capacity)
    throw TypeError("Invalid worker watches");
  const ids = new Set(),
    active = new Set(),
    prior = new Map(before.map((watch) => [watch.dispatchId, watch]));
  for (const watch of watches) {
    const key = JSON.stringify([watch?.projectId, watch?.binding]);
    if (
      !watch ||
      Object.keys(watch).length !== (watch.notifyOwner === true ? 11 : 10) ||
      (Object.hasOwn(watch, "notifyOwner") && watch.notifyOwner !== true) ||
      typeof watch.projectId !== "string" ||
      !watch.projectId ||
      typeof watch.dispatchId !== "string" ||
      !selector.test(watch.dispatchId) ||
      typeof watch.binding !== "string" ||
      !digest.test(watch.binding) ||
      typeof watch.cursor !== "string" ||
      !/^[a-f0-9]{64}(\.[a-f0-9]{64}){0,64}$/.test(watch.cursor) ||
      !Number.isSafeInteger(watch.failureSequence) ||
      watch.failureSequence < 0 ||
      !statuses.includes(watch.status) ||
      !progressStates.includes(watch.progress) ||
      (completed(watch)
        ? typeof watch.completionMessageId !== "string" ||
          !/^msg_[a-zA-Z0-9_-]{1,120}$/.test(watch.completionMessageId)
        : watch.completionMessageId !== null) ||
      typeof watch.noticeLimit !== "boolean" ||
      typeof watch.windowFull !== "boolean" ||
      ids.has(watch.dispatchId) ||
      (!completed(watch) && active.has(key))
    )
      throw TypeError("Invalid worker watch");
    const original = prior.get(watch.dispatchId);
    if (original) {
      if (
        original.projectId !== watch.projectId ||
        original.binding !== watch.binding ||
        (original.notifyOwner && !watch.notifyOwner) ||
        (original.cursor !== watch.cursor &&
          !watch.cursor.startsWith(original.cursor + ".")) ||
        watch.failureSequence < original.failureSequence ||
        (original.noticeLimit && !watch.noticeLimit) ||
        (completed(original) &&
          Object.keys(original).some((key) => original[key] !== watch[key]))
      )
        throw TypeError("Original worker watch evidence changed");
      prior.delete(watch.dispatchId);
    }
    ids.add(watch.dispatchId);
    if (!completed(watch)) active.add(key);
  }
  if (prior.size) {
    const retired = new Map(history.map((row) => [row.dispatchId, row]));
    for (const original of prior.values()) {
      const row = retired.get(original.dispatchId);
      if (
        !row ||
        row.projectId !== original.projectId ||
        !completed(row)
      )
        throw new TypeError("Original worker watch evidence missing");
    }
  }
}

function observe(watch, result) {
  const {
    cursor,
    status,
    progress,
    failureSequence,
    noticeLimit,
    windowFull,
    completionMessageId,
  } = result;
  return {
    ...watch,
    cursor,
    status,
    progress,
    failureSequence,
    noticeLimit: watch.noticeLimit || noticeLimit,
    windowFull,
    completionMessageId,
  };
}

export function createProjectWorkerWatch({
  store,
  authority,
  adapter,
  onChange,
  sendNotices,
  pinTarget,
  progress = false,
}) {
  const shutdown = new AbortController();
  const signalForRead = () =>
    AbortSignal.any([shutdown.signal, AbortSignal.timeout(8000)]);
  let checkJob, enrollmentJob, lastChecked;
  const deliveryJobs = new Map();
  const deliveryProofs = new Map();

  async function checkWorkspace(proof, id, signal) {
    const project = authority.assertCurrent(proof);
    if (id === project.worktreeId) return;
    const show = async (workspaceId) => {
      signal.throwIfAborted();
      const selector = workspaceId.startsWith("folder:")
        ? workspaceId
        : "id:" + workspaceId;
      const result = await adapter.call(
        ["worktree", "show", "--worktree", selector, "--environment", "local"],
        project.workspacePath,
        signal,
      );
      return result?.worktree;
    };
    const child = await show(id);
    if (
      child?.id !== id ||
      child.parentWorktreeId !== project.worktreeId ||
      child.hostId !== "local"
    )
      throw Error("worker identity unavailable");
    const root = await show(project.worktreeId);
    if (
      root?.id !== project.worktreeId ||
      root.path !== project.workspacePath ||
      root.hostId !== "local" ||
      !Array.isArray(root.childWorktreeIds) ||
      !root.childWorktreeIds.includes(id)
    )
      throw Error("worker identity unavailable");
    authority.assertCurrent(proof);
  }

  function recordNotices(draft, project, watch, result, createdAt) {
    if (completed(watch)) {
      for (const row of draft.messages)
        if (
          row.kind === noticeKind &&
          row.workerDispatchId === watch.dispatchId &&
          row.status === "queued"
        )
          row.status = "cancelled";
      return;
    }
    if (
      !watch.notifyOwner ||
      !result ||
      result.windowFull ||
      project.ownerTerminalHandoff
    )
      return;
    for (const { noticeId: occurrence } of result.notices) {
      const id = noticeId(watch, occurrence);
      if (draft.messages.some((row) => row.id === id)) continue;
      draft.messages.push({
        id,
        projectId: project.id,
        direction: "outbound",
        kind: noticeKind,
        purpose: "progress",
        urgency: "normal",
        status: "queued",
        ownerId: project.ownerId,
        target: pinTarget(project),
        workerDispatchId: watch.dispatchId,
        workerOccurrence: occurrence,
        text: workerFaultNoticeText(watch.dispatchId),
        createdAt,
      });
    }
  }

  function offerDelivery(watch, result, proof, signal) {
    if (
      !watch.notifyOwner ||
      !result ||
      result.windowFull ||
      result.settlementPending ||
      !["provider_response_failed", "previous_failure_unresolved"].includes(
        result.status,
      )
    )
      return;
    if (deliveryJobs.has(watch.dispatchId)) return;
    const token = Symbol();
    const matchesObservation = (state) => {
      if (signal.aborted || deliveryProofs.get(watch.dispatchId) !== token)
        return false;
      try {
        authority.assertCurrent(proof);
      } catch {
        return false;
      }
      const saved = state.workerWatches?.find(
        (row) => row.dispatchId === watch.dispatchId,
      );
      return isDeepStrictEqual(saved, watch);
    };
    const state = store.snapshot();
    if (
      !signal.aborted &&
      state.messages.some(
        (row) =>
          row.kind === noticeKind &&
          row.workerDispatchId === watch.dispatchId &&
          row.status === "queued",
      )
    ) {
      deliveryProofs.set(watch.dispatchId, token);
      const job = sendNotices({
        projectId: watch.projectId,
        dispatchId: watch.dispatchId,
        current: matchesObservation,
      }).finally(() => {
        deliveryJobs.delete(watch.dispatchId);
        deliveryProofs.delete(watch.dispatchId);
      });
      deliveryJobs.set(watch.dispatchId, job);
      return job;
    }
  }

  function register({ projectId, dispatchId, notifyOwner = false } = {}) {
    if (
      typeof dispatchId !== "string" ||
      !selector.test(dispatchId) ||
      typeof notifyOwner !== "boolean"
    )
      throw Error("请输入 Orca 原任务的 dispatch ID。");
    if (enrollmentJob) throw Error("正在核对另一项原任务。");
    enrollmentJob = verifyAndRegister(
      projectId,
      dispatchId,
      notifyOwner,
    ).finally(() => {
      enrollmentJob = undefined;
    });
    return enrollmentJob.then(async ({ saved, delivery }) => {
      await delivery;
      return saved;
    });
  }

  async function verifyAndRegister(projectId, dispatchId, notifyOwner) {
    const proof = authority.capture(projectId);
    const project = authority.assertCurrent(proof);
    let watches = store.snapshot().workerWatches ?? [];
    if (progress && watches.some(completed)) {
      await store.transact((draft) =>
        settleProgressHistory(draft, Date.now()),
      );
      watches = store.snapshot().workerWatches ?? [];
    }
    const existing = watches.find((row) => row.dispatchId === dispatchId);
    const enabling =
      existing &&
      matches(existing, project) &&
      !completed(existing) &&
      notifyOwner &&
      !existing.notifyOwner;
    if (existing && matches(existing, project) && !enabling)
      return { saved: view(existing, project) };
    if (
      !enabling &&
      (existing ||
        watches.length >= capacity ||
        watches.some((row) => matches(row, project) && !completed(row)))
    )
      throw Error("此项目已有待核对原任务，或登记不可用。");

    deliveryProofs.delete(dispatchId);
    const signal = signalForRead();
    let result;
    try {
      result = await inspectWorkerIncident(adapter, dispatchId, {
        ...(enabling
          ? {
              after: existing.cursor,
              failureSequence: existing.failureSequence,
            }
          : {}),
        signal,
        verifyCurrent: true,
        checkWorkspace: (id) => checkWorkspace(proof, id, signal),
      });
    } catch {
      throw Error("无法核对项目工作区中的原任务。");
    }
    signal.throwIfAborted();
    const saved = observe(
      {
        projectId,
        dispatchId,
        binding: projectBinding(project),
        ...(notifyOwner ? { notifyOwner } : {}),
      },
      result,
    );
    const createdAt = Date.now();
    await store.transact((draft) => {
      signal.throwIfAborted();
      authority.assertCurrent(proof);
      const rows = (draft.workerWatches ??= []);
      if (enabling) {
        const index = rows.findIndex((row) => row.dispatchId === dispatchId);
        if (!isDeepStrictEqual(rows[index], existing))
          throw Error("原任务记录已更新，请重新核对。");
        rows[index] = saved;
      } else rows.push(saved);
      recordNotices(draft, project, saved, result, createdAt);
      if (progress) settleProgressHistory(draft, Date.now());
    });
    if (!shutdown.signal.aborted) onChange();
    return {
      saved: view(saved, project),
      delivery: offerDelivery(saved, result, proof, signal),
    };
  }

  function tick() {
    if (shutdown.signal.aborted) return Promise.resolve();
    if (checkJob) return checkJob.then((outcome) => outcome?.delivery);
    const snapshot = store.snapshot();
    // 进度收尾兜底：结算核对缺席的周期（如已完结行）也能补写历史标记；无候选则零开销。
    const sweep =
      progress && progressSweepNeeded(snapshot)
        ? store
            .transact((draft) => settleProgressHistory(draft, Date.now()))
            .then(() => {
              if (!shutdown.signal.aborted) onChange();
            })
        : Promise.resolve();
    return sweep.then(() => {
      const pending = (snapshot.workerWatches ?? []).filter(
        (watch) =>
          !completed(watch) &&
          snapshot.projects.some(
            (p) => p.status === "active" && matches(watch, p),
          ),
      );
      if (!pending.length) return Promise.resolve();
      const last = pending.findIndex((row) => row.dispatchId === lastChecked);
      const watch = pending[(last + 1) % pending.length];
      lastChecked = watch.dispatchId;
      checkJob = check(watch).finally(() => {
        checkJob = undefined;
      });
      return checkJob.then((outcome) => outcome?.delivery);
    });
  }

  async function check(watch) {
    deliveryProofs.delete(watch.dispatchId);
    let proof;
    try {
      proof = authority.capture(watch.projectId);
    } catch {
      return;
    }
    const signal = signalForRead();
    let next, result;
    try {
      result = await inspectWorkerIncident(adapter, watch.dispatchId, {
        after: watch.cursor,
        failureSequence: watch.failureSequence,
        verifyCurrent: true,
        signal,
        checkWorkspace: (id) => checkWorkspace(proof, id, signal),
      });
      next = observe(watch, result);
    } catch (error) {
      next = {
        ...watch,
        status: [
          "worker identity unavailable",
          "invalid incident cursor",
        ].includes(error?.message)
          ? "identity_unverified"
          : "observation_unavailable",
        progress: "unverified",
      };
    }
    if (shutdown.signal.aborted) return;
    if (isDeepStrictEqual(next, watch))
      return { delivery: offerDelivery(next, result, proof, signal) };
    const createdAt = Date.now();
    const changed = await store.transact((draft) => {
      if (shutdown.signal.aborted || (result && signal.aborted)) return false;
      let project;
      try {
        project = authority.assertCurrent(proof);
      } catch {
        return false;
      }
      const index = draft.workerWatches.findIndex(
        (row) =>
          row.dispatchId === watch.dispatchId &&
          matches(
            row,
            draft.projects.find(
              (p) => p.id === watch.projectId && p.status === "active",
            ),
          ),
      );
      if (index < 0 || !isDeepStrictEqual(draft.workerWatches[index], watch))
        return false;
      draft.workerWatches[index] = next;
      recordNotices(draft, project, next, result, createdAt);
      if (progress) settleProgressHistory(draft, createdAt);
      return true;
    });
    if (changed && !shutdown.signal.aborted) {
      onChange();
      return { delivery: offerDelivery(next, result, proof, signal) };
    }
  }

  return {
    register,
    tick,
    stop() {
      shutdown.abort();
    },
    drain() {
      return Promise.allSettled([
        checkJob,
        enrollmentJob,
        ...deliveryJobs.values(),
      ]);
    },
  };
}
