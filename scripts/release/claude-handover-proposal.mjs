// The candidate Claude proposal for the owner-pilot anchor project, derived
// read-only from the Core state on disk, the pilot ledger and an operator
// profile. Staging never appends the Core handover itself: the proposal records
// what the trusted writer decides at the explicit switch step, which verifies
// the physical settlement and the current binding again before it writes.
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import {
  handoverDigest,
  ownerPilotHandoverDecisionRefusal,
  projectActivations,
} from "../../src/managed-owner-pilot-handover.mjs";
import { isClaudeIdentity } from "../../src/managed-claude-routing.mjs";

export const claudeProposalKeys = ["version", "projectId", "profile"];
// The same keys the plugin's composition accepts for a Claude profile.
export const claudeProfileKeys = [
  "id", "provider", "mode", "executable", "model",
  "contractVersion", "contract", "endpoint",
];
const refusal = (code, message) => Object.assign(new Error(message), { code });
const plain = (v) =>
  v && typeof v === "object" && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;

/**
 * Read the operator's proposal file ({version:1, projectId, profile}) and derive
 * the candidate for the anchor project. `state` is the Core state as read from
 * disk (never a copy from the writer) and `settlement` the physical settlement
 * of the same state and ledger. Every way the switch step would refuse later
 * refuses here, with a code; nothing is written.
 */
export function claudeHandoverProposal({ file, state, projectId, settlement }) {
  let input;
  try {
    input = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw refusal("CLAUDE_PROPOSAL_UNREADABLE", "Claude proposal cannot be read: " + error.message);
  }
  if (
    !plain(input) ||
    Reflect.ownKeys(input).some((k) => !claudeProposalKeys.includes(k)) ||
    !["version", "projectId", "profile"].every((k) => Object.hasOwn(input, k)) ||
    input.version !== 1 ||
    !isClaudeIdentity(input.projectId)
  )
    throw refusal("CLAUDE_PROPOSAL_INVALID", "Invalid Claude proposal");
  const anchor = state.ownerPilotLedger;
  if (!anchor || anchor.projectId !== projectId || input.projectId !== projectId)
    throw refusal("CLAUDE_PROPOSAL_PROJECT", "Claude proposal must name the owner pilot anchor project");
  // The Core-level decision the trusted writer will make at the switch step:
  // the pilot route formally closed, nothing already in effect, same anchor.
  const decided = ownerPilotHandoverDecisionRefusal(state, projectId);
  if (decided) throw decided;
  if (!settlement?.settled)
    throw refusal("CLAUDE_HANDOVER_UNSETTLED", settlement?.message ?? "Pilot settlement is missing");
  const anchorDigest = handoverDigest(anchor);
  const activationsDigest = handoverDigest(projectActivations(state, projectId));
  if (
    settlement.facts.anchorDigest !== anchorDigest ||
    settlement.facts.activationsDigest !== activationsDigest ||
    settlement.facts.ledgerFileId !== anchor.ledgerFileId
  )
    throw refusal("CLAUDE_HANDOVER_SETTLEMENT_STALE", "Pilot settlement does not describe this Core state");
  // The audience comes from the trusted anchor; the project record must still
  // carry the same owner and application as the anchor.
  const project = state.projects.find((p) => p.id === projectId);
  if (
    !project ||
    project.status !== "active" ||
    project.ownerId !== anchor.ownerId ||
    project.appId !== anchor.appId ||
    (project.brand ?? "feishu") !== "feishu" ||
    typeof project.workspacePath !== "string" ||
    !isAbsolute(project.workspacePath) ||
    !existsSync(project.workspacePath) ||
    !isClaudeIdentity(anchor.chatId)
  )
    throw refusal("CLAUDE_PROPOSAL_BINDING", "Claude proposal binding differs from the current project or anchor");
  const { profile } = input;
  if (
    !plain(profile) ||
    Reflect.ownKeys(profile).some((k) => !claudeProfileKeys.includes(k)) ||
    profile.provider !== "claude" ||
    !isClaudeIdentity(profile.id) ||
    typeof profile.executable !== "string" ||
    !existsSync(profile.executable)
  )
    throw refusal("CLAUDE_PROPOSAL_PROFILE", "A Claude provider profile with an existing executable is required");
  return {
    proposal: {
      projects: [
        {
          projectId,
          ownerId: anchor.ownerId,
          appId: anchor.appId,
          chatId: anchor.chatId,
          handoff: { version: 1, anchorDigest, activationsDigest },
        },
      ],
      profile,
    },
    handover: {
      version: 1,
      projectId,
      anchorDigest,
      activationsDigest,
      settlement: settlement.facts,
    },
  };
}
