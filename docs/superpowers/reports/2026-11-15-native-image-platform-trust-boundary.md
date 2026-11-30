# Native image platform trust boundary — proposed contract revision

**Status: independently reviewed and accepted by root. Only the separately assigned PNG source/static Task1A subphase is authorized; no helper/codec native execution is assigned.** This deliberately lowers the proof requirement for hidden platform internals, not a finding that the old all-platform baseline gate passed. The268435456-byte project/codec work budget, charged8388608-byte worker stack and all functional/disposal gates stay unchanged. No codec source/capsule, build, native execution or measurement occurred.

## Decision, prior evidence and scope

The prior [memory contract](../specs/2026-11-15-native-image-memory-contract.md) required an outside-arena ledger covering all runtime/dependency size/count/input-independence/error paths. The [stack evidence](2026-11-15-arena-owned-stack-qualification.md) explicitly left pthread control/TLS/libSystem/dyld/lazy state unaudited; the [design](../specs/2026-11-15-arena-owned-stack-design.md) separately identifies control allocation and cached-semaphore context in pinned Apple source, without proving that source is installed. Those unknowns remain unknown; no experiment is rerun or rewritten.

Finite RSS/VM observations, a symbol scan or a successful join cannot establish universal allocation closure across hidden internals and all error paths. PNG previously required the fixed baseline before Task1 while deferring actual final binary evidence to a later task. Requiring that nonexistent final binary to create its own capsule is circular. This revision changes policy and evidence order, not measurements to pretend the old requirement passed.

| Boundary                                                                  | Old obligation / problem                                            | Proposed root policy                                                                                                                                                                                                                                                                    |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Project and selected vendor codec input work                              | All covered work charged                                            | Unchanged: one canonical arena includes first-init/deferred/error/destroy, frames/I/O/scratch/output, worker stack/guards/alignment/headers/fragments and old+new peaks. No purposeful work in platform heap/TLS/cache/outside buffers, extra project threads or input-dependent cache. |
| Project-controlled outside storage                                        | Fixed baseline sometimes conflated with all OS internals            | Only finite fixed scalar/ABI/main control and readonly tables; actual source units/objects, sizes/counts/lifetimes, bounded callgraph and stack usage audited before first helper/codec execution. No uncharged work array or mutable codec cache allowance.                            |
| System pthread control/TLS, dyld/libSystem, hidden lazy runtime internals | Quantify/close all installed implementation state before proceeding | Explicit TRUSTED PLATFORM DEPENDENCY outside the arena quantitative bound; size/count/input/error-path behavior and aggregate memory guarantee are UNQUANTIFIED. Not declared fixed, bounded, input-independent, fully closed or qualified.                                             |
| Evidence timing                                                           | Prior final-binary proof blocked source-capsule creation            | Audit actual Task1 capsule before first execution; obtain build-static facts when separately authorized; bind final binary/linkmap/compiler evidence after build before qualification. No imaginary later source is counted closed.                                                     |

The carveout covers hidden implementation state, not project buffers merely obtained through a platform API. Purposefully using malloc/TLS/cache/logging/format conversion to hold/process image work outside arena remains forbidden. Selected vendor libpng/zlib/libjpeg code is project-controlled/audited scope, not “platform” because it calls libc. Main controls one joinable worker and no extra project user threads; no bound on all platform-internal threads/resources is asserted.

## Accepted facts remain narrow

The [canonical arena source acceptance](2026-11-15-shared-native-image-arena-v1.md#root-source-acceptance), root3739da6+c446d93 / acceptance d64af66, accepts only these source-consumption hashes:

| Source                  | Accepted SHA256                                                  |
| ----------------------- | ---------------------------------------------------------------- |
| native/image/arena-v1.h | 6acc8ef5d38f3d31dedb33c4db52b3c1c601bdc2768d8a47b46dc22a6622cb3d |
| native/image/arena-v1.c | 29ef20c0036a34afbddead4eb60102e62dff87c4d7255ad2efedd755e2f71d36 |

Both codecs consume this one module, unchanged API/eight stats/prefix128/header64/alignment64, fixed4096 attempts/1024 live blocks and268435456 capacity. No fork/private copy, cap choice, growth/reset, second work mapping or fallback. This acceptance did not qualify a codec, a baseline or production activation.

Stack sources f622d20+0838335 / rootbb5438c+d5df1e6 establish reported exact-host synthetic placement/guard/join mechanics only. They used the old64-attempt allocator, unchanged. Root3739da6+c446d93 is canonical allocator acceptance, not stack/platform-baseline proof. Neither report proves arbitrary codec depth, full8MiB residency or the unbuilt canonical-arena/codec adapter. Historical baselineQualified=false and codecQualified=false facts are not flipped by policy.

## Concrete next Task1 gate and evidence order

Only after this revision is independently reviewed may root separately assign [PNG Task1](../plans/2026-11-15-png-native-decoder.md#task-1--png-sourceallocatorcallback-closure-separately-unassigned) or [JPEG Task1](../plans/2026-11-15-jpeg-native-decoder.md#task-1-reproducible-pin-private-target-and-fail-closed-harness). Neither is assigned here.

1. **Actual capsule, before first helper/codec native execution.** Inventory selected vendor/config/patch/project units and each project-controlled object/symbol: storage kind, owner/location, byte/count bound, lifetime including init/error/destroy, main-versus-worker callsite, bounded static callmap and stack usage. All input work/automatic arrays execute in charged worker/arena. Only identified finite main scalar/control and readonly storage stays outside. Missing actual units or unknown project storage block execution, not capsule creation. Pure Node pin/manifest scaffolding is not codec execution/closure.
2. **Separately authorized build/static reconciliation.** Build can supply compiler-specific project stack/spill/import/link evidence without running the candidate. Reconcile before first native execution; later source extensions update the gate. JPEG may produce pin-only Task1 while missing Task2 units stay explicitly execution-blocked. No prior final complete decoder binary is demanded to write/audit the capsule.
3. **Final qualification after authorized build.** Bind final binary/config/linkmap/compiler evidence to the project ledger. Require actual project-controlled allocation closure/fatal policy from first init through destroy, correct full pixels/fresh encoding, framing/metadata/output limits, all selected bounded faults, actual worker join and actual process/ALL captured-fd close. Source audit/platform trust/healthy label/leak-free counter/kill ACK cannot substitute.

The project ledger records concrete reviewed platform calls and identity/context, but marks hidden storage unquantified; it is not a promise to enumerate every OS allocation. This lowers platform proof only; unknown project work cannot be hidden there. Fatal original palette-index/JPEG entropy overlays, no partial output/repair, time/output/source-hash refusals remain independent gates.

## Material limitation and non-claims

Platform resource use may vary across init, errors, workloads or OS/runtime builds; total memory is not guaranteed even when covered work fits. No whole-process VM/RSS, baseline+256 cap, all-platform fixed baseline, native-corruption sandbox, concurrency or descendant confinement guarantee. One-host synthetic stack success does not qualify another build or actual codec closure/fatal/pixel behavior. The5s work fence/actual-disposal requirement remains; timeout never proves physical stop.

No alternative host, manual scratch migration, OS sandbox/cloud, profile/codesign/installer/user-permission architecture or unaudited array is automatically introduced. No public capability/result/schema changes. Native/codec source work and real builds remain later explicit root assignments.

## Documentation-only validation

Only memory contract, stack design, PNG plan, JPEG plan and this report are harmonized. Normal merge d64af66 took the reviewed acceptance append; its conflict was only that append, not a historical evidence rewrite. Old stack/arena/AS reports/sources/controllers/tests and production files stay unchanged relative to reviewed root.

Checks: static repository reads, local link/anchor/hash/scope/diff/format validation only. No new C compiler/native/tool inspection, SDK/API/network call, source acquisition, test/experiment/baseline measurement, current-data/credential/model/Electron/profile/build/deployment. Root independent review is required before Task1 assignment; no PNG/JPEG follow-on here.

## Root review and limited follow-up

Root accepted this explicit contract revision after independent review of all five documents; source proposal `2f78935` is merged as `73251e0`. This is a changed platform trust requirement, not evidence that the prior universal quantitative baseline obligation passed. Work budgets, functional correctness and actual disposal obligations remain unchanged.

Only PNG Task1A is assigned next: pinned source/config/callback capsule, actual project storage inventory, static-only compilation/link/stack evidence and Node capsule tests. No candidate helper or codec may execute until that actual capsule receives independent root review and a further explicit assignment. Full callback probes, framing, decoding, JPEG work and production activation remain unassigned.
