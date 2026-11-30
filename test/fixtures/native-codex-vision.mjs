// Opt-in macOS acceptance. The exact installed binary may reach only a fixture
// HTTP listener. It never reads the operator's Codex home or uses a real key.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { writeFile, realpath } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";

export const NATIVE_PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAVUlEQVR4nO3NsQ0AIAAEod9/ad3AzlxDQs92xkv9U//UP/VP/VP/1D/1T/1T/9Q/9U/9U//UP/VP/VP/1D/1T/1T/9Q/9U/9U//UP/VP/VP/1D+/hwu47PDihpvsrwAAAABJRU5ErkJggg==",
  "base64",
);

export async function nativeVisionProvider(t, directory, path, behavior) {
  const binary = await realpath(path);
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(binary)) hash.update(chunk);
  assert.equal(
    hash.digest("hex"),
    "f30a99714dc984876864239ef60563949b1e21421a7c9180422f51fd39186bc6",
  );

  const requests = [];
  const unexpected = [];
  let received;
  const firstRequest = new Promise((resolve) => {
    received = resolve;
  });
  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/v1/responses") {
      unexpected.push(req.url);
      res.writeHead(404).end();
      return;
    }
    try {
      assert.equal(req.headers.authorization, "Bearer synthetic-loopback-only");
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      requests.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      received();
      if (behavior === "drop") {
        res.destroy();
        return;
      }
      if (behavior === "hold") return;
      const response = { id: "synthetic-native-response" };
      const item = {
        type: "message",
        id: "synthetic-native-item",
        role: "assistant",
        phase: "final_answer",
        content: [{ type: "output_text", text: "synthetic native reply" }],
      };
      const events = [
        { type: "response.created", response },
        { type: "response.output_item.done", item },
        {
          type: "response.completed",
          response: {
            ...response,
            usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 },
          },
        },
      ];
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        events
          .map((v) => `event: ${v.type}\ndata: ${JSON.stringify(v)}\n\n`)
          .join(""),
      );
    } catch (e) {
      unexpected.push(e.name);
      res.writeHead(400).end();
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(
    () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  );
  const port = server.address().port;
  const policy = join(directory, "native-vision.sb");
  const executable = join(directory, "native-vision-provider");
  await writeFile(
    policy,
    [
      "(version 1)",
      "(allow default)",
      "(deny network*)",
      `(allow network-outbound (remote ip "localhost:${port}"))`,
      `(deny file-read* (subpath ${JSON.stringify(process.env.HOME)}))`,
      `(allow file-read* (literal ${JSON.stringify(binary)}))`,
    ].join("\n"),
    { mode: 0o600 },
  );
  const shell = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
  await writeFile(
    executable,
    [
      "#!/bin/sh",
      "set -eu",
      'if [ "$1" = app-server ]; then',
      `  sed 's#https://api.openai.com/v1#http://127.0.0.1:${port}/v1#' "$CODEX_HOME/config.toml" > "$CODEX_HOME/config.tmp"`,
      '  printf "%s\\n" "enable_request_compression = false" >> "$CODEX_HOME/config.tmp"',
      '  mv "$CODEX_HOME/config.tmp" "$CODEX_HOME/config.toml"',
      "fi",
      `exec /usr/bin/sandbox-exec -f ${shell(policy)} ${shell(binary)} "$@"`,
      "",
    ].join("\n"),
    { mode: 0o700 },
  );
  return { executable, requests, unexpected, firstRequest };
}
