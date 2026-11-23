import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import * as generated from "@larksuiteoapi/node-sdk";
import { createFeishuEgressDiagnostic } from "../src/feishu-egress-diagnostics.mjs";
import { fixture } from "./fixtures/isolated-feishu-adapter.mjs";

for (const mode of ["current", "revoked", "closed"]) {
  test(
    "owner release uses the original generated text HTTP guard: " + mode,
    async (t) => {
      const token = Promise.withResolvers(),
        entered = Promise.withResolvers();
      const posts = [];
      const http = {
        post() {
          entered.resolve();
          return token.promise;
        },
        async request(c) {
          posts.push(c.data.uuid);
          return { code: 0, data: { message_id: "fake-receipt" } };
        },
      };
      const sdk = {
        ...generated,
        defaultHttpInstance: http,
        Client: class extends generated.Client {
          constructor(options) {
            super({ ...options, httpInstance: options.httpInstance ?? http });
            const request = this.request.bind(this);
            this.request = (data, ...args) =>
              data.url === "/open-apis/bot/v3/info"
                ? Promise.resolve({ code: 0, bot: { open_id: "FAKE-BOT" } })
                : request(data, ...args);
          }
        },
      };
      const f = await fixture(t, {
        sdk,
        appId: "release-" + randomUUID(),
        adapterOptions: { observeTextEgress: true },
      });
      await f.connection.connect();
      const uuid = randomUUID();
      let current = true;
      const pending = createFeishuEgressDiagnostic(uuid, () => current).run(
        () =>
          f.connection.sendText({
            receiveId: "owner",
            text: "synthetic",
            uuid,
          }),
      );
      await entered.promise;
      if (mode === "revoked") current = false;
      if (mode === "closed") await f.connection.close();
      token.resolve({
        code: 0,
        tenant_access_token: "synthetic",
        expire: 7200,
      });
      if (mode === "current") {
        assert.equal((await pending).messageId, "fake-receipt");
        assert.deepEqual(posts, [uuid]);
      } else {
        await assert.rejects(pending);
        assert.deepEqual(posts, []);
      }
    },
  );
}
