import { parseFeishuInboundWithManifest } from "./feishu-inbound.mjs";

const ingresses = new WeakMap();
const connections = new WeakMap();

export function attachFeishuVisionIngress(connection, ingress) {
  const driver = ingresses.get(ingress);
  if (
    !driver ||
    driver.runtime.connections.get(driver.projectId) !== connection ||
    connections.has(connection)
  )
    throw Error("Image ingress unavailable");
  const binding = Object.freeze({
    accepts: driver.accepts,
    receive: (event, manifest, check) =>
      driver.receive(event, manifest, () => {
        check();
        if (connections.get(connection) !== binding)
          throw Error("Image ingress unavailable");
      }),
  });
  connections.set(connection, binding);
  return () => {
    if (connections.get(connection) === binding) connections.delete(connection);
  };
}

export function feishuVisionIngressFor(connection) {
  return connections.get(connection);
}

// Host composition for one private Feishu audience and one owned Codex
// session. The normal WebSocket callback continues to carry canonical DTOs.
export function createFeishuCodexVisionIngress({
  runtime,
  service,
  projectId,
  botId,
  chatId,
  routingProof,
  callerProof,
  provider,
}) {
  let pendingMessageId;
  const accepts = (event, manifest) =>
    event?.chatType === "p2p" && event.chatId === chatId && manifest.length > 0;
  async function receive(canonical, privateManifest, checkIngress) {
    try {
      if (
        !accepts(canonical, privateManifest) ||
        canonical.parts.some((part) => part.type === "unsupported")
      )
        return { status: "blocked" };
      checkIngress();
      const source = { projectId, canonical, routingProof, callerProof };
      provider.assertBinding(service.assertVisionRoute(source), source);
      return await runtime.runInboundImageSource(
        projectId,
        canonical,
        async ({ check, duplicate, record }) => {
          if (duplicate() || pendingMessageId === canonical.messageId)
            return { status: "duplicate" };
          if (pendingMessageId) return { status: "blocked" };
          provider.assertCanPrepare();
          pendingMessageId = canonical.messageId;
          try {
            const checkCurrent = () => {
              checkIngress();
              check();
            };
            checkCurrent();
            const witness = service.captureReceive({
              projectId,
              canonical,
              privateManifest,
              routingProof,
              vision: true,
              check: checkCurrent,
            });
            const receipt = await record(checkIngress);
            if (receipt.status === "duplicate") return receipt;
            if (receipt.status !== "captured") return { status: "blocked" };
            await service.observe({
              projectId,
              localInboundId: receipt.messageId,
              witness,
            });
            const result = await service.submitVision({
              witness,
              callerProof,
              submit: provider.submit,
            });
            return result.status === "not_submitted"
              ? { status: "blocked" }
              : result;
          } finally {
            pendingMessageId = undefined;
          }
        },
      );
    } catch {
      return { status: "blocked" };
    }
  }
  const ingress = async (raw) => {
    try {
      const { canonical, privateManifest } = parseFeishuInboundWithManifest(
        raw,
        botId,
      );
      return await receive(canonical, privateManifest, () => {});
    } catch {
      return { status: "blocked" };
    }
  };
  ingresses.set(ingress, { runtime, projectId, accepts, receive });
  return ingress;
}
