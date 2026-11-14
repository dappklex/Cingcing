// Private, unwired A2 cache. Constructor paths are trusted host input, never tool input.
import {
  open,
  mkdir,
  lstat,
  readdir,
  rename,
  unlink,
  chmod,
} from "node:fs/promises";
import { constants, lstatSync } from "node:fs";
import { join, resolve } from "node:path";
import { randomBytes, createHash } from "node:crypto";
import { fixedImageError } from "./inbound-image-store.mjs";
const fail = (code) => {
  throw fixedImageError(code);
};
const validName = (v) => typeof v === "string" && /^[A-Za-z0-9_-]{43}$/.test(v);
const regular = (s) => s.isFile() && s.nlink === 1 && !s.isSymbolicLink();
const same = (a, b) => a.dev === b.dev && a.ino === b.ino;
// Staging handles retain an in-memory stat; ready records persist dev/ino.
const expectedIdentity = (file) => {
  const value = file.inode ?? file;
  if (
    file.inode ||
    Object.hasOwn(value, "dev") ||
    Object.hasOwn(value, "ino")
  ) {
    if (![value.dev, value.ino].every((n) => Number.isSafeInteger(n) && n >= 0))
      fail("STORAGE_UNAVAILABLE");
    return value;
  }
  return null;
};
export async function createInboundImageCache({
  directory,
  catalog,
  clock,
  faults,
} = {}) {
  if (
    typeof directory !== "string" ||
    !catalog ||
    !clock ||
    typeof clock.setTimeout !== "function" ||
    typeof clock.clearTimeout !== "function"
  )
    fail("INVALID_INPUT");
  const root = resolve(directory),
    staging = join(root, "staging"),
    blobs = join(root, "blobs"),
    limits = catalog.limits,
    sessions = new Map();
  let closed = false,
    gcWork = null,
    gcRequested = false,
    gcTimer;
  const cleanupWork = new Map(),
    reads = new Set();
  const parents = [];
  for (const dir of [root, staging, blobs]) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const s = await lstat(dir);
    if (!s.isDirectory() || s.isSymbolicLink()) fail("STORAGE_UNAVAILABLE");
    await chmod(dir, 0o700);
    parents.push({ path: dir, dev: s.dev, ino: s.ino });
  }
  const verifyParents = () => {
    for (const expected of parents) {
      const s = lstatSync(expected.path);
      if (!s.isDirectory() || s.isSymbolicLink() || !same(s, expected))
        fail("STORAGE_UNAVAILABLE");
    }
  };
  const path = (file, location = file.location) => {
    if (!validName(file.id) || !["staging", "blob"].includes(location))
      fail("STORAGE_UNAVAILABLE");
    return join(location === "blob" ? blobs : staging, file.id);
  };
  const hit = async (point, detail) => {
    try {
      await faults?.(point, detail);
    } catch {
      fail("STORAGE_UNAVAILABLE");
    }
  };
  const projection = (files) =>
    [...files.values()].map(({ role, id, location }) => ({
      role,
      id,
      location,
    }));
  async function identity(file) {
    verifyParents();
    const expected = expectedIdentity(file);
    const s = await file.fh.stat(),
      p = await lstat(path(file));
    if (
      !regular(s) ||
      !regular(p) ||
      !same(s, p) ||
      (expected && !same(s, expected))
    )
      fail("STORAGE_UNAVAILABLE");
    return s;
  }
  async function drop(file) {
    const expected = expectedIdentity(file);
    try {
      verifyParents();
    } catch (e) {
      if (!file.fh && !expected) return;
      if (file.fh) {
        await file.fh.close();
        file.fh = null;
      }
      throw e;
    }
    if (file.fh) {
      await hit("close", file);
      await file.fh.close();
      file.fh = null;
    }
    // A planned name can have been renamed before a failed catalog transaction.
    for (const location of ["staging", "blob"]) {
      const p = path(file, location);
      let s;
      try {
        s = await lstat(p);
      } catch (e) {
        if (e.code === "ENOENT") continue;
        throw e;
      }
      if (!regular(s) || (expected && !same(s, expected)))
        fail("STORAGE_UNAVAILABLE");
      await hit("unlink", file);
      await unlink(p);
    }
  }
  async function hash(file, check) {
    const before = await identity(file);
    check();
    let pos = 0;
    const digest = createHash("sha256"),
      buf = Buffer.alloc(65536);
    for (;;) {
      const { bytesRead } = await file.fh.read(buf, 0, buf.length, pos);
      check();
      if (!bytesRead) break;
      pos += bytesRead;
      if (pos > limits.maxImageBytes) fail("CAPACITY_EXCEEDED");
      digest.update(buf.subarray(0, bytesRead));
    }
    const after = await identity(file);
    check();
    if (
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      pos !== after.size
    )
      fail("STORAGE_UNAVAILABLE");
    return {
      bytes: pos,
      digest: digest.digest("hex"),
      dev: after.dev,
      ino: after.ino,
    };
  }
  async function performCleanup(ref, code) {
    const job = catalogJobSafe(ref),
      session = sessions.get(ref);
    let updated = true;
    try {
      catalog.cacheCleanup(ref);
    } catch {
      updated = false;
    }
    // Fence publication first, but retain files and quota through actual FD close
    // and disposal of any private buffer still owned by this cache.
    if ([...reads].some((read) => read.ref === ref))
      fail("CLEANUP_UNCONFIRMED");
    const files = session ? [...session.files.values()] : (job?.files ?? []);
    try {
      for (const file of files) await drop(file);
    } catch {
      fail("CLEANUP_UNCONFIRMED");
    }
    sessions.delete(ref);
    try {
      catalog.cacheCleaned(ref, code);
    } catch {
      updated = false;
    }
    return { closed: true, metadataUpdated: updated };
  }
  function releaseRead(read) {
    if (read.fh || read.running || read.closeTask) fail("CLEANUP_UNCONFIRMED");
    if (!reads.delete(read)) return;
    read.bytes?.fill(0);
    read.disposed = true;
    catalog.releaseCleanup(read.hold);
  }
  function closeReadFd(read) {
    if (read.closeTask) return read.closeTask;
    if (!read.fh) return Promise.resolve();
    const fh = read.fh;
    read.closeTask = (async () => {
      try {
        await hit("read-close", { ref: read.ref, fh });
        await fh.close();
        if (fh.fd !== -1) fail("CLEANUP_UNCONFIRMED");
        read.fh = null;
        read.closeFailed = false;
      } catch {
        read.closeFailed = true;
        fail("CLEANUP_UNCONFIRMED");
      } finally {
        read.closeTask = null;
      }
    })();
    return read.closeTask;
  }
  async function collectGc() {
    for (const job of catalog.cacheRows()) {
      if (
        job.currentBoot &&
        ["queued", "active", "uncertain"].includes(job.phase)
      )
        continue;
      if (job.phase === "failed" && job.reservedBytes === 0) continue;
      if (
        job.currentBoot &&
        job.sourceAvailable &&
        job.phase === "ready" &&
        catalog.tick() < job.expiresAt
      )
        continue;
      catalog.cacheCleanup(job.ref);
      await api.cleanup(job.ref, job.code ?? "IMAGE_UNAVAILABLE");
    }
    // Bound scanning; every file must have a durably planned opaque identity.
    const known = new Set(
      catalog.cacheRows().flatMap((j) => j.files.map((f) => f.id)),
    );
    for (const dir of [staging, blobs]) {
      const entries = await readdir(dir);
      if (entries.length > 32004) fail("CAPACITY_EXCEEDED");
      for (const name of entries)
        if (!validName(name) || !known.has(name)) fail("STORAGE_UNAVAILABLE");
    }
  }
  const api = {
    stats() {
      return {
        gcRunning: gcWork !== null,
        pendingReads: [...reads].filter((r) => !r.published).length,
        bufferLeases: [...reads].filter((r) => r.published).length,
        stagingFiles: [...sessions.values()].reduce(
          (n, s) =>
            n +
            [...s.files.values()].filter((f) => f.location === "staging")
              .length,
          0,
        ),
      };
    },
    async stage(job, check) {
      if (closed) fail("CONTEXT_CHANGED");
      check();
      verifyParents();
      if (sessions.has(job.ref)) fail("SOURCE_UNAVAILABLE");
      const session = { ref: job.ref, files: new Map() };
      sessions.set(job.ref, session);
      const stage = {
        async output(role) {
          if (closed) fail("CONTEXT_CHANGED");
          check();
          if (
            !["raw", "image", "tool"].includes(role) ||
            session.files.has(role) ||
            session.files.size >= 2 ||
            api.stats().stagingFiles >= limits.maxStagingFiles
          )
            fail("CAPACITY_EXCEEDED");
          const file = {
            id: randomBytes(32).toString("base64url"),
            role,
            location: "staging",
            fh: null,
            bytes: 0,
          };
          session.files.set(role, file);
          catalog.cacheUpdate(job.ref, { files: projection(session.files) });
          await hit("create", file);
          check();
          verifyParents();
          file.fh = await open(
            path(file),
            constants.O_RDWR |
              constants.O_CREAT |
              constants.O_EXCL |
              constants.O_NOFOLLOW,
            0o600,
          );
          check();
          file.inode = await identity(file);
          check();
          return file;
        },
        async write(chunk) {
          const file = session.files.get("raw");
          check();
          if (
            !Buffer.isBuffer(chunk) ||
            file.bytes + chunk.length > limits.maxImageBytes
          )
            fail("CAPACITY_EXCEEDED");
          let at = 0;
          while (at < chunk.length) {
            await hit("write", file);
            check();
            const { bytesWritten } = await file.fh.write(
              chunk,
              at,
              chunk.length - at,
              file.bytes,
            );
            check();
            if (!bytesWritten) fail("STORAGE_UNAVAILABLE");
            file.bytes += bytesWritten;
            at += bytesWritten;
          }
        },
        async drop(role) {
          const file = session.files.get(role);
          await drop(file);
          session.files.delete(role);
          catalog.cacheUpdate(job.ref, { files: projection(session.files) });
        },
        finishRaw() {
          catalog.cacheUpdate(job.ref, {
            rawBytes: session.files.get("raw").bytes,
          });
        },
        get(role) {
          return session.files.get(role);
        },
      };
      await stage.output("raw");
      return stage;
    },
    async commit(job, outputs, check) {
      const session = sessions.get(job.ref),
        files = [];
      if (!session || session.files.has("raw") || session.files.size !== 2)
        fail("STORAGE_UNAVAILABLE");
      for (const role of ["image", "tool"]) {
        check();
        const file = session.files.get(role),
          metadata = outputs[role],
          actual = await hash(file, check);
        check();
        if (
          actual.bytes !== metadata.bytes ||
          (role === "tool" && actual.bytes > limits.maxToolBytes)
        )
          fail("DECODE_FAILED");
        await hit("fsync", file);
        check();
        await file.fh.sync();
        check();
        await hit("rename", file);
        check();
        verifyParents();
        await rename(path(file), path(file, "blob"));
        file.location = "blob";
        check();
        await identity(file);
        check();
        files.push({
          id: file.id,
          role,
          location: "blob",
          ...metadata,
          ...actual,
        });
      }
      await hit("dirsync");
      check();
      for (const dir of [staging, blobs]) {
        const handle = await open(
          dir,
          constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
        );
        try {
          await handle.sync();
        } finally {
          await handle.close();
        }
        check();
      }
      for (const file of session.files.values()) {
        await file.fh.close();
        file.fh = null;
        check();
      }
      let result;
      try {
        result = catalog.cacheFinish(job.ref, files, check);
      } catch (e) {
        if (e.code !== "OUTCOME_UNKNOWN") throw e;
        result = catalog.cacheJob(job.ref);
        if (result?.phase !== "ready") throw e;
      }
      check();
      return result;
    },
    cleanup(ref, code = "DOWNLOAD_FAILED") {
      if (cleanupWork.has(ref)) return cleanupWork.get(ref);
      const work = performCleanup(ref, code).finally(() =>
        cleanupWork.delete(ref),
      );
      cleanupWork.set(ref, work);
      return work;
    },
    async openValidated(ref, check) {
      if (closed) fail("CONTEXT_CHANGED");
      check();
      const job = catalog.cacheJob(ref);
      const available = () => {
        const latest = catalog.cacheJob(ref);
        if (
          !latest?.currentBoot ||
          !latest.sourceAvailable ||
          latest.phase !== "ready" ||
          catalog.tick() >= job.expiresAt ||
          catalog.tick() >= latest.expiresAt
        )
          fail("IMAGE_UNAVAILABLE");
      };
      available();
      if (
        reads.size >= limits.maxCacheReads ||
        [...reads].filter((r) => r.projectId === job.projectId).length >=
          limits.maxProjectCacheReads
      )
        fail("CAPACITY_EXCEEDED");
      // Register synchronously, before even the first open await. An abandoned
      // promise cannot surrender ownership of an eventual FileHandle.
      const read = {
        ref,
        projectId: job.projectId,
        hold: catalog.holdCleanup(),
        running: true,
        fh: null,
        closeTask: null,
        closeFailed: false,
        published: false,
        disposed: false,
      };
      reads.add(read);
      const current = () => {
        if (closed || read.disposed) fail("CONTEXT_CHANGED");
        check();
        if (closed || read.disposed) fail("CONTEXT_CHANGED");
        available();
        // Trusted synchronous callbacks may reenter close/dispose too.
        if (closed || read.disposed) fail("CONTEXT_CHANGED");
      };
      const meta = job.files.find((f) => f.role === "tool");
      try {
        await hit("read-open", { ref });
        current();
        read.fh = await open(
          path(meta),
          constants.O_RDONLY | constants.O_NOFOLLOW,
        );
        current();
        await hit("read-opened", { ref, fh: read.fh });
        current();
        const file = { ...meta, fh: read.fh },
          actual = await hash(file, current);
        current();
        if (
          actual.digest !== meta.digest ||
          actual.bytes !== meta.bytes ||
          actual.dev !== meta.dev ||
          actual.ino !== meta.ino ||
          actual.bytes > limits.maxToolBytes
        )
          fail("STORAGE_UNAVAILABLE");
        const bytes = (read.bytes = Buffer.alloc(actual.bytes));
        await hit("read", { ref, fh: read.fh });
        current();
        let position = 0;
        while (position < bytes.length) {
          const { bytesRead } = await read.fh.read(
            bytes,
            position,
            bytes.length - position,
            position,
          );
          current();
          if (!bytesRead) fail("STORAGE_UNAVAILABLE");
          position += bytesRead;
        }
        if (createHash("sha256").update(bytes).digest("hex") !== meta.digest)
          fail("STORAGE_UNAVAILABLE");
        await identity(file);
        current();
        await closeReadFd(read);
        current();
        read.published = true;
        return {
          bytes,
          mimeType: meta.mimeType,
          width: meta.width,
          height: meta.height,
          checkCurrent: current,
          dispose() {
            releaseRead(read);
          },
        };
      } catch (e) {
        // A failed close is retried only by an explicit cleanup attempt, never
        // treated as evidence that the descriptor disappeared.
        if (read.fh && !read.closeFailed) await closeReadFd(read);
        throw fixedImageError(read.fh ? "CLEANUP_UNCONFIRMED" : e.code);
      } finally {
        read.running = false;
        if (!read.published && !read.fh && !read.closeTask) releaseRead(read);
      }
    },
    async drainReadCleanup() {
      await Promise.all(
        [...reads].map((read) => read.cleanupTask).filter(Boolean),
      );
    },
    gc() {
      if (closed) fail("CONTEXT_CHANGED");
      if (gcWork) {
        gcRequested = true;
        return gcWork;
      }
      const hold = catalog.holdCleanup();
      gcWork = (async () => {
        do {
          gcRequested = false;
          await collectGc();
        } while (gcRequested && !closed);
      })().finally(() => {
        catalog.releaseCleanup(hold);
        gcWork = null;
      });
      return gcWork;
    },
    async drainGc() {
      await gcWork;
    },
    async close() {
      closed = true;
      clock.clearTimeout(gcTimer);
      for (const read of reads) {
        if (read.running) continue;
        if (read.published || !read.fh) releaseRead(read);
        else if (!read.cleanupTask) {
          read.cleanupTask = closeReadFd(read)
            .then(() => releaseRead(read))
            .finally(() => {
              read.cleanupTask = null;
            });
          read.cleanupTask.catch(() => {});
        }
      }
      if (reads.size) fail("CLEANUP_UNCONFIRMED");
      if (gcWork) fail("CLEANUP_UNCONFIRMED");
      if (
        [...sessions.values()].some((s) =>
          [...s.files.values()].some((f) => f.fh),
        )
      )
        fail("CLEANUP_UNCONFIRMED");
    },
  };
  function catalogJobSafe(ref) {
    try {
      return catalog.cacheJob(ref);
    } catch {
      return undefined;
    }
  }
  await api.gc();
  const schedule = () => {
    if (closed) return;
    gcTimer = clock.setTimeout(() => {
      if (closed) return;
      let work;
      try {
        work = api.gc();
      } catch {
        return;
      }
      work.catch(() => {}).finally(schedule);
    }, limits.gcIntervalMs);
  };
  schedule();
  return Object.freeze(api);
}
