// Local operator monitoring. The project binding selects a panel, not a remote recipient.
import { createHash } from "node:crypto";
import { inspectWorkerIncident } from "./agent-disconnect.mjs";

const capacity = 256;
const selector = /^ctx_[a-zA-Z0-9_-]{1,100}$/;
const digest = /^[a-f0-9]{64}$/;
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
  return watch && view(watch, project);
}

export function validateProjectWorkerWatches(watches, before = []) {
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
      Object.keys(watch).length !== 10 ||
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
  if (prior.size) throw TypeError("Original worker watch evidence missing");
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
}) {
  const shutdown = new AbortController();
  const signalForRead = () =>
    AbortSignal.any([shutdown.signal, AbortSignal.timeout(8000)]);
  let checkJob, enrollmentJob, lastChecked;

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

  function register({ projectId, dispatchId } = {}) {
    if (typeof dispatchId !== "string" || !selector.test(dispatchId))
      throw Error("请输入 Orca 原任务的 dispatch ID。");
    if (enrollmentJob) throw Error("正在核对另一项原任务。");
    enrollmentJob = verifyAndRegister(projectId, dispatchId).finally(() => {
      enrollmentJob = undefined;
    });
    return enrollmentJob;
  }

  async function verifyAndRegister(projectId, dispatchId) {
    const proof = authority.capture(projectId);
    const project = authority.assertCurrent(proof);
    const watches = store.snapshot().workerWatches ?? [];
    const existing = watches.find((row) => row.dispatchId === dispatchId);
    if (existing && matches(existing, project)) return view(existing, project);
    if (
      existing ||
      watches.length >= capacity ||
      watches.some((row) => matches(row, project) && !completed(row))
    )
      throw Error("此项目已有待核对原任务，或登记不可用。");

    const signal = signalForRead();
    let result;
    try {
      result = await inspectWorkerIncident(adapter, dispatchId, {
        signal,
        verifyCurrent: true,
        checkWorkspace: (id) => checkWorkspace(proof, id, signal),
      });
    } catch {
      throw Error("无法核对项目工作区中的原任务。");
    }
    signal.throwIfAborted();
    const saved = observe(
      { projectId, dispatchId, binding: projectBinding(project) },
      result,
    );
    await store.transact((draft) => {
      signal.throwIfAborted();
      authority.assertCurrent(proof);
      (draft.workerWatches ??= []).push(saved);
    });
    if (!shutdown.signal.aborted) onChange();
    return view(saved, project);
  }

  function tick() {
    if (shutdown.signal.aborted) return Promise.resolve();
    if (checkJob) return checkJob;
    const snapshot = store.snapshot();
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
    return checkJob;
  }

  async function check(watch) {
    let proof;
    try {
      proof = authority.capture(watch.projectId);
    } catch {
      return;
    }
    const signal = signalForRead();
    let next;
    try {
      const result = await inspectWorkerIncident(adapter, watch.dispatchId, {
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
    if (
      shutdown.signal.aborted ||
      Object.keys(next).every((key) => next[key] === watch[key])
    )
      return;
    const changed = await store.transact((draft) => {
      if (shutdown.signal.aborted) return false;
      try {
        authority.assertCurrent(proof);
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
      if (index < 0 || completed(draft.workerWatches[index])) return false;
      draft.workerWatches[index] = next;
      return true;
    });
    if (changed && !shutdown.signal.aborted) onChange();
  }

  return {
    register,
    tick,
    stop() {
      shutdown.abort();
    },
    drain() {
      return Promise.allSettled([checkJob, enrollmentJob]);
    },
  };
}
