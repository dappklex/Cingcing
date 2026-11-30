# Project conversation targets

Approved decision: one bot per project; ri defaults to Pi business agent, Claude remains development owner. kidinguo defaults to core with explicit child selection.

- `/sessions` displays a project-scoped card of live terminals; choice persists per owner chat. `/owner` returns to the core. Store exact target on each delivery/decision so later switching cannot redirect in-flight work.
- Discover terminals only within the registered project repo; never use UI focus. Replies carry target label. Pi receives plain user messages and completed transcript replies are mirrored.
- `/clear` and `/new` dispatch literal native commands to the selected target, without the owner/history wrapper. Pi clear maps to new. Do not replay uncertain commands; preserve communications history. Subsequent prompts restore communication tools without old task history after reset.
- Keep the core owner for scheduled progress checks. Default chat target can differ from owner. Project credentials remain scoped to one project.
- Tests: route isolation, durable per-chat selection, source correlation, native-command literal delivery and no replay, Pi final evidence; full checks and live selected-target validation before claiming completion.
