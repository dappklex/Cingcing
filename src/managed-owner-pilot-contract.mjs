export const reviewedTrial = Object.freeze({
  id: "e9b86a3d-495f-4114-9b3e-8cc4eb794881",
  version: 1,
  choice: "current_subscription_readonly",
  optionIds: Object.freeze(["current_subscription_readonly", "specify_account_model", "defer_real_trial"]),
});
export const reviewedLogin = Object.freeze({
  id: "38c2f6b4-6d13-4289-836a-d664870e89be",
  version: 1,
  choice: "allow_same_account_ephemeral_login",
  optionIds: Object.freeze(["allow_same_account_ephemeral_login", "keep_existing_login_only"]),
});
// The reviewed decisions own exactly one enrollment. Run IDs, selected chat,
// profile changes, reconnects and proposal versions never change this key.
export const ownerPilotApprovalId = `owner-pilot-${reviewedTrial.id}-${reviewedLogin.id}`;
