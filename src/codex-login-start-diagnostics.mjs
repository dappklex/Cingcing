// Persisted login-start diagnostics shared by the restricted auth producer
// and the ledger reader. Generic charged-open and later auth failures do not
// identify this stage.
export const loginStartDiagnostics = Object.freeze({
  rpcFailed: "auth_login_start_rpc_failed",
  rpcRejected: "auth_login_start_rpc_rejected",
  writeUnknown: "auth_login_start_write_unknown",
  challengeInvalid: "auth_login_start_challenge_invalid",
});

const causes = new Map([
  ["device_start_unavailable", "auth_login_start_device_unavailable"],
  ["device_start_http_403", "auth_login_start_http_403"],
  ["device_start_http_429", "auth_login_start_http_429"],
  ["device_start_http_4xx", "auth_login_start_http_4xx"],
  ["device_start_http_5xx", "auth_login_start_http_5xx"],
  ["request_timeout", "auth_login_start_rpc_timeout"],
  ["stream_ended", "auth_login_start_transport_lost"],
  ["process_exit", "auth_login_start_transport_lost"],
  ["process_error", "auth_login_start_transport_lost"],
  ["write_failed", loginStartDiagnostics.writeUnknown],
  ["partial_frame", "auth_login_start_reply_invalid"],
  ["invalid_protocol", "auth_login_start_reply_invalid"],
]);
const diagnostics = new Set([
  ...Object.values(loginStartDiagnostics),
  ...causes.values(),
]);

export const loginStartDiagnosticForCause = (cause) => causes.get(cause);
export const isLoginStartDiagnostic = (code) => diagnostics.has(code);
