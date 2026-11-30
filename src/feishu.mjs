import { sdkHealth } from "./component-health.mjs";
import * as defaultSdk from "@larksuiteoapi/node-sdk";
import {
  parseFeishuInbound,
  parseFeishuInboundWithManifest,
  inboundFailureDiagnostic,
  sanitizeIngressDiagnostics,
  ingressChannels,
  ingressPhases,
} from "./feishu-inbound.mjs";
import { feishuVisionIngressFor } from "./feishu-codex-vision.mjs";
import { unverifiedCardClickResponse } from "./feishu-ws-control.mjs";

import {
  FeishuRestClient,
  quietFeishuLogger as quiet,
  feishuFailure as failure,
  requiredFeishuValue as required,
  boundedFeishuOperation as bounded,
} from "./feishu-rest.mjs";

// Raw canonical events only. Runtime owns authorization, deduplication and persistence.
// SDK logging is deliberately disabled: upstream HTTP errors may contain credentials.
const scopes = [
  "im:message:send_as_bot",
  "im:resource:upload",
  "im:message.p2p_msg:readonly",
  "im:message.group_at_msg:readonly",
  "docs:document.comment:read",
  "docs:document.comment:create",
  "docx:document:create",
  "docx:document:write_only",
  "docx:document.block:convert",
  "docs:permission.member:create",
  "drive:drive.metadata:readonly",
];
export class FeishuConnection extends FeishuRestClient {
  constructor({
    appId,
    appSecret,
    onMessage,
    onCard,
    onComment,
    onError,
    onHealth,
    sdk = defaultSdk,
    clock = Date.now,
    ownRequest,
    groupIdentity,
  }) {
    super({ appId, appSecret, sdk, ownRequest, observeTextEgress: true });
    this.clock = clock;
    this.groupIdentity = groupIdentity;
    this.generation = 0;
    this.lifecycleStatus = "unknown";
    this.healthClosed = false;
    this.handlers = { onMessage, onCard, onComment, onError, onHealth };
    this.lastEventAt = null;
    this.ingressDiagnostics = {
      counters: Object.fromEntries(
        ingressChannels.map((c) => [
          c,
          Object.fromEntries(ingressPhases.map((p) => [p, 0])),
        ]),
      ),
      last: null,
      runtime: {
        node: typeof process === "object" ? process.versions?.node : null,
        v8: typeof process === "object" ? process.versions?.v8 : null,
        isWellFormed: typeof String.prototype.isWellFormed === "function",
      },
    };
    this.ws = null;
  }
  getHealthSnapshot() {
    return {
      ...sdkHealth(this.ws, {
        generation: this.generation,
        lastCanonicalEventAt: this.lastEventAt,
        closed: this.healthClosed,
      }),
      ingressDiagnostics: sanitizeIngressDiagnostics(this.ingressDiagnostics),
    };
  }
  diagnose(channel, phase, detail = {}) {
    const counters = this.ingressDiagnostics.counters[channel];
    counters[phase] = Math.min(Number.MAX_SAFE_INTEGER, counters[phase] + 1);
    this.ingressDiagnostics.last = {
      channel,
      phase,
      path: detail.path ?? null,
      reason: detail.reason ?? null,
      ...(detail.detail ? { detail: detail.detail } : {}),
      at: this.clock(),
      generation: this.generation,
    };
    this.health(this.lifecycleStatus);
  }
  report(code = "EVENT_ERROR", stage = "ingress") {
    try {
      const error = failure("event", code);
      error.stage = stage;
      if (stage === "ingress")
        error.ingressDiagnostic = sanitizeIngressDiagnostics(
          this.ingressDiagnostics,
        ).last;
      Promise.resolve(this.handlers.onError?.(error)).catch(() => {});
    } catch {
      /* Error observers cannot break acknowledgment. */
    }
  }
  health(status, extra = {}) {
    this.lifecycleStatus = status;
    try {
      Promise.resolve(
        this.handlers.onHealth?.({
          status,
          generation: this.generation,
          lastEventAt: this.lastEventAt,
          ingressDiagnostics: sanitizeIngressDiagnostics(
            this.ingressDiagnostics,
          ),
          ...extra,
        }),
      ).catch(() => {});
    } catch {
      /* Health observers cannot disrupt SDK reconnect or acknowledgment. */
    }
  }
  dispatch(name, event, context) {
    const generation = this.generation;
    if (name === "onMessage") {
      this.lastEventAt = this.clock();
      this.health(this.lifecycleStatus);
    }
    Promise.resolve()
      .then(() => this.handlers[name]?.(event, context))
      .catch(() => {
        if (generation === this.generation && !this.healthClosed) {
          this.diagnose(
            { onMessage: "message", onCard: "card", onComment: "comment" }[
              name
            ],
            "handler_failed",
          );
          this.report();
        }
      });
  }
  async connect() {
    this.openTextEgress();
    if (this.ws) return;
    this.healthClosed = false;
    const generation = ++this.generation;
    this.lifecycleStatus = "connecting";
    const { botId } = await this.getBotIdentity();
    const identity = this.groupIdentity;
    if (
      identity &&
      (identity.appId !== this.options.appId || botId !== identity.botId)
    )
      throw failure("connect", "INVALID_RESPONSE");
    let connectionEpoch = 0;
    if (generation !== this.generation || this.healthClosed)
      throw failure("connect", "CANCELLED");
    let ws;
    const active = () =>
      Boolean(
        ws &&
          this.ws === ws &&
          generation === this.generation &&
          !this.healthClosed,
      );
    const eventSeen = () => {
      if (!active()) return false;
      return true;
    };
    // SDK decode/fragment errors only reach its logger, not onError. Retain
    // observability without recording arguments (which can contain credentials).
    const transportLogger = {
      ...quiet,
      error: () => {
        if (!active()) return;
        this.health(this.lifecycleStatus, {
          faultStage: "ingress",
          errorCode: "WS_TRANSPORT_ERROR",
        });
        this.report("WS_TRANSPORT_ERROR");
      },
    };
    const dispatcher = new this.sdk.EventDispatcher({
      logger: transportLogger,
    }).register({
      "im.message.receive_v1": (raw) => {
        if (!eventSeen()) return {};
        this.diagnose("message", "seen");
        try {
          const vision = identity ? undefined : feishuVisionIngressFor(this);
          const { canonical: event, privateManifest } = vision
            ? parseFeishuInboundWithManifest(raw, botId)
            : { canonical: parseFeishuInbound(raw, botId) };
          this.diagnose("message", event ? "parsed" : "ignored");
          if (event && vision?.accepts(event, privateManifest)) {
            this.lastEventAt = this.clock();
            this.health(this.lifecycleStatus);
            void Promise.resolve().then(() =>
              vision.receive(event, privateManifest, () => {
                if (!active()) throw failure("event", "CANCELLED");
              }),
            );
          } else if (event && !identity) {
            this.dispatch("onMessage", event);
          }
          if (
            event?.chatType === "group" &&
            identity &&
            raw.app_id === identity.appId &&
            raw.tenant_key === identity.tenantKey &&
            (raw.sender.tenant_key === undefined ||
              raw.sender.tenant_key === identity.tenantKey) &&
            this.lifecycleStatus === "connected"
          ) {
            const epoch = connectionEpoch;
            this.dispatch("onMessage", event, {
              check: () => {
                if (
                  !active() ||
                  this.lifecycleStatus !== "connected" ||
                  epoch !== connectionEpoch
                )
                  throw Object.assign(new Error("Group transport retired"), {
                    code: "authorization_revoked",
                  });
              },
              tenantKey: identity.tenantKey,
            });
          }
        } catch (error) {
          this.diagnose(
            "message",
            "parse_rejected",
            inboundFailureDiagnostic(error),
          );
          this.report();
        }
        return {};
      },
      "card.action.trigger": (raw) => {
        if (!eventSeen()) return {};
        this.diagnose("card", "seen");
        try {
          const event = {
            eventId: required(raw.event_id),
            actorId: required(raw.operator?.open_id),
            chatId: required(raw.context?.open_chat_id ?? raw.open_chat_id),
            messageId: required(
              raw.context?.open_message_id ?? raw.open_message_id,
            ),
            value: raw.action?.value,
            formValue: raw.action?.form_value ?? {},
          };
          this.diagnose("card", "parsed");
          this.dispatch("onCard", event);
        } catch {
          this.diagnose("card", "parse_rejected", {
            path: "raw",
            reason: "invalid_type",
          });
          this.report();
          return unverifiedCardClickResponse();
        }
        // Card acknowledgment must finish inside Feishu's three-second window.
        return {};
      },
      "drive.notice.comment_add_v1": (raw) => {
        if (!eventSeen()) return {};
        this.diagnose("comment", "seen");
        try {
          const meta = raw.notice_meta;
          const event = {
            eventId: required(raw.event_id),
            actorId: required((meta?.from_user_id ?? raw.user_id)?.open_id),
            fileToken: required(raw.file_token ?? meta?.file_token),
            fileType: required(raw.file_type ?? meta?.file_type),
            commentId: required(raw.comment_id),
            replyId: raw.reply_id,
            isMentioned: Boolean(
              raw.is_mentioned ?? meta?.is_mentioned ?? raw.is_mention,
            ),
          };
          this.diagnose("comment", "parsed");
          this.dispatch("onComment", event);
        } catch {
          this.diagnose("comment", "parse_rejected", {
            path: "raw",
            reason: "invalid_type",
          });
          this.report();
        }
        return {};
      },
    });
    let ready, failed;
    const readiness = new Promise((resolve, reject) => {
      ready = resolve;
      failed = reject;
    });
    ws = new this.sdk.WSClient({
      ...this.options,
      logger: transportLogger,
      // SDK watchdog is disabled by default. Missing pong after a ping must
      // terminate half-open sockets so its own reconnect flow can recover.
      wsConfig: { pingTimeout: 30 },
      onReady: () => {
        if (!active()) return;
        this.health("connected");
        ready();
      },
      onReconnecting: () => {
        if (active()) {
          connectionEpoch++;
          this.health("reconnecting");
        }
      },
      onReconnected: () => {
        if (active()) this.health("connected");
      },
      onError: () => {
        if (!active()) return;
        connectionEpoch++;
        failed(failure("connect"));
        this.health("error", { errorCode: "WS_CONNECTION_FAILED" });
        this.report("WS_CONNECTION_FAILED", "transport");
      },
    });
    this.ws = ws;
    try {
      await bounded("connect", () => {
        Promise.resolve(ws.start({ eventDispatcher: dispatcher })).catch(() =>
          failed(failure("connect")),
        );
        return readiness;
      });
    } catch (error) {
      this.ws = null;
      ws.close({ force: true });
      throw error;
    }
  }
  async close() {
    this.healthClosed = true;
    this.generation++;
    this.lifecycleStatus = "closed";
    const ws = this.ws;
    this.ws = null;
    this.closeTextEgress();
    if (ws) await bounded("close", () => ws.close({ force: true }));
  }
}
export async function registerProjectBot({
  name,
  onUrl,
  signal,
  sdk = defaultSdk,
}) {
  required(name);
  if (typeof sdk.registerApp !== "function")
    throw failure("registration", "CAPABILITY_UNAVAILABLE");
  try {
    const response = await sdk.registerApp({
      source: "cingcing",
      createOnly: true,
      appPreset: { name },
      signal,
      onQRCodeReady: ({ url, expireIn }) => onUrl?.(url, { expireIn }),
      addons: {
        scopes: { tenant: scopes },
        events: {
          items: {
            tenant: ["im.message.receive_v1", "drive.notice.comment_add_v1"],
          },
        },
        callbacks: { items: ["card.action.trigger"] },
      },
    });
    return {
      appId: required(response.client_id),
      appSecret: required(response.client_secret),
      ownerId: required(response.user_info?.open_id),
      brand: response.user_info?.tenant_brand ?? "feishu",
    };
  } catch (error) {
    const code =
      error?.code === "expired_token"
        ? "REGISTRATION_EXPIRED"
        : error?.code === "access_denied"
          ? "REGISTRATION_DENIED"
          : "TRANSPORT_ERROR";
    throw failure("registration", code);
  }
}
