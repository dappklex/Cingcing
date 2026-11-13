// Private transport for one owned app-server process. No reconnect or replay.
import { spawn } from "node:child_process";
export const protocolError = (code, outcome = "outcome_unknown") =>
  Object.assign(new Error(`Managed Codex: ${code}`), { code, outcome });
export class CodexStdio {
  #child;
  #pending = new Map();
  #buffer = Buffer.alloc(0);
  #bytes = 0;
  #stderrBytes = 0;
  #id = 0;
  #failure;
  #closing;
  #exited;
  constructor({ executable, cwd, env, timeoutMs, onNotification, onFailure }) {
    this.timeoutMs = timeoutMs;
    this.onNotification = onNotification;
    this.onFailure = onFailure;
    this.#child = spawn(executable, ["app-server", "--listen", "stdio://"], {
      cwd,
      env,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.#exited = new Promise((resolve) => this.#child.once("close", resolve));
    this.#child.on("error", () => this.fail("process_error"));
    this.#child.on("exit", () => this.fail("process_exit"));
    this.#child.stdin.on("error", () => this.fail("write_failed"));
    this.#child.stdout.on("data", (chunk) => this.#read(chunk));
    this.#child.stdout.on("end", () =>
      this.fail(this.#buffer.length ? "partial_frame" : "stream_ended"),
    );
    // Drain, discard, never print or retain upstream stderr (which may be secret).
    this.#child.stderr.on("data", (chunk) => {
      this.#stderrBytes += chunk.length;
      if (this.#stderrBytes > 16 * 1024 * 1024) this.fail("stderr_budget");
    });
  }
  #read(chunk) {
    if (this.#failure) return;
    this.#bytes += chunk.length;
    if (this.#bytes > 16 * 1024 * 1024) return this.fail("stream_budget");
    this.#buffer = Buffer.concat([this.#buffer, chunk]);
    while (!this.#failure) {
      const end = this.#buffer.indexOf(10);
      if ((end < 0 && this.#buffer.length > 1024 * 1024) || end > 1024 * 1024)
        return this.fail("frame_budget");
      if (end < 0) return;
      const line = this.#buffer.subarray(0, end);
      this.#buffer = this.#buffer.subarray(end + 1);
      try {
        const value = JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(line),
        );
        if (!value || typeof value !== "object" || Array.isArray(value))
          throw Error();
        if (value.jsonrpc !== undefined && value.jsonrpc !== "2.0")
          throw Error();
        if (Object.hasOwn(value, "method")) {
          if (
            typeof value.method !== "string" ||
            Object.hasOwn(value, "result") ||
            Object.hasOwn(value, "error")
          )
            throw Error();
          if (Object.hasOwn(value, "id")) {
            if (
              !(typeof value.id === "string" || Number.isSafeInteger(value.id))
            )
              throw Error();
            this.#write({
              id: value.id,
              error: { code: -32601, message: "Capability unavailable" },
            });
            return this.fail("capability_unavailable");
          }
          this.onNotification(value);
        } else {
          const entry = this.#pending.get(value.id);
          if (
            !entry ||
            Object.hasOwn(value, "result") === Object.hasOwn(value, "error")
          )
            throw Error();
          this.#pending.delete(value.id);
          clearTimeout(entry.timer);
          if (Object.hasOwn(value, "error"))
            entry.reject(protocolError("request_rejected"));
          else entry.resolve(value.result);
        }
      } catch {
        this.fail("invalid_protocol");
      }
    }
  }
  #write(value) {
    if (this.#failure) throw this.#failure;
    const data = JSON.stringify(value) + "\n";
    if (Buffer.byteLength(data) > 256 * 1024)
      throw protocolError("input_budget", "not_submitted");
    this.#child.stdin.write(data, (error) => {
      if (error) this.fail("write_failed");
    });
  }
  request(method, params) {
    if (this.#failure) return Promise.reject(this.#failure);
    if (this.#pending.size >= 16)
      return Promise.reject(protocolError("request_capacity", "not_submitted"));
    return new Promise((resolve, reject) => {
      const id = `cingcing-${++this.#id}`;
      const timer = setTimeout(
        () => this.fail("request_timeout"),
        this.timeoutMs,
      );
      this.#pending.set(id, { resolve, reject, timer });
      try {
        this.#write({ id, method, params });
      } catch (error) {
        this.#pending.delete(id);
        clearTimeout(timer);
        reject(error);
        this.fail("write_failed");
      }
    });
  }
  notify(method) {
    this.#write({ method });
  }
  fail(code) {
    if (this.#failure) return;
    this.#failure = protocolError(code);
    for (const p of this.#pending.values()) {
      clearTimeout(p.timer);
      p.reject(this.#failure);
    }
    this.#pending.clear();
    this.#buffer = Buffer.alloc(0);
    this.onFailure(this.#failure);
    this.#child.kill("SIGTERM");
  }
  close() {
    return (this.#closing ??= (async () => {
      this.fail("closed");
      let timer;
      const done = await Promise.race([
        this.#exited.then(() => true),
        new Promise((resolve) => {
          timer = setTimeout(() => {
            this.#child.kill("SIGKILL");
            resolve(false);
          }, 500);
        }),
      ]);
      clearTimeout(timer);
      if (done) return;
      let finalTimer;
      const exited = await Promise.race([
        this.#exited.then(() => true),
        new Promise((resolve) => {
          finalTimer = setTimeout(() => resolve(false), 1500);
        }),
      ]);
      clearTimeout(finalTimer);
      if (!exited) throw protocolError("close_unconfirmed");
    })());
  }
}
