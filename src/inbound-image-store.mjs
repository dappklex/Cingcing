// Unwired host foundation. No network, credentials, grants, or canonical ledger.
import { randomBytes, createHmac } from "node:crypto";
import {
  constants,
  mkdirSync,
  lstatSync,
  readdirSync,
  openSync,
  closeSync,
  writeFileSync,
  readFileSync,
  fsyncSync,
  unlinkSync,
  chmodSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

export const IMAGE_LIMITS = Object.freeze({
  maxAnchors: 4000,
  maxProjectAnchors: 512,
  maxAssets: 16000,
  maxJobs: 16000,
  maxTombstones: 4000,
  maxPending: 32,
  maxProjectPending: 8,
  maxImages: 4,
  maxBodyBytes: 32768,
  maxIdBytes: 512,
  maxTransactionBytes: 262144,
  maxDatabaseBytes: 33554432,
  maxJournalBytes: 34603008,
  maxControlBytes: 1048576,
  emergencyBytes: 1048576,
  witnessTtlMs: 30000,
  maxImageBytes: 10000000,
  maxMessageBytes: 20000000,
  maxGlobalBytes: 268435456,
  maxProjectBytes: 67108864,
  maxActiveDownloads: 2,
  maxProjectDownloads: 1,
  maxCacheReads: 2,
  maxProjectCacheReads: 1,
  maxDownloadQueue: 32,
  maxProjectQueue: 8,
  maxStagingFiles: 4,
  downloadMs: 30000,
  idleMs: 5000,
  decodeMs: 5000,
  assetTtlMs: 86400000,
  gcIntervalMs: 60000,
  maxDimension: 8192,
  maxPixels: 20000000,
  maxToolEdge: 1600,
  maxToolBytes: 600000,
});
const codes = new Set([
  "INVALID_INPUT",
  "SOURCE_UNAVAILABLE",
  "CONTEXT_CHANGED",
  "CAPACITY_EXCEEDED",
  "CAPABILITY_UNAVAILABLE",
  "STORAGE_UNAVAILABLE",
  "UNSUPPORTED_IMAGE",
  "DOWNLOAD_FAILED",
  "DECODE_FAILED",
  "DEADLINE_EXCEEDED",
  "TRANSPORT_UNCONFIRMED",
  "CLEANUP_UNCONFIRMED",
  "IMAGE_UNAVAILABLE",
  "OUTCOME_UNKNOWN",
]);
export function fixedImageError(code) {
  const safe = codes.has(code) ? code : "STORAGE_UNAVAILABLE";
  return Object.assign(new Error(`Image foundation unavailable (${safe})`), {
    code: safe,
  });
}
const fail = (code) => {
  throw fixedImageError(code);
};
const bytes = (v) => Buffer.byteLength(v, "utf8");
const plain = (v) =>
  v !== null &&
  typeof v === "object" &&
  Object.getPrototypeOf(v) === Object.prototype;
const id = (v, max = 512) =>
  typeof v === "string" &&
  v.trim() &&
  v.isWellFormed() &&
  bytes(v) <= max &&
  !/[\x00-\x1f\x7f]/.test(v);
function settings(input = {}) {
  if (!plain(input)) fail("INVALID_INPUT");
  const limits = { ...IMAGE_LIMITS };
  for (const [key, value] of Object.entries(input)) {
    if (
      !Object.hasOwn(limits, key) ||
      !Number.isSafeInteger(value) ||
      value < 1 ||
      value > limits[key]
    )
      fail("INVALID_INPUT");
    limits[key] = value;
  }
  if (
    limits.maxDatabaseBytes < 4096 * 16 ||
    limits.emergencyBytes >= limits.maxDatabaseBytes ||
    limits.maxJournalBytes <
      limits.maxDatabaseBytes +
        Math.ceil(limits.maxDatabaseBytes / 4096) * 8 +
        512 ||
    limits.maxControlBytes < 128
  )
    fail("INVALID_INPUT");
  return Object.freeze(limits);
}
const sameInode = (a, b) => a.dev === b.dev && a.ino === b.ino;
function regular(file) {
  const s = lstatSync(file);
  if (!s.isFile() || s.isSymbolicLink() || s.nlink !== 1)
    fail("STORAGE_UNAVAILABLE");
  return s;
}
function exists(file) {
  try {
    return regular(file);
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
}
function syncDirectory(directory) {
  const fd = openSync(
    directory,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
function exclusive(file, data) {
  const fd = openSync(
    file,
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_EXCL |
      constants.O_NOFOLLOW,
    0o600,
  );
  try {
    writeFileSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export async function openInboundImageCatalog({
  directory,
  clock,
  limits: overrides = {},
  faults,
} = {}) {
  if (
    typeof directory !== "string" ||
    !directory ||
    directory.includes("\0") ||
    !clock ||
    typeof clock.now !== "function" ||
    typeof clock.wallNow !== "function" ||
    (faults !== undefined && typeof faults !== "function")
  )
    fail("INVALID_INPUT");
  const limits = settings(overrides);
  // Probe before creating any files; Node's major version alone is insufficient.
  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import("node:sqlite"));
    const probe = new DatabaseSync(":memory:");
    try {
      if (probe.prepare("SELECT 1 AS ok").get().ok !== 1) throw Error();
    } finally {
      probe.close();
    }
  } catch {
    fail("CAPABILITY_UNAVAILABLE");
  }
  const root = resolve(directory),
    file = join(root, "catalog.sqlite"),
    ownerFile = join(root, "owner"),
    keyFile = join(root, "hmac.key");
  let db,
    ownerStat,
    key,
    closed = false,
    sqlClosed = false,
    ownerReleased = false,
    blocked = false,
    lastNow = -Infinity;
  const holds = new Set();
  const boot = randomBytes(32).toString("base64url");
  const tick = () => {
    if (closed || blocked) fail("CONTEXT_CHANGED");
    let now, wall;
    try {
      now = clock.now();
      wall = clock.wallNow();
    } catch {
      blocked = true;
      fail("CONTEXT_CHANGED");
    }
    if (
      !Number.isFinite(now) ||
      now < 0 ||
      now < lastNow ||
      !Number.isFinite(wall) ||
      wall < 0
    ) {
      blocked = true;
      fail("CONTEXT_CHANGED");
    }
    lastNow = now;
    return now;
  };
  const inspect = () => {
    let total = 0,
      control = 0;
    for (const name of readdirSync(root)) {
      if (name === "cache") {
        const dir = lstatSync(join(root, name));
        if (!dir.isDirectory() || dir.isSymbolicLink())
          fail("STORAGE_UNAVAILABLE");
        continue;
      }
      if (
        ![
          "catalog.sqlite",
          "catalog.sqlite-journal",
          "hmac.key",
          "owner",
        ].includes(name)
      )
        fail("STORAGE_UNAVAILABLE");
      const s = regular(join(root, name));
      total += s.size;
      const max =
        name === "catalog.sqlite"
          ? limits.maxDatabaseBytes
          : name === "catalog.sqlite-journal"
            ? limits.maxJournalBytes
            : limits.maxControlBytes;
      if (s.size > max) fail("CAPACITY_EXCEEDED");
      if (name === "owner" || name === "hmac.key") control += s.size;
    }
    if (
      control > limits.maxControlBytes ||
      total >
        limits.maxDatabaseBytes +
          limits.maxJournalBytes +
          limits.maxControlBytes
    )
      fail("CAPACITY_EXCEEDED");
  };
  const releaseOwner = () => {
    if (ownerStat && sameInode(regular(ownerFile), ownerStat)) {
      unlinkSync(ownerFile);
      ownerStat = null;
    } else if (ownerStat) fail("STORAGE_UNAVAILABLE");
  };
  try {
    tick();
    mkdirSync(root, { recursive: true, mode: 0o700 });
    if (!lstatSync(root).isDirectory() || lstatSync(root).isSymbolicLink())
      fail("STORAGE_UNAVAILABLE");
    chmodSync(root, 0o700);
    inspect();
    exclusive(ownerFile, JSON.stringify({ version: 1, nonce: boot }));
    ownerStat = regular(ownerFile);
    const existingDb = exists(file);
    if (existingDb) {
      db = new DatabaseSync(file);
      if (db.prepare("PRAGMA user_version").get().user_version !== 1)
        fail("STORAGE_UNAVAILABLE");
    }
    const keyStat = exists(keyFile);
    if (!keyStat && existingDb) fail("SOURCE_UNAVAILABLE");
    if (!keyStat) exclusive(keyFile, randomBytes(32));
    key = readFileSync(keyFile);
    if (key.length !== 32) fail("SOURCE_UNAVAILABLE");
    chmodSync(keyFile, 0o600);
    if (!existingDb) {
      exclusive(file, Buffer.alloc(0));
      db = new DatabaseSync(file);
    }
    chmodSync(file, 0o600);
    db.exec(`PRAGMA busy_timeout=0; PRAGMA foreign_keys=ON; PRAGMA temp_store=MEMORY;
      PRAGMA page_size=4096; PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL;
      PRAGMA max_page_count=${Math.floor(limits.maxDatabaseBytes / 4096)};`);
    if (
      db.prepare("PRAGMA journal_mode").get().journal_mode !== "delete" ||
      db.prepare("PRAGMA page_size").get().page_size !== 4096
    )
      fail("STORAGE_UNAVAILABLE");
    if (!existingDb) {
      db.exec("BEGIN IMMEDIATE");
      try {
        db.exec(`CREATE TABLE sources(
          id TEXT PRIMARY KEY, source_key TEXT UNIQUE NOT NULL, project TEXT NOT NULL,
          app TEXT NOT NULL, message TEXT NOT NULL, event TEXT NOT NULL, boot TEXT NOT NULL,
          canonical TEXT NOT NULL, manifest_mac TEXT NOT NULL, route TEXT NOT NULL,
          image_count INTEGER NOT NULL CHECK(image_count BETWEEN 1 AND 4),
          deadline REAL NOT NULL, local_id TEXT UNIQUE, row_fingerprint TEXT,
          state TEXT NOT NULL CHECK(state IN ('pending','observed','unavailable')),
          reason TEXT, created_wall REAL NOT NULL);
          CREATE TABLE tombstones(anchor_id TEXT PRIMARY KEY REFERENCES sources(id), invalidated INTEGER NOT NULL CHECK(invalidated IN(0,1)), reason TEXT);
          CREATE TABLE assets(ref TEXT PRIMARY KEY,anchor_id TEXT NOT NULL REFERENCES sources(id),image_index INTEGER NOT NULL,UNIQUE(anchor_id,image_index));
          CREATE TABLE jobs(asset_ref TEXT PRIMARY KEY REFERENCES assets(ref),state TEXT NOT NULL CHECK(state='idle'));
          PRAGMA user_version=1;`);
        faults?.("bootstrap");
        db.exec("COMMIT");
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    }
    // Additive private A2 state: still one bounded logical job per original asset.
    // No canonical ledger change; old A1 code refuses the cache directory on open.
    if (
      !db
        .prepare("PRAGMA table_info(jobs)")
        .all()
        .some((c) => c.name === "cache_record")
    ) {
      db.exec("BEGIN IMMEDIATE");
      try {
        db.exec("ALTER TABLE jobs ADD COLUMN cache_record TEXT");
        db.exec("COMMIT");
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    }
    // Refuse a forged/corrupt v1 header before returning any callable catalog.
    for (const [table, columns] of Object.entries({
      sources:
        "id,source_key,project,app,message,event,boot,canonical,manifest_mac,route,image_count,deadline,local_id,row_fingerprint,state,reason,created_wall",
      tombstones: "anchor_id,invalidated,reason",
      assets: "ref,anchor_id,image_index",
      jobs: "asset_ref,state",
    }))
      db.prepare(`SELECT ${columns} FROM ${table} LIMIT 0`).all();
    if (
      db.prepare("PRAGMA quick_check(1)").get().quick_check !== "ok" ||
      db.prepare("PRAGMA foreign_key_check").get()
    )
      fail("STORAGE_UNAVAILABLE");
    inspect();
    syncDirectory(root);
    syncDirectory(dirname(root));
  } catch (e) {
    let disposed = true;
    try {
      db?.close();
    } catch {
      disposed = false;
    }
    if (disposed)
      try {
        releaseOwner();
      } catch {}
    key?.fill(0);
    if (codes.has(e.code)) throw fixedImageError(e.code);
    fail("STORAGE_UNAVAILABLE");
  }
  const get = (key) =>
    db.prepare("SELECT * FROM sources WHERE source_key=?").get(key);
  const projectCounts = (project) =>
    db
      .prepare(
        "SELECT count(*) n,coalesce(sum(image_count),0) images,coalesce(sum(CASE WHEN state='pending' AND boot=? THEN 1 ELSE 0 END),0) pending FROM sources WHERE project=?",
      )
      .get(boot, project);
  const cacheRows = () =>
    db
      .prepare(
        "SELECT jobs.asset_ref,jobs.cache_record,sources.project,sources.boot,sources.state source_state,sources.id anchor_id,assets.image_index FROM jobs JOIN assets ON assets.ref=jobs.asset_ref JOIN sources ON sources.id=assets.anchor_id WHERE jobs.cache_record IS NOT NULL",
      )
      .all()
      .map((r) => ({
        ...JSON.parse(r.cache_record),
        ref: r.asset_ref,
        projectId: r.project,
        anchorId: r.anchor_id,
        index: r.image_index,
        currentBoot: r.boot === boot,
        sourceAvailable: r.source_state === "observed",
      }));
  const cacheGet = (ref) => cacheRows().find((r) => r.ref === ref);
  const cacheCounts = () => {
    const rows = cacheRows();
    return {
      activeDownloads: rows.filter(
        (r) =>
          ["active", "uncertain", "cleanup"].includes(r.phase) && r.currentBoot,
      ).length,
      queuedDownloads: rows.filter((r) => r.phase === "queued" && r.currentBoot)
        .length,
      reservedBytes: rows.reduce((n, r) => n + r.reservedBytes, 0),
      cleanupHolds: holds.size,
    };
  };
  const cacheWrite = (ref, value) => {
    const encoded = JSON.stringify(value);
    if (bytes(encoded) > 16384) fail("CAPACITY_EXCEEDED");
    db.prepare("UPDATE jobs SET cache_record=? WHERE asset_ref=?").run(
      encoded,
      ref,
    );
  };
  const counts = () => {
    const s = db
      .prepare(
        "SELECT count(*) anchors,coalesce(sum(image_count),0) assetSlots,coalesce(sum(CASE WHEN state='pending' AND boot=? THEN 1 ELSE 0 END),0) pending FROM sources",
      )
      .get(boot);
    return {
      ...s,
      ...cacheCounts(),
      assets: db.prepare("SELECT count(*) n FROM assets").get().n,
      jobs: db.prepare("SELECT count(*) n FROM jobs").get().n,
      tombstoneSlots: db.prepare("SELECT count(*) n FROM tombstones").get().n,
      tombstones: db
        .prepare("SELECT count(*) n FROM tombstones WHERE invalidated=1")
        .get().n,
    };
  };
  const transaction = (point, input, fn, { admit = false } = {}) => {
    tick();
    const n = bytes(JSON.stringify(input));
    if (n > limits.maxTransactionBytes) fail("CAPACITY_EXCEEDED");
    inspect();
    if (admit) {
      const pages = db.prepare("PRAGMA page_count").get().page_count,
        free = db.prepare("PRAGMA freelist_count").get().freelist_count;
      if (
        (pages - free + Math.ceil(n / 4096) + 16) * 4096 >
        limits.maxDatabaseBytes - limits.emergencyBytes
      )
        fail("CAPACITY_EXCEEDED");
    }
    let began = false;
    try {
      db.exec("BEGIN IMMEDIATE");
      began = true;
      const result = fn();
      faults?.(point);
      inspect();
      db.exec("COMMIT");
      return result;
    } catch (e) {
      if (began)
        try {
          db.exec("ROLLBACK");
        } catch {}
      blocked = true;
      fail("STORAGE_UNAVAILABLE");
    }
  };
  const api = {
    limits,
    tick,
    mac(value) {
      tick();
      const serialized = JSON.stringify(value);
      if (bytes(serialized) > limits.maxTransactionBytes)
        fail("CAPACITY_EXCEEDED");
      return createHmac("sha256", key).update(serialized).digest("hex");
    },
    sourceKey(project, app, message) {
      if (![project, app, message].every((v) => id(v, limits.maxIdBytes)))
        fail("INVALID_INPUT");
      return JSON.stringify([project, app, message]);
    },
    source(sourceKey) {
      tick();
      if (typeof sourceKey !== "string" || bytes(sourceKey) > 4096)
        fail("INVALID_INPUT");
      const r = get(sourceKey);
      return r ? { ...r, currentBoot: r.boot === boot } : undefined;
    },
    reserveSource(input) {
      tick();
      if (
        !plain(input) ||
        ![
          "sourceKey",
          "projectId",
          "appId",
          "messageId",
          "eventId",
          "manifestMac",
          "canonicalJson",
          "routeJson",
          "imageCount",
          "deadline",
        ].every((k) => Object.hasOwn(input, k)) ||
        Object.keys(input).length !== 10
      )
        fail("INVALID_INPUT");
      const {
        sourceKey,
        projectId,
        appId,
        messageId,
        eventId,
        manifestMac,
        canonicalJson,
        routeJson,
        imageCount,
        deadline,
      } = input;
      if (
        ![projectId, appId, messageId, eventId].every((v) =>
          id(v, limits.maxIdBytes),
        ) ||
        sourceKey !== JSON.stringify([projectId, appId, messageId]) ||
        !/^[a-f0-9]{64}$/.test(manifestMac) ||
        typeof canonicalJson !== "string" ||
        typeof routeJson !== "string" ||
        !Number.isInteger(imageCount) ||
        imageCount < 1 ||
        imageCount > limits.maxImages ||
        !Number.isFinite(deadline) ||
        deadline <= lastNow
      )
        fail("INVALID_INPUT");
      if (bytes(canonicalJson) > limits.maxBodyBytes) fail("CAPACITY_EXCEEDED");
      const prior = get(sourceKey);
      if (prior) fail("SOURCE_UNAVAILABLE");
      const c = counts(),
        p = projectCounts(projectId);
      if (
        c.anchors >= limits.maxAnchors ||
        p.n >= limits.maxProjectAnchors ||
        c.tombstoneSlots >= limits.maxTombstones ||
        c.assetSlots + imageCount > limits.maxAssets ||
        c.assetSlots + imageCount > limits.maxJobs ||
        c.pending >= limits.maxPending ||
        p.pending >= limits.maxProjectPending
      )
        fail("CAPACITY_EXCEEDED");
      const anchorId = randomBytes(32).toString("base64url");
      return transaction(
        "reserve",
        input,
        () => {
          db.prepare(
            "INSERT INTO sources(id,source_key,project,app,message,event,boot,canonical,manifest_mac,route,image_count,deadline,state,created_wall) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'pending',?)",
          ).run(
            anchorId,
            sourceKey,
            projectId,
            appId,
            messageId,
            eventId,
            boot,
            canonicalJson,
            manifestMac,
            routeJson,
            imageCount,
            deadline,
            clock.wallNow(),
          );
          db.prepare("INSERT INTO tombstones VALUES(?,0,NULL)").run(anchorId);
          return { ...get(sourceKey), currentBoot: true };
        },
        { admit: true },
      );
    },
    observeVerified(anchorId, { localInboundId, rowFingerprint }) {
      tick();
      if (
        !id(localInboundId, limits.maxIdBytes) ||
        typeof rowFingerprint !== "string" ||
        !/^[a-f0-9]{64}$/.test(rowFingerprint)
      )
        fail("INVALID_INPUT");
      const r = db.prepare("SELECT * FROM sources WHERE id=?").get(anchorId);
      if (!r || r.boot !== boot || r.state === "unavailable")
        fail("SOURCE_UNAVAILABLE");
      if (r.state === "observed") {
        if (
          r.local_id !== localInboundId ||
          r.row_fingerprint !== rowFingerprint
        )
          fail("SOURCE_UNAVAILABLE");
        return {
          state: "observed",
          mediaRefs: db
            .prepare(
              "SELECT ref FROM assets WHERE anchor_id=? ORDER BY image_index",
            )
            .all(anchorId)
            .map((x) => x.ref),
        };
      }
      return transaction(
        "observe",
        { anchorId, localInboundId, rowFingerprint },
        () => {
          const refs = [];
          for (let i = 0; i < r.image_count; i++) {
            const ref = randomBytes(32).toString("base64url");
            refs.push(ref);
            db.prepare("INSERT INTO assets VALUES(?,?,?)").run(
              ref,
              anchorId,
              i,
            );
            db.prepare(
              "INSERT INTO jobs(asset_ref,state) VALUES(?,'idle')",
            ).run(ref);
          }
          db.prepare(
            "UPDATE sources SET state='observed',local_id=?,row_fingerprint=? WHERE id=?",
          ).run(localInboundId, rowFingerprint, anchorId);
          return { state: "observed", mediaRefs: refs };
        },
      );
    },
    invalidate(anchorId, { code = "SOURCE_UNAVAILABLE" } = {}) {
      tick();
      if (!codes.has(code)) fail("INVALID_INPUT");
      const r = db
        .prepare("SELECT state FROM sources WHERE id=?")
        .get(anchorId);
      if (!r || r.state === "unavailable") return;
      transaction("invalidate", { anchorId, code }, () => {
        db.prepare(
          "UPDATE sources SET state='unavailable',reason=? WHERE id=?",
        ).run(code, anchorId);
        db.prepare(
          "UPDATE tombstones SET invalidated=1,reason=? WHERE anchor_id=?",
        ).run(code, anchorId);
      });
    },
    holdCleanup() {
      tick();
      const proof = Object.freeze({});
      holds.add(proof);
      return proof;
    },
    releaseCleanup(proof) {
      if (!holds.delete(proof)) fail("INVALID_INPUT");
    },
    cacheRows() {
      tick();
      return cacheRows();
    },
    cacheJob(ref) {
      tick();
      return cacheGet(ref);
    },
    cacheReserve(ref, { bytes: reservedBytes, deadlineAt }) {
      tick();
      if (cacheGet(ref)) fail("OUTCOME_UNKNOWN");
      const asset = db
        .prepare(
          "SELECT assets.image_index,sources.* FROM assets JOIN sources ON sources.id=assets.anchor_id WHERE ref=?",
        )
        .get(ref);
      if (!asset || asset.boot !== boot || asset.state !== "observed")
        fail("SOURCE_UNAVAILABLE");
      if (
        !Number.isSafeInteger(reservedBytes) ||
        reservedBytes <= 0 ||
        !Number.isFinite(deadlineAt)
      )
        fail("INVALID_INPUT");
      const rows = cacheRows(),
        q = rows.filter((r) => r.phase === "queued"),
        project = rows.filter((r) => r.projectId === asset.project);
      if (
        q.length >= limits.maxDownloadQueue ||
        q.filter((r) => r.projectId === asset.project).length >=
          limits.maxProjectQueue ||
        rows.reduce((n, r) => n + r.reservedBytes, 0) + reservedBytes >
          limits.maxGlobalBytes ||
        project.reduce((n, r) => n + r.reservedBytes, 0) + reservedBytes >
          limits.maxProjectBytes ||
        rows
          .filter((r) => r.anchorId === asset.id)
          .reduce((n, r) => n + (r.rawBytes ?? limits.maxImageBytes), 0) +
          limits.maxImageBytes >
          limits.maxMessageBytes
      )
        fail("CAPACITY_EXCEEDED");
      const record = {
        phase: "queued",
        reservedBytes,
        deadlineAt,
        files: [],
        rawBytes: null,
        code: null,
      };
      transaction(
        "cache-reserve",
        { ref, record },
        () => cacheWrite(ref, record),
        { admit: true },
      );
      return cacheGet(ref);
    },
    cacheActivate(ref) {
      tick();
      const r = cacheGet(ref);
      if (!r || r.phase !== "queued" || !r.currentBoot || !r.sourceAvailable)
        fail("SOURCE_UNAVAILABLE");
      const active = cacheRows().filter(
        (r) =>
          ["active", "uncertain", "cleanup"].includes(r.phase) && r.currentBoot,
      );
      if (
        active.length >= limits.maxActiveDownloads ||
        active.filter((x) => x.projectId === r.projectId).length >=
          limits.maxProjectDownloads
      )
        return false;
      transaction("cache-active", { ref }, () =>
        cacheWrite(ref, { ...r, phase: "active" }),
      );
      return true;
    },
    cacheUpdate(ref, patch) {
      tick();
      const r = cacheGet(ref);
      if (!r || !["active", "uncertain", "cleanup", "failed"].includes(r.phase))
        fail("SOURCE_UNAVAILABLE");
      if (patch.files && patch.files.length > 2) fail("CAPACITY_EXCEEDED");
      transaction("cache-update", { ref, patch }, () =>
        cacheWrite(ref, { ...r, ...patch }),
      );
    },
    cacheFinish(ref, files, checkCurrent) {
      tick();
      checkCurrent();
      const r = cacheGet(ref);
      if (
        !r ||
        r.phase !== "active" ||
        !r.currentBoot ||
        !r.sourceAvailable ||
        files.length !== 2
      )
        fail("SOURCE_UNAVAILABLE");
      const expiresAt = lastNow + limits.assetTtlMs;
      transaction("cache-finish", { ref, files }, () => {
        cacheWrite(ref, {
          ...r,
          phase: "ready",
          files,
          reservedBytes: files.reduce((n, f) => n + f.bytes, 0),
          expiresAt,
        });
      });
      try {
        faults?.("cache-finish-response");
      } catch {
        fail("OUTCOME_UNKNOWN");
      }
      return cacheGet(ref);
    },
    cacheCleanup(ref) {
      tick();
      const r = cacheGet(ref);
      if (!r) return;
      transaction("cache-cleanup", { ref }, () =>
        cacheWrite(ref, { ...r, phase: "cleanup" }),
      );
    },
    cacheCleaned(ref, code = "DOWNLOAD_FAILED") {
      tick();
      const r = cacheGet(ref);
      if (!r) return;
      transaction("cache-cleaned", { ref }, () =>
        cacheWrite(ref, {
          ...r,
          phase: "failed",
          files: [],
          reservedBytes: 0,
          code,
        }),
      );
    },
    lookup(ref) {
      tick();
      if (typeof ref !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(ref))
        fail("INVALID_INPUT");
      const r = db
        .prepare(
          "SELECT assets.ref,sources.boot,sources.state FROM assets JOIN sources ON assets.anchor_id=sources.id WHERE ref=?",
        )
        .get(ref);
      const job = cacheGet(ref);
      return r
        ? {
            mediaRef: r.ref,
            state:
              r.boot === boot &&
              r.state === "observed" &&
              (!job || (job.phase === "ready" && lastNow < job.expiresAt))
                ? job
                  ? "ready"
                  : "observed"
                : "unavailable",
          }
        : undefined;
    },
    stats() {
      if (closed) fail("CONTEXT_CHANGED");
      return Object.freeze(counts());
    },
    close() {
      if (sqlClosed && ownerReleased) return;
      // Fence business access immediately; unfinished cleanup remains retryable.
      // SQL close and owner unlink are separate physical completion receipts.
      closed = true;
      try {
        if (holds.size) fail("CLEANUP_UNCONFIRMED");
        if (!sqlClosed) {
          faults?.("close");
          db.close();
          sqlClosed = true;
          key.fill(0);
        }
        if (!ownerReleased) {
          releaseOwner();
          ownerReleased = true;
        }
      } catch (e) {
        blocked = true;
        fail(
          e.code === "CLEANUP_UNCONFIRMED"
            ? "CLEANUP_UNCONFIRMED"
            : "STORAGE_UNAVAILABLE",
        );
      }
    },
  };
  return Object.freeze(
    Object.fromEntries(
      Object.entries(api).map(([name, value]) => [
        name,
        typeof value !== "function"
          ? value
          : (...args) => {
              try {
                return value(...args);
              } catch (e) {
                if (codes.has(e.code)) throw fixedImageError(e.code);
                blocked = true;
                throw fixedImageError("STORAGE_UNAVAILABLE");
              }
            },
      ]),
    ),
  );
}
