// Pinned owned-provider receive contract. Limits include JSON encoding/escaping.
const MiB = 1024 * 1024;
export const MAX_MCP_ITEM_BYTES = MiB + 64 * 1024;
export const MAX_MCP_TURN_BYTES = 4 * MAX_MCP_ITEM_BYTES;
export const MAX_OTHER_TURN_BYTES = 2 * MiB;
export const MAX_TURN_ENVELOPE_BYTES = 128 * 1024;
// 4.25 MiB MCP + 2 MiB other items + 128 KiB envelope = 6.375 MiB.
export const MAX_FRAME_BYTES = 8 * MiB;
export const MAX_TURN_WIRE_BYTES = 14 * MiB;
export const MAX_PROCESS_WIRE_BYTES = 16 * MiB;
export const MAX_OBSERVED_ITEMS = 128;
export const serializedBytes = (value) =>
  Buffer.byteLength(JSON.stringify(value));
const capacityCodes = new Set([
  "mcp_item_capacity_exceeded",
  "mcp_turn_capacity_exceeded",
  "non_mcp_turn_capacity_exceeded",
  "turn_envelope_capacity_exceeded",
  "item_capacity_exceeded",
  "final_capacity_exceeded",
  "turn_wire_capacity_exceeded",
  "frame_capacity_exceeded",
  "stream_capacity_exceeded",
  "stderr_capacity_exceeded",
]);
export const isCapacityError = (error) => capacityCodes.has(error?.code);
