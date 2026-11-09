# Lifecycle implementation

Implemented `src/lifecycle.mjs` and `test/lifecycle.test.mjs`. No real Feishu registration or Orca calls; tests use fake registration/provisioning with real temporary directories and `git init`. No commits.

`Lifecycle({runtime,registerBot,baseDir,provision?,clock?})` exposes:

- `await start({name,brief,sourceProjectId?,workspacePath?,worktreeId?,terminalHandle?,profile?})`: validates input, persists an `authorizing` onboarding and returns `{id,status:'authorizing'}` while creation runs in background. Explicit existing bindings require all three workspace/session fields; otherwise a private `baseDir/slug-uuid8` directory is created exclusively, initialized with Git, and provisioned through `provision(directory,brief,{signal})` or `runtime.orca.provision`.
- `jobs`: Map of onboarding id to the background Promise, retained for inspection and tests.
- `await cancel(id)`: aborts the task and waits for its persisted outcome. Returns the onboarding record if present.
- `await close()`: blocks new starts, aborts all current tasks and awaits them. Abort races ensure registration/provisioning providers that ignore their signal cannot cause a later binding.

Registration uses `{name,onUrl,signal}`. Its returned `{appId,appSecret,ownerId,brand}` must have brand `feishu`; owner IDs come exclusively from the new app registration. Credentials pass directly to `runtime.bind` and never enter onboarding state, diagnostics or errors. The existing Runtime stores credentials in secrets.

Authorization callbacks persist HTTPS Feishu URLs in `state.onboardings[].url`. When `sourceProjectId` is explicitly supplied by a user-invoked create action, the URL is sent via the source project's urgent `send` action. Source activity is checked within the persistence transaction and again immediately before the send; it is checked before provisioning and binding as well. Archiving a source during registration prevents subsequent notifications and binding.

Onboarding states are `authorizing`, `creating`, `complete`, `failed`, and `cancelled`; completed records include `projectId`. Timestamps and available workspace/session details persist through partial failure. Errors are fixed phase-specific messages, never raw provider exceptions. Registration has a ten-minute timeout. The Lifecycle constructor does not resume old jobs; Runtime recovery marks interrupted attempts for manual inspection. Existing resources are never removed or recreated automatically.

Cancellation cannot roll back a bind already in progress: if that bind completes, the onboarding records `complete` with the project id. Providers that ignore cancellation may still finish creating external resources, but their late results cannot trigger a new binding. Those external resources require manual inspection before a retry.

TDD: initial missing-module red; then six behavior tests green. Added regression tests reproduced multiline-brief rejection and a shutdown-during-initial-persistence race, then verified fixes. Final `node --test test/lifecycle.test.mjs`: 9 passing. Combined core/lifecycle suite: 20 passing. Coverage includes prompt return, authorization URL durability, per-app owner identity, safe directories, Git initialization, explicit routing, cancellation/close, late callbacks, inactive sources, name collisions, traversal rejection, unsupported brands and sanitized partial failure.
