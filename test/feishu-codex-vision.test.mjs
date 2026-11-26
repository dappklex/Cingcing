import test from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Runtime } from "../src/runtime.mjs";
import { FeishuConnection } from "../src/feishu.mjs";
import {
  attachFeishuVisionIngress,
  createFeishuCodexVisionIngress,
} from "../src/feishu-codex-vision.mjs";
import {
  canonicalImage,
  deferred,
  imageFixture,
  PNG_BYTES,
  privateManifest,
} from "./helpers/inbound-image-fixtures.mjs";

import {
  NATIVE_PNG_BYTES,
  nativeVisionProvider,
} from "./fixtures/native-codex-vision.mjs";

const rawImage = (overrides = {}) => ({
  event_id: "ev-1",
  sender: { sender_type: "user", sender_id: { open_id: "owner" } },
  message: {
    message_id: "om-1",
    chat_id: "chat-private",
    chat_type: "p2p",
    message_type: "image",
    content: '{"image_key":"secret-resource-key"}',
    ...overrides,
  },
});

async function fixture(
  t,
  { mode = "", timeout = 5000, nativePath, nativeBehavior, routeThread } = {},
) {
  const f = await imageFixture(t, { pipeline: true });
  const runtime = new Runtime({ store: f.store });
  runtime.connections.set("p", f.connection);
  f.transport.setRemote(canonicalImage(), privateManifest());

  // Substitute the exact native executable check in a private test copy.
  const src = new URL("../src/codex-managed.mjs", import.meta.url);
  const adapter = join(f.directory, "codex-managed.mjs");
  await writeFile(
    adapter,
    (await readFile(src, "utf8")).replaceAll(
      /from "(\.\/[^"]+)"/g,
      (_, path) => `from "${new URL(path, src).href}"`,
    ) + "\nexport { openCodexWireSession };\n",
  );
  await writeFile(
    join(f.directory, ".fake-mode.json"),
    JSON.stringify({ mode: "vision-codex172" + mode }),
  );
  const { openCodexWireSession, bindCodexVisionSession } = await import(
    pathToFileURL(adapter).href
  );
  const native =
    nativePath &&
    (await nativeVisionProvider(t, f.directory, nativePath, nativeBehavior));
  if (native) {
    f.transport.options.bytes = NATIVE_PNG_BYTES;
    f.decoder.options.bytes = NATIVE_PNG_BYTES;
    f.decoder.options.patch = { width: 64, height: 64 };
  }
  const fake = fileURLToPath(
    new URL("./fixtures/fake-codex-app-server.mjs", import.meta.url),
  );
  const executable = join(f.directory, "provider-fixture");
  await writeFile(
    executable,
    `#!/bin/sh\nexec "${process.execPath}" "${fake}" "--vision-fixture=${f.directory}" "$@"\n`,
    { mode: 0o700 },
  );
  const session = await openCodexWireSession(
    {
      executable: native?.executable ?? executable,
      model: "gpt-6.1-sol",
      contract: "Synthetic image fixture.",
      requestTimeoutMs: timeout,
    },
    undefined,
    { apiKey: "synthetic-loopback-only" },
  );
  t.after(() => session.close());
  f.reRoute({ sessionId: routeThread ?? session.readTurn().threadId });
  const callerProof = f.caller;
  const ingressOptions = {
    runtime,
    projectId: "p",
    botId: "bot",
    chatId: "chat-private",
    routingProof: f.route,
    callerProof,
    provider: bindCodexVisionSession(session, {
      routingProof: f.route,
      callerProof,
    }),
  };
  return {
    ...f,
    session,
    native,
    runtime,
    ingress: createFeishuCodexVisionIngress({
      ...ingressOptions,
      service: f.service,
    }),
    reopenIngress: () =>
      createFeishuCodexVisionIngress({ ...ingressOptions, service: f.service }),
    async turns() {
      return (await readFile(join(f.directory, ".fake-trace.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .map(JSON.parse)
        .filter(({ method }) => method === "turn/start");
    },
  };
}

test("one Feishu image flows through the original receipt, controlled download and private material read into one Codex turn", async (t) => {
  const f = await fixture(t);
  await assert.rejects(f.session.submit([{ type: "text", text: "unbound" }]), {
    code: "capability_unavailable",
    outcome: "not_submitted",
  });
  const outcomes = await Promise.all([
    f.ingress(rawImage()),
    f.ingress(rawImage()),
  ]);
  const completed = outcomes.find((r) => r.status === "completed");
  assert.equal(completed?.turnId, "turn-1");
  assert.equal(completed?.imageEvidence, "serialized_unconfirmed");
  assert.ok(outcomes.some((r) => r.status === "duplicate"));
  assert.equal(
    (await f.ingress({ ...rawImage(), event_id: "redelivery" })).status,
    "duplicate",
  );
  assert.equal((await f.turns()).length, 1);
  assert.deepEqual((await f.turns())[0].params, {
    threadId: "owned-thread",
    input: [
      {
        type: "image",
        url: `data:image/png;base64,${PNG_BYTES.toString("base64")}`,
      },
    ],
  });
  assert.deepEqual(
    f.transport.requests.map(({ kind }) => kind),
    ["get", "resource"],
  );
  const snapshot = f.store.snapshot();
  assert.equal(snapshot.messages.length, 1);
  assert.equal(snapshot.messages[0].source.messageId, "om-1");
  assert.doesNotMatch(JSON.stringify(snapshot), /secret-resource-key|base64/);
  assert.equal(
    (await f.ingress(rawImage({ message_id: "om-next" }))).status,
    "blocked",
  );
  assert.equal(f.transport.requests.length, 2);
  await f.restart();
  assert.equal((await f.reopenIngress()(rawImage())).status, "duplicate");
  assert.equal((await f.turns()).length, 1);
});

test("the SDK callback claims only the expressly attached private vision audience", async (t) => {
  const f = await fixture(t);
  let handlers;
  const ordinary = [];
  const connection = new FeishuConnection({
    appId: "app",
    appSecret: "synthetic",
    onMessage: (event) => ordinary.push(event),
    sdk: {
      AppType: { SelfBuild: 0 },
      Client: class {
        async request() {
          return { code: 0, bot: { open_id: "bot" } };
        }
      },
      WSClient: class {
        constructor(options) {
          this.options = options;
        }
        async start() {
          this.options.onReady();
        }
        close() {}
      },
      EventDispatcher: class {
        register(value) {
          handlers = value;
          return this;
        }
      },
    },
  });
  f.setConnection(connection);
  f.runtime.connections.set("p", connection);
  const detach = attachFeishuVisionIngress(connection, f.ingress);
  t.after(() => connection.close());
  await connection.connect();
  const receive = handlers["im.message.receive_v1"];
  await receive(rawImage({ chat_id: "another-chat" }));
  assert.equal(ordinary.length, 1);
  assert.doesNotMatch(JSON.stringify(ordinary), /secret-resource-key/);
  const done = deferred();
  f.session.subscribe((state) => {
    if (state.status === "completed" || state.status === "outcome_unknown")
      done.resolve(state);
  });
  assert.deepEqual(receive(rawImage()), {});
  assert.equal((await done.promise).status, "completed");
  assert.equal(ordinary.length, 1);
  assert.equal((await f.turns()).length, 1);
  detach();
  await receive(rawImage({ message_id: "om-after-detach" }));
  assert.equal(ordinary.length, 2);
  assert.equal((await f.turns()).length, 1);
});

test("unsupported parts, foreign audiences, and unverified material never produce a turn", async (t) => {
  const f = await fixture(t);
  assert.equal(
    (await f.ingress(rawImage({ chat_id: "another-chat" }))).status,
    "blocked",
  );
  assert.equal(
    (
      await f.ingress(
        rawImage({
          message_type: "post",
          content:
            '{"content":[[{"tag":"a","text":"untrusted","href":"https://example.invalid"},{"tag":"img","image_key":"secret-resource-key"}]]}',
        }),
      )
    ).status,
    "blocked",
  );
  assert.equal(f.transport.requests.length, 0);
  f.transport.options.itemPatch = { deleted: true };
  assert.equal((await f.ingress(rawImage())).status, "blocked");
  assert.equal((await f.ingress(rawImage())).status, "duplicate");
  assert.deepEqual(
    f.transport.requests.map(({ kind }) => kind),
    ["get"],
  );
  assert.deepEqual(await f.turns(), []);
});

test("an audience proof for a different provider thread is stopped before download", async (t) => {
  const f = await fixture(t, { routeThread: "different-thread" });
  assert.equal((await f.ingress(rawImage())).status, "blocked");
  assert.equal(f.store.snapshot().messages.length, 0);
  assert.deepEqual(f.transport.requests, []);
  assert.deepEqual(await f.turns(), []);
});

test("route revocation from inside the submitting callback prevents the actual write", async (t) => {
  const f = await fixture(t);
  f.session.subscribe((state) => {
    if (state.status === "submitting") f.reRoute({ sessionGeneration: 2 });
  });
  const result = await f.ingress(rawImage());
  assert.equal(result.status, "blocked");
  assert.deepEqual(await f.turns(), []);
});

test("retracting a source during download prevents the resource request and provider turn", async (t) => {
  const f = await fixture(t);
  f.transport.pause("auth");
  const result = f.ingress(rawImage());
  await f.transport.waitUntil("auth");
  const entry = f.store.snapshot().messages[0];
  f.service.retract({
    projectId: "p",
    localInboundId: entry.id,
    sourceGeneration: 1,
  });
  f.transport.resume("auth");
  assert.equal((await result).status, "blocked");
  assert.deepEqual(f.transport.requests, []);
  assert.deepEqual(await f.turns(), []);
});

test("authority change after the provider ACK fences the result and never replays the dispatched bytes", async (t) => {
  const f = await fixture(t, { mode: "-hold" });
  const accepted = deferred();
  f.session.subscribe((state) => {
    if (state.status === "accepted") accepted.resolve(state);
  });
  const result = f.ingress(rawImage());
  await accepted.promise;
  await f.mutate((s) => {
    s.projects[0].ownerId = "replacement-owner";
  });
  const receipt = await result;
  assert.equal(receipt.status, "outcome_unknown");
  assert.equal(receipt.imageEvidence, "serialized_unconfirmed");
  assert.equal(receipt.text, undefined);
  await f.mutate((s) => {
    s.projects[0].ownerId = "owner";
  });
  assert.equal((await f.ingress(rawImage())).status, "duplicate");
  assert.equal((await f.turns()).length, 1);
});

test("supported captions and multiple images keep their original input order", async (t) => {
  const f = await fixture(t);
  f.transport.setRemote(
    canonicalImage({
      messageType: "post",
      parts: [
        { type: "text", text: "Before" },
        { type: "image", index: 0 },
        { type: "text", text: "Between" },
        { type: "image", index: 1 },
      ],
    }),
    privateManifest(["first-resource", "second-resource"]),
  );
  const result = await f.ingress(
    rawImage({
      message_type: "post",
      content: JSON.stringify({
        content: [
          [
            { tag: "text", text: "Before" },
            { tag: "img", image_key: "first-resource" },
            { tag: "text", text: "Between" },
            { tag: "img", image_key: "second-resource" },
          ],
        ],
      }),
    }),
  );
  assert.equal(result.status, "completed");
  assert.deepEqual(
    (await f.turns())[0].params.input.map((p) => p.text ?? p.type),
    ["Before", "image", "Between", "image"],
  );
  assert.deepEqual(
    f.transport.requests
      .filter(({ kind }) => kind === "resource")
      .map(({ payload }) => payload.path.file_key),
    ["first-resource", "second-resource"],
  );
});

test("lost turn response preserves a single dispatch without exposing image bytes or retrying", async (t) => {
  const f = await fixture(t, { mode: "-lose", timeout: 1200 });
  const result = await f.ingress(rawImage());
  assert.equal(result.status, "outcome_unknown");
  assert.equal(result.imageEvidence, "serialized_unconfirmed");
  assert.equal((await f.ingress(rawImage())).status, "duplicate");
  assert.equal((await f.turns()).length, 1);
  assert.doesNotMatch(JSON.stringify(result), /secret-resource-key|base64/);
});

const nativePath = process.env.CINGCING_VISION_NATIVE;
test(
  "the pinned native Codex turns the exact received image into Responses input_image",
  {
    skip: !nativePath,
  },
  async (t) => {
    const f = await fixture(t, { nativePath, timeout: 15000 });
    const result = await f.ingress(rawImage());
    assert.equal(
      result.status,
      "completed",
      JSON.stringify({
        result,
        requests: f.native.requests.length,
        unexpected: f.native.unexpected,
      }),
    );
    assert.equal(result.text, "synthetic native reply");
    assert.equal((await f.ingress(rawImage())).status, "duplicate");
    assert.equal(f.native.requests.length, 1);
    assert.deepEqual(f.native.unexpected, []);
    const request = f.native.requests[0];
    assert.equal(request.model, "gpt-6.1-sol");
    const images = request.input
      .flatMap(({ content }) => (Array.isArray(content) ? content : []))
      .filter(({ type }) => type === "input_image");
    assert.equal(images.length, 1);
    assert.equal(
      images[0].image_url,
      `data:image/png;base64,${NATIVE_PNG_BYTES.toString("base64")}`,
    );
  },
);

test(
  "the pinned native Codex makes one Responses request when the endpoint loses its reply",
  {
    skip: !nativePath,
  },
  async (t) => {
    const f = await fixture(t, {
      nativePath,
      nativeBehavior: "drop",
      timeout: 15000,
    });
    const result = await f.ingress(rawImage());
    assert.ok(
      ["failed", "outcome_unknown"].includes(result.status),
      JSON.stringify(result),
    );
    assert.equal(result.imageEvidence, "serialized_unconfirmed");
    assert.equal((await f.ingress(rawImage())).status, "duplicate");
    assert.equal(f.native.requests.length, 1);
    assert.deepEqual(f.native.unexpected, []);
  },
);

test(
  "the pinned native Codex closes the owned turn on revocation after Responses has the image",
  {
    skip: !nativePath,
  },
  async (t) => {
    const f = await fixture(t, {
      nativePath,
      nativeBehavior: "hold",
      timeout: 15000,
    });
    const pending = f.ingress(rawImage());
    await f.native.firstRequest;
    f.reRoute({ sessionGeneration: 2 });
    const result = await pending;
    assert.equal(result.status, "outcome_unknown");
    assert.equal(result.text, undefined);
    assert.equal(result.imageEvidence, "serialized_unconfirmed");
    assert.equal((await f.ingress(rawImage())).status, "blocked");
    assert.equal(f.native.requests.length, 1);
    assert.deepEqual(f.native.unexpected, []);
  },
);
