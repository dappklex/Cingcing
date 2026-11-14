# Shared Native Image Arena v1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans and test-driven-development only after root explicitly assigns this single prerequisite task. One worker, no helper workers unless assigned; checkboxes are future actions, not work performed by this documentation dispatch.

**Status:** independently reviewed plan; root now assigns only the single six-file prerequisite task below. No allocator, codec or production capability is activated. Root must independently review the completed shared module and exact hashes before either PNG Task1 or JPEG Task1; neither codec task is assigned here.

**Goal:** Produce one canonical, narrowly derived allocator with fixed4096 admitted valid allocation attempts and1024 simultaneous live blocks, preserving the reviewed Arena API, enum, eight stats, layout, capacity and physical-disposal rules.

**Architecture:** Derive only `native/image/arena-v1.h` and `native/image/arena-v1.c` from the pinned reviewed synthetic allocator. A new manual fixed native probe/controller qualifies this derivative alone; codec consumers later verify the exact root-reviewed source hashes and link these same files, without copying or selecting limits. Keep the old64-attempt experiment and every old arena/stack/AS source, controller, test and report byte-identical.

**Tech Stack:** C11, the existing installed clang/SDK, mmap/munmap and fixed libc operations already used by the reviewed allocator; Node builtins and manual node:test. No upstream library build, codec, image, dependency installation, production imports or automatic test/build changes.

## Global constraints and authoritative inputs

- The canonical shared contract is identical in [PNG shared prerequisite](2026-11-15-png-native-decoder.md#shared-allocator-prerequisite--root-assigns-separately-not-a-codec-task) and [JPEG shared prerequisite](2026-11-15-jpeg-native-decoder.md#shared-allocator-prerequisite--root-assigns-separately-not-a-codec-task). The [memory contract](../specs/2026-11-15-native-image-memory-contract.md), [original allocator evidence](../reports/2026-11-15-native-image-arena-experiment.md) and [corrected stack evidence](../reports/2026-11-15-arena-owned-stack-qualification.md) supply existing semantics and disposal lessons, not a permission to rerun or edit those experiments.
- ONE anonymous RW mapping of exactly268435456 bytes; persistent prefix128 and each block header/alignment64. Charge metadata, rounding, unsplittable tails, fragments and simultaneous realloc old+new. No grow/reset, second mapping, heap/history list, system-allocation fallback, backing file, caller cap, alternate backend or production method/injection port.
- Keep the original seven functions, ArenaCode values/order and eight uint64_t stats unchanged. New immutable header constants: `ARENA_ATTEMPT_LIMIT = UINT64_C(4096)` and `ARENA_LIVE_BLOCK_LIMIT = UINT64_C(1024)`. No preprocessor override of these limits; trusted test macros select only fixed faults, never capacities.
- Keep address-ordered first fit; valid alignment is a power of two1..64; zero count/size refuses; multiplication, round-up, header and partition arithmetic remain checked. Split only for a remainder>=128; coalesce adjacent free blocks immediately. Shrink keeps its physical span; grow allocates while old remains charged, copies then frees.
- This is allocator-only synthetic qualification. Main may use scalar handles/counters and fixed ArenaStats ABI snapshots; all pointer tables and working/input/output buffers belong inside the arena and count toward both byte and live-block limits. No uncharged1024-pointer main-stack array, VLA, alloca or input recursion. Every allocator output receiver is an actual void\* object; never cast typed** to void**.
- Preserve5s monotonic parent work deadline,<=65536 bytes per captured stream, fixed numeric frames and actual exit + ChildProcess close + ALL captured pipe/fd close before resource retirement/reuse. One captured child at a time, no queue,<=64 native/protocol cases per manual instance; fixed build-tool overhead is separately recorded and supervised. No arbitrary command/path/flags/env input.
- No old experiment or old24-guard catalog rerun, full-repo test, plugin build, package/build edits, real image/SDK/API/model/credential/current-state operation, runtime/main/Electron/profile/deployment or codec/common-parser implementation. WS work in other worktrees is unrelated and untouched.

## Exact future six-file scope and provenance

| Future file                                                           | Responsibility                                                                                                                                            |
| --------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `native/image/arena-v1.h`                                             | Canonical original C API/enum/stats plus immutable4096/1024 constants and provenance/license notice                                                       |
| `native/image/arena-v1.c`                                             | Narrow derivative: include name, constants, matching attempt/live admission and inspect limits; original allocation/partition/realloc/disposal algorithms |
| `scripts/fixtures/arena-v1-probe.c`                                   | Closed26-case compile-time allocator transcripts, arena-backed tables/data, scalar numeric emitter and honest fault facts                                 |
| `scripts/qualify-arena-v1.mjs`                                        | Manual fixed compiler/source/case allowlist, private artifacts, strict receipts and retained physical ownership                                           |
| `scripts/fixtures/arena-v1.test.mjs`                                  | Manual-only permanent red/green tests, actual native cases, controlled protocol/build-failure fixtures and explicitly labelled models                     |
| `docs/superpowers/reports/2026-11-15-shared-native-image-arena-v1.md` | Actual source/tool/config/binary hashes, case counts/counters, disposal facts, failure/unsupported evidence and limits                                    |

Only this plan is created now; the six paths above are future work. Do not edit either codec plan or add manifests/license files/package hooks as part of that future task.

Derivation inputs are repository-authored sources introduced by commit `454d55ecd6ead2de273775980cf044eca0e363fa` and reviewed through root `4b25193bccc10330d522a015d0446c67a8ff51e1`:

| Input                                                              | SHA256                                                             |
| ------------------------------------------------------------------ | ------------------------------------------------------------------ |
| `scripts/fixtures/native-image-arena.h`                            | `a51c4debd0df06365d69c5c2178df320e78a5eb1c90202083e317d5d4a8213a0` |
| `scripts/fixtures/native-image-arena.c`                            | `28335b2dfb7761a16929febae6cb51549f2bc6e76898ebaf721ca0789e3fa112` |
| Repository `LICENSE`, MIT / Copyright(c)2026 Cingcing contributors | `85d6442bed7b5cbb6a21c2d334d44c96eb275c81d1eeb548048da069caf17b78` |

Verify those bytes before copying; retain the existing comments and include the repository MIT notice/provenance in the new source/header themselves so standalone consumers retain it without another file. Rename the include/guard to arena-v1, document the two limits and exact narrow diff. Preserve MAGIC, physical layout and algorithms; no hidden rewrite, new allocator strategy or silently imported third-party code. Keep static assertions sizeof(Arena)==128, alignof(Arena)==64, sizeof(Block)==64, alignof(Block)==64, and assert sizeof(ArenaStats)==64. No added persistent fields; reserved bytes remain reserved.

## Exact API and counter semantics

The future header retains these signatures and enum ordinal values:

```c
#define ARENA_BYTES UINT64_C(268435456)
#define ARENA_PREFIX UINT64_C(128)
#define ARENA_BLOCK UINT64_C(64)
#define ARENA_ATTEMPT_LIMIT UINT64_C(4096)
#define ARENA_LIVE_BLOCK_LIMIT UINT64_C(1024)
typedef struct Arena Arena;
typedef enum {
  ARENA_OK, ARENA_UNAVAILABLE, ARENA_INVALID_SIZE, ARENA_BAD_ALIGNMENT,
  ARENA_SIZE_OVERFLOW, ARENA_EXHAUSTED, ARENA_SEALED, ARENA_CORRUPT,
  ARENA_LEAK, ARENA_CLEANUP_UNCONFIRMED, ARENA_INJECTED_FAILURE
} ArenaCode;
typedef struct {
  uint64_t mapped_bytes, live_blocks, live_requested_bytes;
  uint64_t live_span_bytes, free_span_bytes, peak_live_span_bytes;
  uint64_t allocation_attempts, denied_attempts;
} ArenaStats;
ArenaCode arena_open(Arena **out);
ArenaCode arena_alloc(Arena *, size_t count, size_t size, size_t align, void **out);
ArenaCode arena_calloc(Arena *, size_t count, size_t size, size_t align, void **out);
ArenaCode arena_realloc(Arena *, void *old, size_t count, size_t size,
                        size_t align, void **out);
ArenaCode arena_free(Arena *, void *);
ArenaCode arena_stats(const Arena *, ArenaStats *);
ArenaCode arena_close(Arena **inout, ArenaStats *final);
```

Original null/error precedence remains: a null output receiver refuses ARENA_INVALID_SIZE; alloc/calloc/realloc set a provided output to NULL before failure; realloc failure never changes the separately retained old pointer/data. arena_open(NULL) returns ARENA_UNAVAILABLE, free(NULL) returns ARENA_OK without consuming an attempt, including a null Arena. Invalid/interior/foreign/double-free pointers poison subsequent mutation with ARENA_CORRUPT; perform integer range/actual-payload-boundary validation, never dereference ptr−64 first. These are trusted C calls, not wire-supplied pointers or a native security boundary.

Allocation admission retains original active/partition validation and request-error precedence, then:

```c
/* request() has already validated nonzero sizes, alignment and all arithmetic. */
if (a->stats.allocation_attempts >= ARENA_ATTEMPT_LIMIT)
  return ARENA_EXHAUSTED; /* neither attempts nor denied increments */
a->stats.allocation_attempts++;
/* Preserve existing ARENA_TEST / fixed fail-allocation branch here:
 * an injected refusal increments denied and returns ARENA_INJECTED_FAILURE. */
if (a->stats.live_blocks >= ARENA_LIVE_BLOCK_LIMIT) {
  a->stats.denied_attempts++;
  return ARENA_EXHAUSTED; /* no current object/partition/peak mutation */
}
/* Original first-fit/split path, else denied++ and ARENA_EXHAUSTED. */
```

Admission and inspect MUST use the same fixed limits. Inspect recomputes the physical partition and requires live<=1024, live==stats.live_blocks, allocation_attempts<=4096, denied_attempts<=allocation_attempts, requested/live/free/peak consistency and128+live_span+free_span==268435456. Keep the original bounded, strictly advancing physical-block walk; no heap side table or optimistic accounting substitute. Attempts/denied/peak are monotonic, never wrap/reset; live gauges reflect actual spans/objects. A valid limit/space denial changes only its allowed counters, never poisons the arena or hides its failure. Out-of-budget call4097 changes NONE of the eight stats, including denied.

calloc uses the same admission and checked payload multiplication; no zero-size normalization. Shrink/same-size realloc validates the request, keeps old physical span, updates requested bytes only and consumes no attempt, even at attempt4096. Free does not reset counters. Grow delegates to an allocation with the old block live: it needs one spare live slot AND byte capacity for old+new. Failure preserves old bytes, block, requested/span/peak gauges and old pointer; only the admitted attempt/denied counters may change. No in-place growth optimization or temporary uncharging.

Close seals synchronously and snapshots before unmap. Preserve logical ARENA_LEAK/CORRUPT even when unmap succeeds and nulls the handle. Failed/unknown unmap returns ARENA_CLEANUP_UNCONFIRMED with the sealed handle retained; later alloc returns ARENA_SEALED on an otherwise valid empty arena. Child exit settles physical process resources, not an earlier logical failure. No release/reset API erases these facts.

## Task 1 — canonical allocator derivative and bounded manual qualification

**Consumes:** pinned old h/c as static derivation data only; the original API above; root-approved4096/1024 contract and corrected stack controller lessons. **Produces:** exactly the six future files, one independently reviewed source-hash pair and an exact-host allocator-only receipt. Neither codec is assigned by this task.

### Step 1 — permanent tests and meaningful baseline red

- [ ] Write the manual tests before the derivative changes. Use literal expected results/counters, not a JS reimplementation of first-fit/request rounding. Missing behavior fails assertions, not syntax/import/dependency errors:

```js
const m = await import("../qualify-arena-v1.mjs").catch(() => ({}));
assert.equal(typeof m.createArenaV1Qualification, "function");
const q = await m.createArenaV1Qualification();
const r = await q.runCase("attempt-4096-4097");
assert.equal(r.code, "ARENA_EXHAUSTED");
assert.equal(r.checksMatched, true);
assert.equal(r.stats.allocation_attempts, 4096);
assert.equal(r.stats.denied_attempts, 0);
assert.equal(r.stats.live_blocks, 0);
assert.equal(r.exitObserved && r.processClosed && r.allCapturedFdsClosed, true);
assert.equal(r.codecQualified || r.baselineQualified, false);
await q.cleanup();
```

- [ ] In the NEW six-file scope only, establish a compilable baseline copied from the old body, add original API/fixed header constants and the new manual scaffold. Do NOT alter old h/c/controller/tests or link their .c into the new executable. Run fixed cases `attempt-65` and `attempt-4096-4097` against the baseline body: the old64 ceiling must produce a meaningful native/counter assertion red at65, not a failed toolchain or missing binary. Save exact exit/code/counter facts. This intermediate mismatched header/body is a deliberate uncommitted red stage, not the deliverable.
- [ ] Change only attempt admission and inspect from64 to the shared4096 constant; rerun those two cases green. Then run the already-written `live-1024-1025` case: the derivative without live admission still allows1025 and must fail the expected EXHAUSTED/no-mutation assertions. If inspect alone already rejects it as CORRUPT, this is still red but must be diagnosed as mismatched admission/inspect, never a passing limit result.
- [ ] Add matching live admission/inspect checks; rerun that red green. Preserve raw earlier evidence rather than claiming a copied64 body ever satisfied4096. Source text/static assertions support the narrow diff; they do not replace executed boundary tests.

Run staged selections (future commands):

```sh
node --test --test-concurrency=1 --test-name-pattern='attempt boundary' scripts/fixtures/arena-v1.test.mjs
node --test --test-concurrency=1 --test-name-pattern='live boundary' scripts/fixtures/arena-v1.test.mjs
```

### Step 2 — narrow source and charged probe implementation

- [ ] Add the two header constants, matching private admission/inspect checks and static layout assertions only; retain original algorithms/error precedence/fault-macro test guards. Explicitly prohibit externally defined capacity macros; all normal boundary variants compile with failure injection0.
- [ ] Probe includes only arena-v1.h. Use actual void\* receivers and assign typed views after success:

```c
void *raw = NULL;
ArenaCode code = arena_calloc(a, 1024, sizeof(void *), 64, &raw);
void **slots = NULL;
if (code == ARENA_OK) slots = raw; /* never (void **)&some_typed_pointer */
/* On the supported 64-bit test route: requested8192, charged span8256. */
```

Only ARENA_OK enters the table-using branch; other codes take the fixed stats/close/final failure path without dereferencing slots. The table consumes one attempt and one live block; initialize/use it only on success. Fill1023 small objects, store pointers in slots[0..1022], leave the final slot NULL and use a scalar void\* output receiver for the refused extra allocation. That is exactly1024 live objects including the table. All expected/table/work buffers are charged; main holds only fixed scalar tokens/snapshots, not an uncharged shadow table. Free data blocks before the table, never read it after free. Supported probe build asserts sizeof(void\*)==8; other routes are unavailable until separately qualified.

- [ ] Native loops are fixed <=4096 valid allocation iterations, not4096 child processes or4096 log frames. Emit only fixed milestone/check/final frames; <=64 frames, <=512 bytes/frame, no pointer/key/value/error prose. Use scalar numeric formatting and readonly literals, not stdio/format arrays. No arena-owned custom pthread stack or codec is required/qualified by this allocator probe.

### Step 3 — literal fixed native catalog (26 cases)

All names below select a fixed compile-time `ARENA_V1_PROBE_CASE=1..26`; missing/out-of-range selection fails compilation. No runtime argv/cap/loop-count input. Case21 deliberately leaves a live object; cases22–26 use fixed trusted compile-time fault switches; no production method/route exposes them. No claim every possible native corruption or allocator failure occurrence was explored.

|   # | Fixed name                | Literal acceptance / sticky body result                                                                                                                                                                                                                                                                                                                                                                                                         |
| --: | ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
|   1 | attempt-65                | 65 sequential alloc(1)/free pairs succeed; attempts65, denied0, live0, free268435328; ARENA_OK                                                                                                                                                                                                                                                                                                                                                  |
|   2 | attempt-4096-4097         | 4096 sequential alloc(1)/free pairs succeed; valid call4097 returns EXHAUSTED/outNULL; all eight stats unchanged from before4097: attempts4096, denied0, live0, peak128, free268435328; ARENA_EXHAUSTED                                                                                                                                                                                                                                         |
|   3 | live-1024-1025            | 8192-byte pointer table +1023 one-byte blocks =>live1024, requested9215, live/peak span139200, attempts1024; next valid alloc refuses EXHAUSTED, attempts1025/denied1, all object bytes/live gauges/peak unchanged, stats stillOK                                                                                                                                                                                                               |
|   4 | free-one-live-retry       | Continue independent case3 transcript: free one small block, then new alloc succeeds if budget remains; attempts1026/denied1/live1024/span139200; original denial remains recorded ARENA_EXHAUSTED                                                                                                                                                                                                                                              |
|   5 | live-grow-denial-retry    | Table +1023 payload64 blocks; grow one64→128 at full live cap refuses, old64 bytes/pointer intact, attempts1025/denied1; free a different block then grow succeeds, attempts1026, final live1023/span139136, peak139264; sticky EXHAUSTED                                                                                                                                                                                                       |
|   6 | invalid-no-attempt        | Valid-align zero count/size, count SIZE_MAX\*2, round-up/header overflow, all refuse with exact INVALID_SIZE/SIZE_OVERFLOW and unchanged eight stats; sticky first INVALID_SIZE, no injected counters                                                                                                                                                                                                                                           |
|   7 | exhausted-shrink-free     | Keep payload128/span192;4095 small alloc/free pairs exhaust budget; shrink128→64 and same64 succeed without attempts, span stays192, grow64→129 refuses with attempts4096/denied0; subsequent zero/overflow alloc/resize still return INVALID_SIZE/SIZE_OVERFLOW without consuming or hiding the prior denial; old prefix intact; free remains allowed, then a further valid alloc still refuses with attempts4096/denied0, no reset; EXHAUSTED |
|   8 | exact-payload             | 268435264 payload fits exactly: span/peak268435328, free0, attempts1; touch only controlled edge bytes; free→live0/free268435328; ARENA_OK, no full-residency claim                                                                                                                                                                                                                                                                             |
|   9 | payload-plus-one          | Fresh arena request268435265 refuses EXHAUSTED/outNULL; attempts1/denied1, live0, free268435328, no fallback/map; ARENA_EXHAUSTED                                                                                                                                                                                                                                                                                                               |
|  10 | calloc-zero-and-clear     | Zero count/size refuses INVALID_SIZE without attempts; a separate small valid calloc is actually all-zero before fill/free; invalid-size fact stays recorded                                                                                                                                                                                                                                                                                    |
|  11 | null-contract             | free(NULL) and free on null Arena/NULL do not consume; null output receiver refuses INVALID_SIZE; open(NULL) UNAVAILABLE; a provided failed output is NULL; no fake Arena or close receipt                                                                                                                                                                                                                                                      |
|  12 | alignment                 | Fixed1/2/4/8/16/32/64 succeed with actual payload alignment;0/3/128 refuse BAD_ALIGNMENT with unchanged stats; all pointers freed; BAD_ALIGNMENT remains recorded                                                                                                                                                                                                                                                                               |
|  13 | fragment-coalesce         | Charged3-pointer table/span128 +three payload67108864/span67108928; free first/third leaves aggregate201326272 but largest free134217344; payload167772160/span167772224 refuses, attempts5/denied1; freeing middle coalesces and permits same request at attempt6; original EXHAUSTED retained                                                                                                                                                 |
|  14 | unsplittable-tail         | Payload268435200 needs268435264 but charges remaining64 tail too: span268435328/free0; second1-byte request refuses, no lost bytes; free restores free268435328; EXHAUSTED retained                                                                                                                                                                                                                                                             |
|  15 | realloc-success-peak      | 64/span128→128/span192 grows with old+new peak320, prefix64 preserved, attempts2; later shrink32 keeps span192/no attempt; ARENA_OK                                                                                                                                                                                                                                                                                                             |
|  16 | realloc-old-new-limit     | Keep payload134217600/span134217664, grow→134217664 needs fresh span134217728; simultaneous total268435392 exceeds free-partition268435328 by64, refuses while final new size alone fits; attempts2/denied1, old data/block/peak unchanged; EXHAUSTED                                                                                                                                                                                           |
|  17 | realloc-invalid-preserves | Zero/overflow/bad-align and null-out resizes preserve old pointer/data/accounting; realloc(NULL,valid) separately delegates to alloc; sticky first exact invalid request code                                                                                                                                                                                                                                                                   |
|  18 | wrong-pointer-poison      | Free fixed foreign scalar-control address; CORRUPT without ptr−64 read, later alloc refuses CORRUPT, logical close remains CORRUPT despite successful owned unmap                                                                                                                                                                                                                                                                               |
|  19 | interior-pointer-poison   | Free actual payload+1; same CORRUPT fence, no out-of-arena metadata dereference                                                                                                                                                                                                                                                                                                                                                                 |
|  20 | double-free-poison        | Free once then same boundary again; CORRUPT fence, no counter underflow or healthy close                                                                                                                                                                                                                                                                                                                                                        |
|  21 | logical-leak              | Close one live block: logical/returned LEAK, successful actual unmap nulls Arena; parent exit never turns it intoOK                                                                                                                                                                                                                                                                                                                             |
|  22 | map-refused               | Fixed ARENA_FAIL_MAP=1 returns UNAVAILABLE/outNULL; no arena/close/partition facts invented                                                                                                                                                                                                                                                                                                                                                     |
|  23 | unmap-refused             | Fixed ARENA_FAIL_UNMAP=1 retains sealed handle and CLEANUP_UNCONFIRMED; alloc after it returns SEALED without changing attempts; child exit disposes process physically only                                                                                                                                                                                                                                                                    |
|  24 | allocation-first-refused  | ARENA_FAIL_ALLOCATION=1: first valid call INJECTED_FAILURE, attempts1/denied1/live0; no fallback; no healthy body code                                                                                                                                                                                                                                                                                                                          |
|  25 | allocation-last-refused   | ARENA_FAIL_ALLOCATION=4096:4095 alloc/free pairs succeed,4096 refuses INJECTED_FAILURE attempts4096/denied1;4097 EXHAUSTED leaves counters unchanged                                                                                                                                                                                                                                                                                            |
|  26 | realloc-new-refused       | ARENA_FAIL_ALLOCATION=2: valid old64 block, grow request's new block refuses INJECTED_FAILURE; old bytes/pointer/live span survive, attempts2/denied1; free allowed                                                                                                                                                                                                                                                                             |

Use a fresh legitimate arena per fixed native child; no reset trick. Cases4/5/13 may deliberately free to demonstrate newly available space/slots inside the same unrestarted transcript, never as automatic recovery from an actual codec failure. Store their earlier expected denial as a sticky body fact; a later successful operation or close cannot hide it. A failed check becomes separate CHECK_FAILED, not a fabricated ArenaCode or a false corruption claim. Record each operation's actual return code at fixed milestones; tables list independently calculated literals, not a second allocator implementation.

### Step 4 — strict manual controller and cleanup red/green

- [ ] Export only frozen `ARENA_V1_CASES` and `createArenaV1Qualification()` returning frozen `{runCase(name),saveReport(),cleanup()}`; no caller options. saveReport writes a bounded private artifact and returns its frozen inspection object. Unknown name INVALID_CASE before I/O; concurrent call CHILD_BUSY; closed factory EXPERIMENT_CLOSED;>=64 case admissions CASE_LIMIT before spawn. Reserve the admission count synchronously, not only after a successful completion; no queue or silent retry.
- [ ] Exact build source allowlist is ONLY arena-v1.c + arena-v1-probe.c with arena-v1.h; inspect it before compilation and record it. Reject any old scripts/fixtures/native-image-arena.c, private PNG/JPEG derivative, unexpected unit/library/flags or hash change, no fallback link. New and old .c must never coexist as duplicate global Arena symbols.

```js
// Future controller-owned constants, never runtime/user parameters:
const canonicalArenaV1C = fileURLToPath(
  new URL("../native/image/arena-v1.c", import.meta.url),
);
const canonicalArenaV1H = fileURLToPath(
  new URL("../native/image/arena-v1.h", import.meta.url),
);
const canonicalArenaV1Directory = dirname(canonicalArenaV1H);
const fixedArenaV1ProbeC = fileURLToPath(
  new URL("./fixtures/arena-v1-probe.c", import.meta.url),
);
const units = [canonicalArenaV1C, fixedArenaV1ProbeC];
const args = [
  "-std=c11",
  "-O1",
  "-Wall",
  "-Wextra",
  "-Werror",
  "-isysroot",
  installedTrustedSdk,
  "-I",
  canonicalArenaV1Directory,
  "-DARENA_TEST=1",
  "-DARENA_V1_PROBE_TEST=1",
  "-DARENA_V1_PROBE_CASE=" + closedCaseId,
  "-DARENA_FAIL_ALLOCATION=" + fixedFailureOrdinal,
  "-DARENA_FAIL_MAP=" + fixedMapFault,
  "-DARENA_FAIL_UNMAP=" + fixedUnmapFault,
  ...units,
  "-o",
  privateFixedArtifact,
];
// Spawn fixed installed compiler with shell:false/env:{}; no flags from env.
```

These descriptive variables are internal closed-catalog values, not a new public compiler API. Each path is resolved from the repository module/private artifact directory or trusted installed Xcode SDK discovery, never from IPC/model argv. Compile26 fixed variants serially, verify old pins and new h/c/probe hashes before/after, private0700 directory/0600 logs, executable0700. No pkg-config, configure/build script, -lpng/-ljpeg/-lz, globbed source list or inherited CFLAGS/LDFLAGS/CPATH.

- [ ] Native numeric wire: exact `{v:1,caseId,event,values}` only; safe nonnegative integers, known case/event and fixed value count,<=512 bytes/frame/64 frames, receiver byte/count checks before JSON.parse. Define event1 milestone(id,actualCode,eightStats) with10 values, event2 check(id,bool) with2, event3 final eight stats with8, event4 logical/returned close pair with2, event5 final bodyCode/checksPassed/outputBytes/checksum with4. The eightStats order is exactly the API order above. Per-case milestone IDs1..16 and check IDs1..31 have literal expected ordered catalogs, each emitted at most once; no frame per allocation-loop iteration. Before-operation milestones record the actual arena_stats return and snapshot; after-operation milestones record the actual operation return and following validated snapshot, including the unchanged eight fields on budget denial. Codes are enum ordinals0..10; check flags are0/1. Counters/partitions in each stats tuple obey the same4096/1024 constraints. Early map refusal emits only its fixed check IDs and final, with stats/close absent and null receipt fields. Other cases require final stats BEFORE close BEFORE final, ordered unique check IDs, one final last and no missing/extra/reordered lifecycle facts. Preserve exact actual codes and stats; do not accept a failed/SEALED close followed by healthy finalOK.
- [ ] Receipt includes `version:1, scope:'shared_arena_v1_synthetic_only', prototypeOnly:true, case, code, checksMatched, stats|null, logicalCloseCode|null, closeCode|null, exitObserved, processClosed, closedFds, allCapturedFdsClosed, deadlineExpired, killRequested, outputBytes, sourceHashes, binaryHash, codecQualified:false, baselineQualified:false`. `code` is the actual sticky ArenaCode name unless controller overrides with fixed CHECK_FAILED/INVALID_FRAME/OUTPUT_LIMIT/WALL_TIMEOUT/CHILD_FAILED/CLEANUP_UNCONFIRMED. A matched expected negative stays that negative code, not ARENA_OK. No production-qualified flag. Summary requires each of the26 distinct expected cases, actual physical barriers and consistent source hashes; duplicate cases cannot stand in for missing coverage.
- [ ] Probe input fd3 is empty; output fd4 MUST be empty for every one of these26 cases, with final declared bytes/checksum0 agreeing with actual bytes. Parent captures stdout/stderr/fd3/fd4, byte-limits stdout/stderr/fd4 independently to65536 and rejects undeclared bytes or partial output even on injected/negative/early failures. The parent-side bounded JSON report cap1MiB is separate from child stream caps.
- [ ] Every compiler/tool/native/protocol child has a5000ms monotonic work fence; late callbacks/output are rejected even if natural exit beats a delayed timer. Only the captured owned child may be signalled. Actual exit AND ChildProcess close AND all captured stream/fd close retire ownership, never kill ACK/PID/timeout/Promise rejection. A bounded post-fence settlement observation may return CLEANUP_UNCONFIRMED while retaining references, but never extends work permission or releases a handle. Unknown holds the module lease and blocks next spawn/cleanup; no finally release.
- [ ] Build failure tests precede the corresponding implementation. Before directory creation, failure leaves no fake retained record. After creation, known-disposed compiler/source/report failure must remove its private known artifacts and record before releasing the lease, so a second factory reaches its actual build rather than an orphan pile. Unknown child or deletion rejection retains record and lease; closed/sealed alone cannot make repeated cleanup resolve. Add deterministic fixed compile-error source fixtures in private copies, missing-source pre-acquisition, rejected filesystem deletion and next-factory admission/refusal, with zero unhandled rejections and fixed diagnostics rather than raw paths/error prose. No public error injection/reset methods.
- [ ] Preserve the corrected stack controller lessons by new tests, not importing/executing its file or replaying its old source path/catalog. Through export-only private copies of unchanged NEW capture/receipt bodies, nine fixed bounded Node children test: (1) impossible SEALED close; (2) logical/returned LEAK followed by healthy bodyOK; (3) undeclared fd4 byte; (4) final checksum mismatch; (5) foreign case; (6) duplicate final; (7)513-byte frame; (8)5200ms late facts; (9)fd4 byte65537 with retention<=65536. They run serially,<=9 protocol children, native26+protocol9=35 cases per full manual invocation, below64. No arbitrary-spawn public port. Pure missing-exit/fd latch/counter-shape checks are labelled models and never replace actual physical evidence. This allocator catalog has no guard page controls and does not fabricate signals or rerun old24 guard cases.

### Step 5 — green acceptance, report and review stop

- [ ] After the staged meaningful reds, run ONE current-source full manual test plus ONE closed26-case catalog; rerun only for a diagnosed new source correction/gap. Record exact tests/cases/native vs Node/tool child counts, negative codes, all eight stats at literal boundaries, before/after refusal snapshots, old data checks, poison/leak/unmap facts and every physical barrier. Raw bounded logs stay private. No fullsuite/old experiment substitution.

```sh
node --test --test-concurrency=1 scripts/fixtures/arena-v1.test.mjs
node scripts/qualify-arena-v1.mjs
node --check scripts/qualify-arena-v1.mjs
node --check scripts/fixtures/arena-v1.test.mjs
git diff --check
```

- [ ] Self-review local links and exact six-file diff. Compare the derivative to pinned old h/c: only notice/include/header constants and matching admission/inspect/layout assertions are approved differences. Inspect explicit compiler source/include/link allowlist and the actual source/config hashes; symbol search alone is not allocation closure or proof of no other process mappings.
      Local existing-document link and literal-arithmetic self-review (static only; does not execute any native code):

```sh
python3 - <<'PY'
from pathlib import Path
import re
p = Path('docs/superpowers/plans/2026-11-15-shared-native-image-arena-v1.md')
for href in re.findall(r'\]\(([^)]+)\)', p.read_text()):
    target = href.split('#', 1)[0]
    assert (p.parent / target).resolve().is_file(), href
assert 268435456 - 128 - 64 == 268435264
assert 8256 + 1023 * 128 == 139200
assert 8192 + 1023 == 9215
assert 139200 - 128 + 192 == 139264
assert 139264 - 128 == 139136
assert 268435328 - 128 - 3 * 67108928 == 67108416
assert 67108928 + 134217344 == 201326272
assert 134217664 + 134217728 == 268435392
print('local files and independent literal arithmetic: OK')
PY
```

- [ ] The future report records actual Node executable/version/arch/platform, OS/build, compiler executable/version/hash, installed SDK/header hashes, flags, old pins, new header/source/probe/controller/test hashes and per-variant binary hashes. Current planning shell reports Node v25.2.1; the existing stack evidence records Apple clang21.0.0/SDK27.2 on macOS27.0 build26A428 arm64. These are static/context facts, not a new allocator qualification or proof for another Node/Electron VM. The future manual route is initially darwin/arm64 with the fixed local compiler/SDK; missing/unsupported route is CAPABILITY_UNAVAILABLE or explicit unqualified/skipped evidence, never a substitute backend or invented success.
- [ ] Preserve logical failures through successful unmap/process exit; report which cleanup uncertainty branches were actually exercised and which remain models/uninduced. The one arena acquisition does not imply no libSystem/loader/parent/compiler mapping. No VM/RSS or baseline+256 total cap, native corruption sandbox, hostile-codec closure, custom-stack/baseline qualification or production C capability is claimed.
- [ ] Commit only the six assigned files after fresh checks; report exact commit, dirty/clean state and limits, then worker_done and stop. Root independently reviews the new module and exact hashes before either codec Task1. Consumers subsequently pin BOTH canonical hashes in their trusted source/build capsule; mismatch/missing module refuses capability, never creates a private PNG/JPEG copy or accepts user-selected hashes. Future codec bridge tests map unchanged ArenaCode privately to their limit errors; they do not reopen allocator capacity/qualification or activate any feature.

## Documentation-dispatch validation

This plan was reconciled against the identical root-reviewed PNG/JPEG4096/1024 prerequisites, original source/API/layout/error ordering, corrected stack receipts/build-retention findings and repository MIT notice. Only static reads, normal merge of rootd5df1e6, local hashes, Node version, link/scope/diff checks were performed for this plan. No future six-file implementation, compiler/probe execution, old experiment rerun, image or production operation is represented by any checkbox or example above.
