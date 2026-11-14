# Arena-owned Stack Synthetic Qualification Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans and TDD only after root explicitly assigns this experiment. One worker; no helper workers unless assigned. Checkboxes describe future steps, not execution performed by this documentation dispatch.

**Status:** independently reviewed and approved only for the four-file synthetic qualification task below. No codec implementation or activation is authorized. The corrected PNG plan remains PENDING resource-execution-domain qualification/root re-review; passing this experiment would not automatically assign PNG or establish codec/baseline closure.

**Goal:** Determine whether one joinable pthread can actually run bounded synthetic work/setjmp on an arena-owned8MiB stack with charged guards/slop and honest join/physical-cleanup facts on the exact tested macOS build.

**Architecture:** Existing reviewed Arena acquires one268435456-byte mapping, then allocates control and a checked stack payload inside it. Native main only prepares scalar/control ownership and joins; one worker executes every synthetic input/state/I/O operation on its custom stack. A manual Node controller serially owns the fixed native probe,5s deadline and every pipe through actual process exit/close.

**Tech Stack:** Existing fixed clang/SDK, C11/libSystem public pthread/mprotect/setjmp APIs, existing allocator h/c unchanged, Node builtins/manual node:test. No upstream library build, codec, image, new dependency or production import.

## Global constraints / exact allowed files

Read the full [design](../specs/2026-11-15-arena-owned-stack-design.md) and [memory contract](../specs/2026-11-15-native-image-memory-contract.md). Implementation is one complete synthetic task with its own review stop; do not implement any PNG Task1 or migrate upstream arrays as part of it.

**Create only these four files when separately assigned:**

| File | Responsibility |
| --- | --- |
| `scripts/fixtures/native-image-stack-probe.c` | Fixed compile-time synthetic modes, geometry, one joinable worker, guard/join/restore facts |
| `scripts/qualify-arena-owned-stack.mjs` | Manual fixed source/compiler/case catalog, private builds and physical child/pipe ownership |
| `scripts/fixtures/arena-owned-stack.test.mjs` | Manual-only model/protocol tests and bounded actual native cases; fixed inline test child scripts only |
| `docs/superpowers/reports/2026-11-15-arena-owned-stack-qualification.md` | Future host/SDK/source/binary/measurement/failure/unknown-baseline report |

Read/compile `scripts/fixtures/native-image-arena.h` and `.c` **unchanged**, preserving hashes `a51c4debd0df06365d69c5c2178df320e78a5eb1c90202083e317d5d4a8213a0` / `28335b2dfb7761a16929febae6cb51549f2bc6e76898ebaf721ca0789e3fa112`. No new generic allocator API or cap change. Do not edit/run the old arena/AS controllers/tests/reports, src/main/runtime/Electron/Store/authority/credentials, package/build, image paths, OS profiles/entitlements/codesign or user data. No plugin/fullsuite build, installs, images, codec/API/model/SDK requests or deployment. Public SDK/source reads are static research, not a thread qualification.

- One original arena mapping B268435456; usable S8388608. Stack payload R=S+2P+(P−1), allocator headers/alignment/unused slop/guards and all other controls charged. Current allocator64-attempt bound remains unchanged; fixed transcripts stay below it.
- P from actual child sysconf(_SC_PAGESIZE), positive power-of-two/representable, S%P==0 and S>=compiled PTHREAD_STACK_MIN; checked size/address arithmetic. No assumed page16384, round-up wrap, raised budget, default-stack/malloc/second-arena fallback.
- Explicit JOINABLE, attr guardsize0, setstack(usableLOW,S). One worker, one joiner, no detach/cancel/retry/other concurrent arena mutation. Main does not process synthetic bytes/state or call future codec init/error/destroy on its default stack.
- Fixed one-child-at-a-time/no queue, native case cap128 per manual invocation; closed catalog24 below.5s parent monotonic deadline, stdout/stderr/fd4 each at most65536 retained bytes, numeric wire<=64 frames/512 bytes each. No raw pointers/strings/error prose/env/paths/credentials in facts. Native main uses scalar/readonly-literal control diagnostics, never uncharged formatting arrays or printf/stdio caches; worker formatting scratch is on its charged stack.
- Core limit0 before guard controls, actual readback required. Each guard child makes exactly one intentional byte access; no recursion/stack overflow loop, VLA/alloca/input-sized stack buffers or cross-thread longjmp.
- Actual pthread_join return0 before unprotect/free/arena_close for any created worker. Failed/unknown join retains stack/arena and never scans it concurrently. Failed restore never free/reuse that allocation or become healthy; whole-arena unmap/child exit can settle physical resources while logical failure/leak remains.
- Parent kill ACK/PID/timeout/native done flag never proves exit/join. Release/cleanup only after actual process exit+ChildProcess close+stdout/stderr/fd3/fd4 close. Unknown retains captured references and blocks new spawn/cleanup. No full VM/RSS/native-corruption/OS-sandbox or already-qualified TLS/control baseline claim.

## Proposed fixed interfaces and receipt

No public production API, path or arbitrary command port. Manual module exports a frozen `STACK_CASES` plus:

```ts
createArenaStackQualification(): Promise<{
  runCase(name: StackCaseName): Promise<StackReceipt>;
  saveReport(): Promise<void>; // private bounded artifacts only
  cleanup(): Promise<void>;   // refuses while any owned physical resources unknown
}>;
```

Names select only a precompiled internal probe variant, never source/command/limits/environment/import/stack pointers. Unknown name refuses INVALID_CASE before I/O; concurrent run CHILD_BUSY; unknown cleanup CLEANUP_UNCONFIRMED. Discarded rejected promises stay rejected to awaiters while internally observed, with all child/stream async errors consumed. CLI accepts no options/paths, runs the closed24-case catalog only. The first proposed actual route is native darwin/arm64; other hosts/architectures are explicitly unsupported, not automatically emulated. Unsupported host/tool/API gets fixed CAPABILITY_UNAVAILABLE; no substitute backend.

Native test fixture has no request arguments/environment. Fixed compile-time `STACK_PROBE_CASE=1..24` and `STACK_PROBE_TEST=1` select the catalog; missing/out-of-range cases fail compilation. Existing allocator test macros are used only for the two designated allocation/unmap controls. Failure wrappers skip exactly the designated real call and record injection/real-call facts, not a forged successful OS result. No arbitrary function/import/method selector.

```ts
type StackReceipt = {
  version:1; case:StackCaseName; scope:'arena_stack_synthetic_only';
  prototypeOnly:true; mechanicsAvailable:boolean; codecQualified:false;
  baselineQualified:false;
  code: 'STACK_OK'|'PAGE_UNSUPPORTED'|'ARENA_LIMIT'|'ATTR_FAILED'|
    'CREATE_FAILED'|'PROTECT_FAILED'|'RANGE_MISMATCH'|'JOIN_UNCONFIRMED'|
    'RESTORE_FAILED'|'WORK_FAILED'|'ARENA_CORRUPT'|'ARENA_LEAK'|
    'ARENA_CLEANUP_UNCONFIRMED'|'GUARD_FAULT'|'WALL_TIMEOUT'|
    'OUTPUT_LIMIT'|'INVALID_FRAME'|'CHILD_FAILED'|'CLEANUP_UNCONFIRMED';
  pageBytes:number|null; usableBytes:8388608; payloadBytes:number|null;
  stackBlockSpanBytes:number|null; arenaMappings:1|null;
  stats:ArenaStats|null; // existing exact eight scalar fields, <=64 attempts
  attrRoundTrip:boolean|null; npRangeMatch:boolean|null;
  localBufferWithin:boolean|null; jmpBufferWithin:boolean|null;
  nestedArraysDistinctWithin:boolean|null; sameThreadJump:boolean|null;
  threadCreateCalled:boolean; threadCreated:boolean;
  joinCalled:boolean; joinReturned:boolean; joinVerified:boolean;
  logicalFailure: 'none'|'unknown'|'join_unconfirmed'|'restore_failed'|'attr_failed'|
    'work_failed'|'arena_failed'|'setup_failed';
  guardsArmed:{lower:boolean,upper:boolean};
  guardsRestored:{lower:boolean,upper:boolean};
  stackFreed:boolean; regionReusable:boolean;
  logicalCloseCode:ArenaCode|null; closeCode:ArenaCode|null;
  injectedOperation:0|1|2|3|4|5|6|7|8|9|10|11|12|13;
  outputBytes:number; outputChecksum:number|null;
  deadlineExpired:boolean; killRequested:boolean;
  exitObserved:boolean; processClosed:boolean; exitCode:number|null;
  signal:'SIGBUS'|'SIGSEGV'|'SIGKILL'|'SIGTERM'|null;
  closedFds:{stdout:boolean,stderr:boolean,input3:boolean,output4:boolean};
  allCapturedFdsClosed:boolean;
  sourceSha256:string; binarySha256:string;
};
```

`ArenaStats`/`ArenaCode` mean the existing reviewed eight counters/fixed enum, not new caller claims. Child publishes only bounded numeric facts; parent derives actual exit/process/fd fields from captured handles and does not accept them from JSON. `arenaMappings` counts only the allocator's one arena acquisition, never total VM mappings. `mechanicsAvailable` becomes true only for non-injected positive controls with correct real range/work/join/restore/free/close/output and physical barriers; all negative/protocol/injected cases false. Root's overall qualification additionally requires both actual guard controls; two individual positive receipts alone cannot qualify the route. `regionReusable` requires the entire normal success contract; failed cases may report a free/unmap fact without turning reusable/healthy. Null means not observed/applicable, never a synthesized success.

fd0 ignored; fd1 numeric diagnostic wire; fd2 empty for handled failures; fd3 exactly0 or256 fixed synthetic bytes then EOF; fd4 zero except thread-io's256-byte xor output and the fixed overflow rejection control. Main holds attr/control storage **inside arena** and scalar handles only; all bootstrap arena writes finish before create, pthread_t/result outputs are main-local scalar handles, and main does not update any arena phase/attr/counter field until actual join success. Worker never waits for an input-derived command/handoff; immutable bootstrap ownership is complete before entry. Actual bytes/arrays and their processing live in worker allocations/custom stack. The worker closes its input/output descriptors after use; main closes them only on a proven never-created path. Early positive input-delivery EPIPE/extra bytes fail, never silently accepted. Parent ends its write half then separately waits actual fd closes.

Wire exactly `{v:1,caseId,event,values}` with safe integers. Events:

| ID | Fixed values |
| --- | --- |
|1 geometry|`[P,S,R,blockSpan,arenaMappings]`|
|2 check|`[checkId,0or1]`, check1 attr roundtrip,2 np HIGH/size,3 local buffer,4 jmp_buf,5 nested arrays,6 same-thread jump,7 fixed I/O,8 core0,9 post-restore byte access|
|3 lifecycle|`[createCalled,created,joinCalled,joinReturned,joinVerified,lowerArmed,upperArmed,lowerRestored,upperRestored,stackFreed]`, each0/1|
|4 stats|existing8 counters in header order|
|5 close|`[logicalArenaCode,liveBlocks,liveBytes,returnedArenaCode]`|
|6 fault|`[fixedFaultId,injectedOperation]`, fault IDs1 setup,2 attr,3 range,4 join,5 restore,6 work,7 arena|
|7 guard-ready|`[side]`, side1 lower/2 upper, only after actual preparation/range/core checks|
|8 final|`[fixedCodeId,outputBytes,checksum32]`|

Code IDs follow the13 native codes in receipt order STACK_OK0 through ARENA_CLEANUP_UNCONFIRMED12; parent-only codes have no child success equivalent. Injection IDs:0 none,1 sysconf,2 arena allocation,3 attr_init,4 detachstate,5 guardsize,6 setstack,7 create,8 lower protect,9 upper protect,10 lower restore,11 upper restore,12 join,13 attr_destroy. The range-mismatch controls have injection ID0 but fixed control catalog provenance and mechanicsAvailable:false. Native case17 unknown join intentionally never returns or emits a healthy final. joinCalled/joinReturned describe the real API only: a skipped real join in an injected wrapper sets both false, never claims an observed return; its injection/fault facts separately explain the logical failure. For controlled cases16/17 the worker writes no stdout, and main may emit only the fixed pre-encoded fault frame before waiting, without arena reads or formatting buffers. Unobserved unexpected failure detail is unknown, not inferred from a timeout. Parse bytes/count/schema before using frames; reject foreign case, repeated final, frames after final and impossible lifecycle/close/output pairs. Do not print addresses, unknown fields, upstream logs or error prose.

## Closed future native catalog

All24 variants use the same fixed source files. `STACK_PROBE_CASE` is compile-time test-only, not a runtime IPC override. A negative test passes only by preserving its failure receipt and the required physical evidence; it never returns STACK_OK.

|#|Name|Expected effective result / essential evidence|
|---:|---|---|
|1|stack-fixed-array-setjmp|STACK_OK, actual worker range/local/nested/jmp checks and same-thread longjmp, actual join, both restore/post-restore checks, empty final arena|
|2|stack-thread-io|STACK_OK, worker arena buffers process fixed256 bytes xor0x5a and actual fd4 byte/checksum agreement; same cleanup|
|3|stack-lower-guard|GUARD_FAULT, prepared lower target, one byte write, actual SIGBUS/SIGSEGV, no invented join/arena close|
|4|stack-upper-guard|GUARD_FAULT, prepared upper target, one byte write, actual SIGBUS/SIGSEGV, no invented join/arena close|
|5|stack-late|WALL_TIMEOUT, fixed6s worker sleep, parent5s fence, kill request only if still live, actual exit/all closes, no accepted late joined/free claim|
|6|attr-init-failed|ATTR_FAILED, skip real init, no create, known initialized-state cleanup only|
|7|attr-joinable-failed|ATTR_FAILED, no create/default attrs fallback|
|8|attr-guardsize-failed|ATTR_FAILED, no create/default guard fallback|
|9|attr-setstack-failed|ATTR_FAILED, no create/default stack fallback|
|10|attr-destroy-failed|ATTR_FAILED, successful worker join before cleanup; retain unknown attr/control live fact, no healthy close/reuse claim|
|11|thread-create-failed|CREATE_FAILED, skip actual create, recorded never-created path restores actual protections|
|12|protect-lower-failed|PROTECT_FAILED, no thread/no false armed flag|
|13|protect-upper-failed|PROTECT_FAILED, lower actual protection must restore before any free|
|14|restore-lower-failed|RESTORE_FAILED, actual join first, leave stack allocated, whole-close retains ARENA_LEAK even if unmap succeeds|
|15|restore-upper-failed|RESTORE_FAILED, same, no block free/reuse|
|16|join-failed|WALL_TIMEOUT plus logicalFailure join_unconfirmed; wrapper returns fixed error without real join, main retains stack and waits for parent fence|
|17|join-unknown|WALL_TIMEOUT plus logicalFailure join_unconfirmed; no returned/verified join, no restore/free/unmap|
|18|sysconf-invalid|PAGE_UNSUPPORTED, injected non-power-of-two3; not a claim actual OS page size is3|
|19|arena-payload-refused|ARENA_LIMIT, existing compile-time fail-allocation2: control first, stack second; no malloc or second arena|
|20|attr-range-mismatch|RANGE_MISMATCH, fixed test check false after actual attr queries; no worker creation|
|21|worker-range-mismatch|RANGE_MISMATCH, actual getters still called, fixed false check disqualifies work; actual join still required before cleanup|
|22|arena-unmap-refused|ARENA_CLEANUP_UNCONFIRMED, actual join/restores/free first; existing ARENA_FAIL_UNMAP injection retains sealed mapping fact|
|23|protocol-final-contradiction|INVALID_FRAME, bounded intentionally inconsistent final STACK_OK after a reported failed restore/live stack; physical exit cannot heal it|
|24|output-overflow|OUTPUT_LIMIT, worker emits65536+1 controlled bytes from one arena buffer, parent retains<=65536 and waits actual exit/all closes|

Cases18/19 can stop before thread creation. Injection labels are fixed operation facts, not natural OS exhaustion or success. If a real operation fails on a positive route, record actual unsupported/failure stage; do not inject success to make the matrix match. If the route is unavailable, guard/positive acceptance remains unqualified and skipped cases are explicitly not passed.

## The only proposed implementation task — synthetic mechanics and physical cleanup

**Consumes:** unchanged existing Arena API and static public SDK/source evidence from the design. **Produces:** four new files, exact-case receipts and report for one tested route; codecQualified/baselineQualified remain false. Root must explicitly assign this task after reviewing these docs.

- [ ] **Step 1: Write permanent failing manual tests.** Import proposed exports dynamically; missing behavior must fail a contract assertion before implementation, not a fixture syntax error or downloaded dependency:

```js
const m = await import('../qualify-arena-owned-stack.mjs').catch(() => ({}));
assert.equal(typeof m.createArenaStackQualification, 'function');
const q = await m.createArenaStackQualification();
const r = await q.runCase('stack-fixed-array-setjmp');
assert.equal(r.code, 'STACK_OK');
assert.equal(r.usableBytes, 8388608);
assert.equal(r.joinVerified && r.regionReusable, true);
assert.equal(r.stats.mapped_bytes, 268435456);
assert.equal(r.stats.live_blocks, 0);
assert.equal(r.exitObserved && r.processClosed && r.allCapturedFdsClosed, true);
assert.equal(r.codecQualified || r.baselineQualified, false);
await q.cleanup();
```

Run `node --test --test-concurrency=1 scripts/fixtures/arena-owned-stack.test.mjs`; save real red names/status. A genuinely unsupported actual host is recorded separately as unavailable, never converted to STACK_OK by a stub or treated as proved mechanics.

- [ ] **Step 2: Add geometry/protocol/ownership tests before native code.** Pure tests (clearly model-only) use BigInt checked geometry with simulated64-bit bounds: P0/negative/3, P not dividing S, size/address overflow, raw near UINTPTR_MAX, exact payload ends and insufficient arena space. For P4096/16384, enumerate every64-byte-aligned raw residue within a page and require guards fully within R and outside the preceding header/next block. Assert literal R8400895/8437759 and block spans8400960/8437824; do not compute the expected constants via the function under test. Model latch rejects kill ACK/PID/process-close without exit/fd4 close; model returned/verified join distinction and failed restore cannot produce reusable/STACK_OK. These are not actual syscall/thread evidence.

- [ ] **Step 3: Implement fixed native preparation and worker.** Compile only the new C probe plus unchanged old arena.c/header using fixed installed clang/SDK with `-std=c11 -O1 -Wall -Wextra -Werror`, fixed include path and compile-time case/test macros; no upstream configure/build/test script or dependency source. Verify old hashes before/after, source/case catalog<=24, no caller command/path/flags/env. Main opens arena, allocates control then R, checks every arithmetic bound, protects guards and uses explicit attr APIs/roundtrip. No default stack path. Pass pthread_create a main-local scalar pthread_t output and freeze arena bootstrap fields first; after worker entry main keeps API results only in scalar locals and does not write shared phases/done flags or touch attrs/stats until join succeeds. Derive actual stackBlockSpanBytes from successful arena_stats deltas around allocation before guards/create; do not read private headers. Fixed worker locals: actually touched volatile16384-byte buffer, nested fixed palette-like arrays with distinct lifetimes and live jmp_buf; no VLA/alloca/recursion. Check public worker-self HIGH/size and complete address intervals before any synthetic processing. Keep same-thread longjmp state in arena/scalar-safe C storage; no modified indeterminate automatic cleanup variable. Worker does fixed arena allocations/input/processing/output, then cleans those allocations and returns; main performs no concurrent arena operations.

- [ ] **Step 4: Join/restoration barrier before retirement.** Only successful actual pthread_join==0 enables main stats/cleanup. Then restore each actual guard page to RW and perform a bounded single-byte write/read control in each restored page before stack free; a failed/faulted restore remains failure. Destroy only initialized attrs; checked stack/control free and arena_close preserve body/allocator failure. Copy bounded scalar results before freeing control/unmapping, never reread freed data; emit a single final stats snapshot after frees. An earlier live-stack snapshot cannot masquerade as final empty-state evidence. If restore fails, leave stack live; known-joined/no-thread whole close may unmap but reports logical leak/failure. If join errors/never returns, no unprotect/free/arena_close or concurrent stats scan; retain references and wait for parent deadline. Distinguish synthetic injected errors from actual OS returns. No success-shaped receipt after any of these failures.

- [ ] **Step 5: Actual independent guard and late controls.** Each guard child validates core limit0 readback, arming and range checks, emits fixed side-ready before one volatile byte write to that owned guard. No signal recovery, recursion/stack exhaustion or raw address log. Parent accepts only SIGBUS/SIGSEGV as the expected negative with prepared facts and actual physical closes; successful access/other signal/timeout fails the control. Late worker sleeps until a fixed6s monotonic target (handle EINTR without early successful completion); parent5s deadline fences callbacks/output and signals only its actual captured child if still live; no join/clean arena claim from process death. Never run both guards in one process or use a failed expected signal as proof of resource cleanup before exit/pipes close.

- [ ] **Step 6: Controller strict receipt and physical ownership.** Build tools and native probe each have fixed5s captured-child supervision; private0700 directory, fixed artifact names and0600 logs, each stream bounded before retention/JSON parse. Tool lifecycle/possible driver descendants remain a separate limit, not broad descendant containment. Native handle/stream references persist until actual exit+ChildProcess/stdout/stderr/fd3/fd4 close; no finally/Promise.race/PID/TTL release. Unknown cleanup refuses a second child and artifact removal. Numeric parser enforces wire counts, cases, ordering, one final, stats partition/attempt64, coherent logical/returned close and actual output length/checksum for every completed case, including negatives. Missing finals after deadline/guard/overflow stay failures, never inferred healthy. STACK_OK requires real join/restores/free/no live state, all positive checks, no injection and all physical events. Guard/protocol/failure receipts never set mechanicsAvailable/regionReusable. A kill-request flag or native lifecycle JSON cannot satisfy parent physical fields.

- [ ] **Step 7: Permanent bounded negative-controller probes.** Use fixed inline Node child scripts in the manual test file, called through an export-only0700 temporary copy of the **unchanged** new capture/receipt function bodies; no public arbitrary-spawn export. Actual captured children demonstrate contradictory restore/close/final, undeclared byte/checksum, foreign/repeated/late/oversized frame, discarded rejection and output-after-deadline failures. Bound child programs/bytes/cases and retain unknown refs; no fake resolved exit boolean. Keep pure latch unknown tests explicitly model-only. Test callbacks/streams/spawn errors are consumed and overlapping runs/premature cleanup refuse; negative late facts never change a failure to success.

- [ ] **Step 8: Green actual matrix, static inspection and report.** Run serially, without any old experiment/fullsuite/plugin build:

```sh
node --test --test-concurrency=1 scripts/fixtures/arena-owned-stack.test.mjs
node scripts/qualify-arena-owned-stack.mjs
node --check scripts/qualify-arena-owned-stack.mjs
node --check scripts/fixtures/arena-owned-stack.test.mjs
git diff --check
```

Save exact red/green test counts/status,24-case results/expected negatives/actual or skipped controls, both guard signals and physical events, join/restore ordering, R/span/peak stats, deadline observations and fixed baseline gaps. Record host OS/build/arch/SDK/compiler/source/header/binary/config hashes and actual P/PTHREAD_STACK_MIN. Confirm old allocator h/c bytes unchanged and one arena acquisition/no extra helper map/fallback. Do not claim no pthread/TLS/runtime mappings: pinned Apple context explicitly has them, and actual baseline size/input independence remains unaudited. Report the8MiB stack as charged reservation, not fully resident pages or proof it is sufficient for future codecs. Unsupported/failed mechanics is a valid experiment conclusion with accurate unavailable/skip evidence, not a requirement to raise capacity/change OS/profile or ask the user to choose another design.

- [ ] **Step 9: Commit exactly the four assigned files and stop.** Root independently reviews real mechanics and baseline limitations before any PNG/task assignment. No feature activation, migration of upstream scratch arrays, production API, JPEG/common parser or wider codec work follows automatically.

## Documentation-only evidence and acceptance boundary

This plan/spec were checked against installed public header declarations and pinned Apple source/man text, with arithmetic-only finite checks; no native thread or guard experiment was run. Static setters/getters/man claims do not prove installed behavior. Approval to implement this future task must be explicit after root review. Even a clean24-case result would establish only exact tested mechanics, not hostile-codec safety, complete baseline closure or a production resource-domain capability.
