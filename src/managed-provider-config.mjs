// Trusted service construction only. Never expose this factory through model
// tools or IPC options. This module opens no provider and reads no credentials;
// a live Claude profile is qualified here by shape alone (the reviewed gateway
// and model), and the CLI adapter reads its credential at open time.
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";
import { assertCodexWireContract } from "./codex-wire-contract.mjs";
import {
  assertClaudeStreamCapabilities,
  claudeLiveGateway,
  claudeQualifiedEndpoint,
  claudeStreamContract,
} from "./claude-managed.mjs";

const fail = (code) => {
  throw Object.assign(new Error(`Managed provider: ${code}`), {
    code,
    outcome: "not_submitted",
  });
};
const text = (value, bytes) =>
  typeof value === "string" &&
  !!value.trim() &&
  !value.includes("\0") &&
  value.isWellFormed() &&
  Buffer.byteLength(value) <= bytes;
const shape = (value, keys) => {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype) return false;
  return Reflect.ownKeys(value).every(
    (key) =>
      keys.includes(key) &&
      Object.hasOwn(Object.getOwnPropertyDescriptor(value, key), "value"),
  );
};
const identifier = (value) => text(value, 512);
// A Claude profile is qualified only against the isolated loopback model.
const claudeFixtureEndpoint = /^http:\/\/127\.0\.0\.1:\d+$/;
function directory(path) {
  if (!text(path, 4096) || !isAbsolute(path)) fail("workspace_denied");
  try {
    const actual = realpathSync(path);
    if (!statSync(actual).isDirectory()) fail("workspace_denied");
    return actual;
  } catch {
    fail("workspace_denied");
  }
}

/**
 * Service-only configuration snapshot. `mode` defaults to live; fixture must be
 * explicitly selected by the trusted test host, never by resolve() parameters.
 *
 * buildCodexInput is the existing adapter export, supplied by the service at
 * construction. Using its actual serializer avoids a second wire-budget policy.
 * Live Codex auth is deliberately unavailable until a credential-proxy
 * integration is implemented; even a trusted profile cannot assert auth:"ready".
 * The one exception is a live Claude profile: it must name the reviewed gateway
 * exactly (no variant, userinfo, query or fragment) and one of its reviewed
 * models, and resolves with auth:"credential" so the executor can require the
 * project-bound credential at the CLI adapter's open.
 */
export function createManagedProviderConfig(options) {
  if (
    !shape(options, [
      "profiles",
      "authorizedWorkspaces",
      "mode",
      "buildCodexInput",
    ])
  )
    fail("invalid_options");
  const {
    profiles,
    authorizedWorkspaces,
    mode = "live",
    buildCodexInput,
  } = options;
  if (
    !["live", "fixture"].includes(mode) ||
    !Array.isArray(profiles) ||
    typeof buildCodexInput !== "function"
  )
    fail("invalid_options");
  if (!Array.isArray(authorizedWorkspaces) || !authorizedWorkspaces.length)
    fail("workspace_denied");
  const roots = authorizedWorkspaces.map(directory);
  const registered = new Map();
  for (const profile of profiles) {
    if (
      !shape(profile, [
        "id",
        "provider",
        "mode",
        "executable",
        "model",
        "contractVersion",
        "contract",
        "endpoint",
      ]) ||
      !identifier(profile.id) ||
      registered.has(profile.id) ||
      !["live", "fixture"].includes(profile.mode) ||
      !text(profile.executable, 4096) ||
      !isAbsolute(profile.executable) ||
      !identifier(profile.contractVersion) ||
      !text(profile.contract, 8192)
    )
      fail("invalid_options");
    const provider = profile.provider ?? "codex";
    if (
      !["codex", "claude"].includes(provider) ||
      (profile.endpoint !== undefined && !text(profile.endpoint, 4096)) ||
      // A Claude profile is qualified against one boundary by its mode: the
      // isolated loopback model fixture, or the reviewed live gateway matched as
      // the exact URL together with one of its reviewed models.
      (provider === "claude" &&
        profile.mode === "fixture" &&
        !claudeFixtureEndpoint.test(profile.endpoint ?? "")) ||
      (provider === "claude" &&
        profile.mode === "live" &&
        (profile.endpoint !== claudeLiveGateway.endpoint ||
          !claudeLiveGateway.models.includes(profile.model)))
    )
      fail("invalid_options");
    // Codex keeps its exact resolved shape; a Claude profile names its provider
    // and isolated endpoint explicitly.
    registered.set(
      profile.id,
      Object.freeze({
        mode: profile.mode,
        executable: profile.executable,
        model: typeof profile.model === "string" ? profile.model : null,
        contractVersion: profile.contractVersion,
        contract: profile.contract,
        ...(provider === "claude"
          ? { provider, endpoint: profile.endpoint ?? null }
          : {}),
      }),
    );
  }

  return Object.freeze({
    resolve(request) {
      if (
        !shape(request, ["providerProfileId", "workspacePath"]) ||
        !identifier(request.providerProfileId)
      )
        fail("invalid_options");
      const profile = registered.get(request.providerProfileId);
      if (!profile) fail("profile_unknown");
      const cwd = directory(request.workspacePath);
      if (
        !roots.some((root) => {
          const tail = relative(root, cwd);
          return (
            tail === "" ||
            (!isAbsolute(tail) && tail !== ".." && !tail.startsWith(`..${sep}`))
          );
        })
      )
        fail("workspace_denied");
      if (!text(profile.model, 200)) fail("model_unconfigured");
      if (profile.mode === "live") {
        // Live Codex auth stays unavailable. A live Claude profile was qualified
        // at registration against the reviewed gateway; its credential is read
        // by the CLI adapter at open, never here, and only when the service
        // itself is live.
        if (profile.provider !== "claude" || mode !== "live")
          fail("waiting_credentials");
        return Object.freeze({ ...profile, cwd, auth: "credential" });
      }
      if (mode !== "fixture") fail("capability_unavailable");
      return Object.freeze({ ...profile, cwd, auth: "fixture" });
    },

    // Ownership/read-only are requested service policy, not advertised adapter
    // fields. The existing open() separately validates real thread/start sandbox
    // and freshness; passing this structural gate is not physical attestation.
    // Without a resolved config the Codex wire contract remains the only
    // qualified selection, exactly as before.
    assertCapabilities(capabilities, ownership, selection, config) {
      if (config?.provider === "claude") {
        // Only the isolated loopback fixture or the exact reviewed gateway is a
        // qualified Claude endpoint; anything else is not a capability.
        if (config.endpoint !== null && !claudeQualifiedEndpoint(config.endpoint))
          fail("capability_unavailable");
        assertClaudeStreamCapabilities(capabilities, ownership);
        return;
      }
      const wire = assertCodexWireContract(selection);
      if (
        !shape(ownership, ["origin", "accessMode"]) ||
        ownership.origin !== "new-owned" ||
        ownership.accessMode !== "read-only" ||
        !shape(capabilities, [
          "providerVersion",
          "ownedThread",
          "tools",
          "images",
          "resume",
        ]) ||
        capabilities.providerVersion !== wire.providerVersion ||
        capabilities.ownedThread !== true ||
        capabilities.tools !== true ||
        capabilities.images !== false ||
        capabilities.resume !== false
      )
        fail("capability_unavailable");
    },

    // The ledger identity of a session opened under this resolved config.
    sessionIdentity(config, selection) {
      if (config?.provider === "claude")
        return {
          provider: claudeStreamContract.provider,
          capabilityVersion: claudeStreamContract.capabilityVersion,
        };
      return {
        provider: "codex",
        capabilityVersion: assertCodexWireContract(selection).capabilityVersion,
      };
    },

    // Input is the immutable prepareTurn snapshot, not arbitrary model items or
    // a prompt override. Authorization and same-conversation checks remain the
    // ledger/controller's responsibility; IDs here are not permission proofs.
    // A Claude session already holds the conversation, so it applies only the
    // new question; references stay MCP-readable grants, never inline history.
    buildInput(snapshot, config) {
      if (
        !shape(snapshot, ["current", "references"]) ||
        !shape(snapshot.current, ["messageId", "seq", "body"]) ||
        !identifier(snapshot.current.messageId) ||
        !Number.isSafeInteger(snapshot.current.seq) ||
        snapshot.current.seq < 1 ||
        !text(snapshot.current.body, 200000) ||
        !Array.isArray(snapshot.references) ||
        snapshot.references.length > 32
      )
        fail("invalid_input");
      if (config?.provider === "claude") {
        if (Buffer.byteLength(snapshot.current.body) > 128 * 1024)
          fail("input_budget");
        return [{ type: "text", text: snapshot.current.body }];
      }
      const current = {
        messageId: snapshot.current.messageId,
        seq: snapshot.current.seq,
        body: snapshot.current.body,
      };
      const seen = new Set([current.messageId]);
      const references = Array.from(snapshot.references, (ref) => {
        if (
          !shape(ref, [
            "messageId",
            "version",
            "authorizationId",
            "authorizationVersion",
          ]) ||
          !identifier(ref.messageId) ||
          ref.version !== 1 ||
          !identifier(ref.authorizationId) ||
          !Number.isSafeInteger(ref.authorizationVersion) ||
          ref.authorizationVersion < 1 ||
          seen.has(ref.messageId)
        )
          fail("invalid_input");
        seen.add(ref.messageId);
        return {
          messageId: ref.messageId,
          version: 1,
          authorizationId: ref.authorizationId,
          authorizationVersion: ref.authorizationVersion,
        };
      });
      const input = [
        { type: "text", text: JSON.stringify({ current, references }) },
      ];
      // The adapter labels an oversized text item invalid_input. At the managed
      // boundary preserve the plan's explicit input_budget refusal for that case.
      if (Buffer.byteLength(input[0].text) > 128 * 1024) fail("input_budget");
      try {
        buildCodexInput(input);
      } catch (error) {
        fail(error?.code === "input_budget" ? "input_budget" : "invalid_input");
      }
      // submit() accepts pre-wire items. Do not return text_elements wire fields.
      return input;
    },
  });
}
