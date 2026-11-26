import { createServer } from "node:net";
import { once } from "node:events";
import test from "node:test";

// Reproduce the old diagnostic shape: a failed 25 ms assertion leaves an
// unrelated loopback listener alive. The parent owns this fixture only.
const server = createServer((socket) => socket.end());
server.listen(0, "127.0.0.1");
await once(server, "listening");
process.once("disconnect", () => {
  if (server.listening) server.close();
});
process.once("message", () => {
  server.close(() => process.disconnect());
});
await test("legacy diagnostic", { timeout: 25 }, () => new Promise(() => {}));
process.send({ port: server.address().port });
