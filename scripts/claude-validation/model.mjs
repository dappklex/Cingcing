// An Anthropic Messages SSE peer. Its only memory is the received HTTP request.
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
export async function localModel(reply) {
  const requests = [];
  const server = createServer(async (req, res) => {
    try {
      if (!req.url.startsWith("/v1/messages?") && req.url !== "/v1/messages") {
        res.writeHead(404).end();
        return;
      }
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      requests.push(body);
      // A reply may be gated by the caller: the HTTP call stays pending until
      // the returned promise settles (or never settles: deliberate disconnect).
      const block = await reply(body);
      if (!block) {
        return;
      } // deliberate disconnect test: leave the HTTP call pending
      res.writeHead(200, { "content-type": "text/event-stream" });
      const send = (type, fields) =>
        res.write(
          "event: " +
            type +
            "\ndata: " +
            JSON.stringify({ type, ...fields }) +
            "\n\n",
        );
      const tool = block.type === "tool_use";
      send("message_start", {
        message: {
          id: "msg_" + randomUUID(),
          type: "message",
          role: "assistant",
          model: body.model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 20, output_tokens: 0 },
        },
      });
      send("content_block_start", {
        index: 0,
        content_block: tool
          ? { ...block, input: {} }
          : { type: "text", text: "" },
      });
      send("content_block_delta", {
        index: 0,
        delta: tool
          ? {
              type: "input_json_delta",
              partial_json: JSON.stringify(block.input),
            }
          : { type: "text_delta", text: block.text },
      });
      send("content_block_stop", { index: 0 });
      send("message_delta", {
        delta: {
          stop_reason: tool ? "tool_use" : "end_turn",
          stop_sequence: null,
        },
        usage: { output_tokens: 4 },
      });
      send("message_stop", {});
      res.end();
    } catch (error) {
      res.destroy(error);
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    requests,
    endpoint: "http://127.0.0.1:" + server.address().port,
    async close() {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}
