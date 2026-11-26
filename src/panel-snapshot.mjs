import { onboardingView } from "./lifecycle.mjs";
import { projectWorkerWatchView } from "./project-worker-watch.mjs";
import { reportFaultMatchesProject, reportFaultNoticeId } from "./core.mjs";
// The panel is a bounded display view. Store snapshots and CLI history remain complete.
const MAX_BYTES = 750000;
const keys = {
  projects: [
    "id",
    "name",
    "workspacePath",
    "worktreeId",
    "terminalHandle",
    "harness",
    "appId",
    "ownerId",
    "profile",
    "status",
    "allowedChatIds",
    "policy",
    "snoozedUntil",
    "createdAt",
    "nextCheckAt",
    "nextReportAt",
    "lastContactAt",
    "lastUserAt",
    "connectionStatus",
    "componentHealth",
    "lastError",
    "nativeError",
    "nativeStatus",
    "defaultTarget",
    "reportFormat",
    "bootstrapStatus",
    "introductionEstablished",
  ],
  messages: [
    "id",
    "projectId",
    "direction",
    "kind",
    "purpose",
    "text",
    "status",
    "createdAt",
    "sentAt",
    "attemptedAt",
    "failedAt",
    "externalId",
    "chatId",
    "replyTo",
    "document",
    "documentId",
    "format",
    "errorCode",
    "stage",
    "mediaSummary",
    "inboundMediaId",
  ],
  deliveries: [
    "id",
    "projectId",
    "kind",
    "status",
    "createdAt",
    "updatedAt",
    "startedAt",
    "error",
    "reportDueAt",
    "reportFaultAcknowledgedAt",
  ],
  decisions: [
    "id",
    "projectId",
    "kind",
    "status",
    "title",
    "context",
    "recommendation",
    "choice",
    "expiresAt",
    "createdAt",
    "messageId",
  ],
  onboardings: [
    "id",
    "name",
    "status",
    "error",
    "url",
    "authorizationExpiresAt",
    "createdAt",
    "projectId",
    "phase",
    "resourcesCreated",
    "resourceSummary",
    "resourceReviewNeeded",
    "readiness",
    "failureCode",
  ],
};
const pick = (source, fields) =>
  Object.fromEntries(
    fields
      .filter((key) => source[key] !== undefined)
      .map((key) => [key, structuredClone(source[key])]),
  );
function preview(source, fields, limits) {
  const row = pick(source, fields);
  for (const [key, maxBytes] of Object.entries(limits)) {
    const value = row[key];
    if (typeof value !== "string" || Buffer.byteLength(value) <= maxBytes)
      continue;
    let size = 0,
      text = "";
    for (const char of value) {
      const bytes = Buffer.byteLength(char);
      if (size + bytes > maxBytes - 3) break;
      text += char;
      size += bytes;
    }
    row[key] = text + "…";
    row.previewTruncated = true;
  }
  return row;
}
function projectPreview(project, state) {
  const row = preview(project, keys.projects, {
    name: 512,
    lastError: 2048,
    nativeError: 2048,
  });
  const watch = projectWorkerWatchView(state, project);
  if (watch) row.workerWatch = watch;
  if (project.targets)
    row.targets = project.targets.map((t) =>
      preview(
        t,
        [
          "id",
          "label",
          "workspacePath",
          "worktreeId",
          "terminalHandle",
          "harness",
        ],
        { label: 512 },
      ),
    );
  return row;
}
const newest = (rows) => rows.map((row, index) => ({ row, index })).reverse();

export function panelSnapshot(state, now = Date.now()) {
  const collections = [
    "projects",
    "messages",
    "deliveries",
    "decisions",
    "onboardings",
  ];
  const full = Object.fromEntries(
    collections.map((key) => [key, state[key] ?? []]),
  );
  const noticeStatuses = new Map(
    full.messages
      .filter((m) => m.kind === "report-fault-notice")
      .map((m) => [m.id, m.status]),
  );
  const reportFaults = new Map();
  for (const delivery of full.deliveries) {
    const fault = delivery.reportFault;
    if (
      !fault ||
      Object.hasOwn(delivery, "reportFaultAcknowledgedAt") ||
      reportFaults.has(delivery.projectId)
    )
      continue;
    reportFaults.set(delivery.projectId, {
      fault,
      status: delivery.status,
      noticeStatus:
        noticeStatuses.get(
          reportFaultNoticeId(delivery.projectId, delivery.id),
        ) ?? "unavailable",
    });
  }
  full.onboardings = full.onboardings.map((row) => ({
    ...row,
    ...onboardingView(row, state),
  }));
  const counts = Object.fromEntries(
    collections.map((key) => [key, full[key].length]),
  );
  counts.activeProjects = full.projects.filter(
    (p) => p.status === "active",
  ).length;
  counts.pendingDecisions = full.decisions.filter(
    (d) => d.status === "pending" && d.expiresAt > now,
  ).length;
  counts.queuedItems =
    full.deliveries.filter(
      (d) =>
        d.reportFaultAcknowledgedAt === undefined &&
        ["queued", "blocked", "uncertain"].includes(d.status),
    ).length +
    full.messages.filter(
      (m) => m.direction === "outbound" && m.status === "queued",
    ).length;
  const view = {
    version: state.version,
    ...Object.fromEntries(collections.map((key) => [key, []])),
    settings: pick(state.settings ?? {}, [
      "timezone",
      "quietStart",
      "quietEnd",
      "dailyBudget",
    ]),
    ...(state.worker
      ? {
          worker: {
            ...preview(
              state.worker,
              [
                "status",
                "error",
                "lifecycle",
                "startup",
                "errorSource",
                "errorCode",
              ],
              {
                error: 2048,
                errorCode: 128,
                errorSource: 64,
                lifecycle: 32,
                startup: 32,
              },
            ),
            ...(state.worker.connections
              ? {
                  connections: pick(state.worker.connections, [
                    "status",
                    "active",
                    "connected",
                    "unavailable",
                  ]),
                }
              : {}),
          },
        }
      : {}),
    panel: {
      asOf: now,
      maxBytes: MAX_BYTES,
      counts,
      shown: {},
      omitted: {},
      limited: false,
    },
  };
  // Leave room for final counters and transport-envelope overhead, including JSON escaping.
  let used = Buffer.byteLength(JSON.stringify(view));
  const selected = Object.fromEntries(
    collections.map((key) => [key, new Set()]),
  );
  const add = (key, entry, project = false) => {
    if (selected[key].has(entry.index)) return;
    const row = project
      ? projectPreview(entry.row, state)
      : preview(
          entry.row,
          keys[key],
          key === "messages"
            ? { text: 4096 }
            : key === "decisions"
              ? { title: 512, context: 2048, recommendation: 1024 }
              : { name: 512, error: 2048 },
        );
    if (project) {
      const active = reportFaults.get(row.id);
      if (active)
        row.reportFault = {
          wakeId: active.fault.wakeId,
          dueAt: active.fault.dueAt,
          status: active.status,
          noticeStatus: active.noticeStatus,
          acknowledgement: reportFaultMatchesProject(entry.row, active.fault)
            ? structuredClone(active.fault)
            : null,
        };
    }
    const bytes = Buffer.byteLength(JSON.stringify(row)) + 1;
    if (used + bytes > MAX_BYTES - 4096) return;
    used += bytes;
    selected[key].add(entry.index);
    view[key].push({ row, index: entry.index });
  };
  // Keep actionable configuration intact; large history never displaces project controls.
  for (const entry of full.projects.map((row, index) => ({ row, index })))
    add("projects", entry, true);
  for (const entry of newest(full.decisions).filter(
    ({ row }) => row.status === "pending" && row.expiresAt > now,
  ))
    add("decisions", entry);
  for (const entry of newest(full.onboardings).filter(
    ({ row }) =>
      row.status !== "complete" || row.readiness?.trial === "unverified",
  ))
    add("onboardings", entry);
  for (const entry of newest(full.deliveries).filter(({ row }) =>
    row.reportFaultAcknowledgedAt === undefined &&
    ["uncertain", "blocked", "queued", "sending"].includes(row.status),
  ))
    add("deliveries", entry);
  // Retain the latest project preview even when another project's history dominates.
  const recent = newest(full.messages),
    seenProjects = new Set();
  for (const entry of recent) {
    if (seenProjects.has(entry.row.projectId)) continue;
    seenProjects.add(entry.row.projectId);
    add("messages", entry);
  }
  for (const entry of recent) {
    if (selected.messages.size >= 200) break;
    add("messages", entry);
  }
  for (const entry of newest(full.decisions).slice(0, 30))
    add("decisions", entry);
  for (const entry of newest(full.deliveries).slice(0, 20))
    add("deliveries", entry);
  for (const entry of newest(full.onboardings).slice(0, 5))
    add("onboardings", entry);
  for (const key of collections) {
    view[key] = view[key]
      .sort((a, b) => a.index - b.index)
      .map(({ row }) => row);
    view.panel.shown[key] = view[key].length;
    view.panel.omitted[key] = full[key].length - view[key].length;
  }
  view.panel.limited = collections.some(
    (key) =>
      view.panel.omitted[key] > 0 ||
      view[key].some((row) => row.previewTruncated),
  );
  return view;
}
