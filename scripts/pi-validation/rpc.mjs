import { createInterface } from "node:readline";

// Dedicated child, exclusively owned until close. Events carry no delivery ID.
export class PiRpc {
  constructor(child, observe = () => {}) {
    this.observe = observe;
    this.child = child;
    this.used = new Set();
    this.lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[
      Symbol.asyncIterator
    ]();
    child.stdin.on("error", () => child.kill("SIGKILL"));
  }
  async run(command, until) {
    if (this.busy || this.dead || this.used.has(command.id))
      throw Error("RPC unavailable or duplicate");
    this.busy = true;
    this.used.add(command.id);
    const timer = setTimeout(() => this.child.kill("SIGKILL"), 15000);
    try {
      this.child.stdin.write(JSON.stringify(command) + "\n");
      const events = [];
      for (;;) {
        const line = await this.lines.next();
        if (line.done) throw Error("Pi disconnected");
        const e = JSON.parse(line.value);
        events.push(e);
        this.observe(command, e);
        if (
          e.type === "extension_error" ||
          (e.type === "response" && !e.success)
        )
          throw Error(e.error);
        if (until(events, e)) return events;
      }
    } catch (err) {
      this.dead = true;
      this.child.kill("SIGKILL");
      throw err;
    } finally {
      clearTimeout(timer);
      this.busy = false;
    }
  }
  async prompt(id, message) {
    const events = await this.run(
      { type: "prompt", id, message },
      (events, e) =>
        (e.type === "response" || e.type === "agent_settled") &&
        events.some(
          (x) =>
            x.type === "response" &&
            x.id === id &&
            x.command === "prompt" &&
            x.success,
        ) &&
        events.some((x) => x.type === "agent_settled"),
    );
    const final = events.findLast(
      (x) => x.type === "message_end" && x.message.role === "assistant",
    )?.message;
    if (final?.stopReason !== "stop")
      throw Error("Pi settled without a successful final");
    const text = final.content
      .filter((x) => x.type === "text")
      .map((x) => x.text)
      .join("");
    if (!text.trim()) throw Error("Empty Pi final");
    return { events, text };
  }
}

// Claim before crossing the outbound boundary. A crash after the claim requires
// reconciliation; replaying the ordinary text send could post twice.
export async function deliverFinal(runtime, project, id, text) {
  const claimed = await runtime.store.transact((state) => {
    const row = state.deliveries.find(
      (d) => d.projectId === project && d.id === id,
    );
    if (row?.status !== "input_accepted" || row.piFinalClaimed) return false;
    row.piFinalClaimed = true;
    return true;
  });
  if (claimed)
    return runtime.agentAction(project, { action: "send", replyTo: id, text });
}
