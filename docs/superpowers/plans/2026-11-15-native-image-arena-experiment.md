# Native Image Arena Synthetic Experiment Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans after root explicitly assigns implementation. Steps use checkbox syntax. One dispatched worker, no helper workers unless assigned. This document authorizes no code execution now.

**Status:** independently reviewed and approved for the one bounded synthetic implementation task below; no codec or production activation is authorized. The preceding dispatch modified documentation only. Preserve the reviewed native AS experiment, its10 actual children+2 skipped exec routes and artifacts; do not rerun it as part of this revision.

**Goal:** Qualify only the checked fixed-arena allocator and owned-child cleanup with synthetic buffers, without a dependency/codec/download or feature activation.

**Architecture:** One fixed268435456-byte anonymous mapping owns persistent allocator state and every synthetic working buffer. A tiny C probe runs fixed transcripts; a manual Node controller owns one child and bounded input/output fds until actual exit/close evidence. Neither allocator counters nor subprocess isolation claims whole-process VM/RSS or native-corruption containment.

**Tech Stack:** Existing local fixed clang/SDK, C11/libSystem syscalls, Node builtins/node:test, private temporary outputs. No dependency installation, actual image bytes, SDK network, credentials/env/vault/profile/codesign work, production imports, package/build edits or automatic test-glob additions.

## Governing contract / boundaries

Read [memory contract proposal](../specs/2026-11-15-native-image-memory-contract.md) in full. The previous [AS qualification](../reports/2026-11-15-image-resource-limit-qualification.md) is evidence that exact256MiB RLIMIT_AS failed on macOS27.0 build26A428; do not retry a larger/baseline-adjusted cap or call it available on other hosts.

- Arena capacity268435456 bytes includes control128 bytes, all block headers64 bytes, alignment/fragmentation and input/codec-like/pixel-like/transform-like/output allocations; no allocation fallback, second mapping or backing files. Input-independent baseline is separate and must be audited before real decoding, not counted as a baseline+256 total promise.
- Accepted alignments1,2,4,8,16,32,64. First-fit/address order, minimum split remainder128 bytes, adjacent-free coalescing, no compaction. Realloc growth is allocate+copy+free, preserving old on failure; shrink keeps its span. Initial largest payload268435264, +1 refused. Zero sizes/overflow refuse before ownership changes.
- C-only Arena API and `ArenaCode`/`ArenaStats` are exactly those in the spec; do not add caller-selected capacity, raw mapping escape, reset/forgive leak or production injection options. Persistent metadata/counters stay in the arena. A bounded snapshot/scalar API stack copy is not an uncharged working buffer.
- Parent monotonic wall deadline5000ms. CPU5s configuration/readback is a separate fact, not CPU-exhaustion evidence. On deadline/error, fence outputs, request kill only through captured child, then await actual exit AND each captured fd/pipe/ChildProcess close; no timeout/kill ACK/PID scan/finally-delete substitutes. Unknown cleanup holds references and blocks another spawn/cleanup.
- Per invocation at most128 native child cases, serial/no queue; per child at most64 allocation attempts, one arena, fixed transcripts only. Logs stdout/stderr each at most65536 retained bytes, max64 numeric frames/512 bytes each; output fd at most65536 bytes. Negative overflow controls intentionally attempt exactly65537 bytes, get rejected and never qualify. No unbounded fuzz/allocation/spam.

## First implementation task — complete dependency-free manual allocator experiment

**This is the only implementation task proposed here.** It includes supervision, fds, red/green evidence and a report, not just an allocator whose isolation is deferred. After its commit, stop for root review; no codec work follows automatically.

**Files to create only after explicit assignment:**

| File | Responsibility |
| --- | --- |
| `scripts/fixtures/native-image-arena.h` | Exact C-only constants/types/API, no external library |
| `scripts/fixtures/native-image-arena.c` | One mapping, checked arithmetic, partition/free list, accounting/close |
| `scripts/fixtures/native-image-arena-probe.c` | Fixed synthetic cases, numeric receipts, test-only failure injection |
| `scripts/qualify-native-image-arena.mjs` | Fixed compiler/source paths, private builds, one owned child, fds/deadline |
| `scripts/fixtures/native-image-arena.test.mjs` | Manual node:test, native positive/negative controls, cleanup model tests |
| `docs/superpowers/reports/2026-11-15-native-image-arena-experiment.md` | New measurements/limits/source and binary hashes, not codec closure |

Do not edit the old qualification C/controller/report, package.json, build scripts, src modules, existing tests/globs, runtime/main/lifecycle/authority/credential or image downloader/codec paths.

### Interfaces / exact controller contract

Consume the spec's `arena_open/alloc/calloc/realloc/free/stats/close`, `ArenaCode`, `ArenaStats`. All errors are fixed codes; no pointer, bytes, file path, arbitrary keyname or error prose in diagnostic frames. Alloc/calloc failure sets output NULL; failed realloc leaves old data/live accounting intact (attempt/denied counters may advance). `arena_close` seals synchronously, snapshots final counters, rejects leak/corruption and records unmap result; only successful actual unmap clears the handle. Logical leak failure is preserved even if physical disposal succeeds.

Manual controller exports for its own tests (not production APIs):

```ts
createArenaExperiment(): Promise<Experiment>
Experiment.runCase(name: CaseName): Promise<CaseReceipt>
Experiment.saveReport(): Promise<void> // private bounded artifacts only
Experiment.cleanup(): Promise<void> // refuses until all owned physical closes
```

`CaseName` is the exact matrix's base names plus `unmap-refused`, and fixed catalog entries `fault:<base>:<N>` for allocation-bearing base cases and N1..8 within that case's statically recorded attempt count. Fault entries select a precompiled test binary, never runtime allocator configuration. Unknown names/indexes refuse `INVALID_CASE` before I/O; overlapping run refuses `CHILD_BUSY`; cleanup while owned resources remain refuses `CLEANUP_UNCONFIRMED`. CLI accepts no user-provided invocation options or arbitrary command/path/capacity/env selector.

```ts
// String bridge for numeric C enums; no C pointer/metadata crosses the pipe.
type ArenaCode = 'ARENA_OK' | 'ARENA_UNAVAILABLE' | 'ARENA_INVALID_SIZE' |
  'ARENA_BAD_ALIGNMENT' | 'ARENA_SIZE_OVERFLOW' | 'ARENA_EXHAUSTED' |
  'ARENA_SEALED' | 'ARENA_CORRUPT' | 'ARENA_LEAK' |
  'ARENA_CLEANUP_UNCONFIRMED' | 'ARENA_INJECTED_FAILURE';
type ArenaStats = {
  mapped_bytes: number; live_blocks: number; live_requested_bytes: number;
  live_span_bytes: number; free_span_bytes: number; peak_live_span_bytes: number;
  allocation_attempts: number; denied_attempts: number;
};
type CaseReceipt = {
  version: 1; case: CaseName; prototypeOnly: true;
  scope: 'allocator_synthetic_only';
  code: ArenaCode | 'WALL_TIMEOUT' | 'OUTPUT_LIMIT' | 'INVALID_FRAME' |
        'CHILD_FAILED' | 'CLEANUP_UNCONFIRMED';
  stats: ArenaStats | null; payloadBytes: number | null;
  logicalCloseCode: ArenaCode | null; closeCode: ArenaCode | null;
  resizeCode: ArenaCode | null; oldDataPreserved: boolean | null;
  deadlineExpired: boolean; killRequested: boolean;
  exitObserved: boolean; exitCode: number | null; signal: string | null;
  processClosed: boolean;
  closedFds: {stdout: boolean; stderr: boolean; input3: boolean; output4: boolean};
  allCapturedFdsClosed: boolean;
  outputBytes: number; outputChecksum: number | null; frameCount: number;
  sourceSha256: string; binarySha256: string;
};
```

Unused case-specific fields are NULL, not silently missing or arbitrary extras. ArenaCode uses fixed names from the spec, translated from numeric child codes; signal is a fixed Node signal allowlist or NULL, never error prose. A negative logical case can pass a test while its receipt preserves `ARENA_LEAK`/failure; physical exit does not overwrite that result. This is not an allocator-closure or production authorization receipt. Pure latch/schema test ports may be internal exports, explicitly not physical proof producers. Actual cleanup fields derive only from captured spawn/stream closures, not caller JSON.

Child diagnostic wire is newline JSON with exactly `{v:1, caseId:<fixed numeric catalog ID>, event:<enum>, values:<integer array>}`. No nested objects/strings/extra fields. Event schemas:1 allocation `[site,attempt,code,requested,chargedSpan,liveSpan,peakSpan]`;2 stats `[mapped,liveBlocks,requested,liveSpan,freeSpan,peakSpan,attempts,denied]`;3 check `[checkId,0or1]`;4 close `[logicalCloseCode,liveBlocks,liveBytes,returnedCloseCode]`;5 final `[code,outputBytes,checksum32]`;6 late-control-ready `[1]`. Numeric codes follow the header enum order and a fixed check/site table. Reject mismatched catalog ID, repeated final, unknown event/field count and unsafe integers before using facts. Invalid/unrepresentable size tests emit requested=-1 plus their overflow code, never a lossy SIZE_MAX JSON number. Parent validates partition/output checksums independently and derives the effective failure without erasing an earlier logical close failure. Stats are snapshots before unmap, not claims about post-exit RSS/mappings.

FD contract: fd0 ignored; fd1 bounded numeric diagnostic frames; fd2 bounded fixed-code diagnostics; fd3 parent-provided synthetic input pipe (0 or32768 fixed bytes per case); fd4 synthetic output pipe (0 or32768 bytes normally,65537 only in rejection control). Numbers/descriptors are fixed at trusted construction, not passed paths/methods. All actual input/output copy buffers come from the arena. Parent never sends image bytes, credentials or filenames. It ends fd3, consumes EPIPE/errors and waits actual close; `.end()`/write callback alone is not close proof. Expected pre-input failure variants send0 bytes; unexpected EPIPE in a positive I/O case is a failure, never input-delivery proof. All child stdio3/4 and stdout/stderr plus actual exit/process close must be observed before cleanup/reuse. Partial output is held/discarded and cannot count as successful validation.

The compiler uses fixed local compiler/source files with shell:false, no inherited secret environment and private atomic0700 temporary directories; binaries/logs0600/0700 as appropriate. No manual codesign/entitlements. No arbitrary source/path arguments or externally supplied executable. Source/flags/compiler/OS/SDK and generated artifact hashes go in the new report. Build-tool lifecycle evidence is distinct from native-helper containment; report unknown descendants honestly, no process-group/other-process kill.

### Step 1 — write failing tests and capture red before implementation

- [ ] Create manual test file first, importing proposed exports dynamically so missing behavior fails assertions clearly. Keep all native tests serial; never add them to `test/*.test.mjs`/npm. Example behavioral assertions (case labels/code fields fixed by this plan):

```js
const probe = await createArenaExperiment();
const fit = await probe.runCase('exact-fit');
assert.equal(fit.code, 'ARENA_OK');
assert.equal(fit.stats.mapped_bytes, 268435456);
assert.equal(fit.payloadBytes, 268435264);
const plus = await probe.runCase('exact-plus-one');
assert.equal(plus.code, 'ARENA_EXHAUSTED');
assert.equal(plus.stats.live_blocks, 0);
const growth = await probe.runCase('realloc-peak');
assert.equal(growth.resizeCode, 'ARENA_EXHAUSTED');
assert.equal(growth.oldDataPreserved, true); // fixed-pattern native check
const pending = probe.runCase('late-child');
await assert.rejects(probe.runCase('exact-fit'), {code:'CHILD_BUSY'});
await assert.rejects(probe.cleanup(), {code:'CLEANUP_UNCONFIRMED'});
const late = await pending;
assert.equal(late.code, 'WALL_TIMEOUT');
assert.equal(late.exitObserved && late.processClosed, true);
assert.equal(late.allCapturedFdsClosed, true);
```

No forged numeric counter can satisfy physical cleanup; unit-test the event latch with kill requested but no exit, exit without fd4 close, process close before pipe close, duplicate/late events. Parent numeric parser checks byte/frame/field counts before parse and rejects unknown/noninteger fields, late facts and unexpected case IDs. Native tests must observe errors without unhandled rejections.

- [ ] Run and save exact red command/output/status privately:

```sh
node --test --test-concurrency=1 scripts/fixtures/native-image-arena.test.mjs
```

Expected: failing contract assertions before the missing implementation, not a fake passed test or dependency download. No old native/whole-repo test reruns.

### Step 2 — implement checked arena, then its fixed native matrix

- [ ] Add header/allocator/probe. Use checked integer multiply/add/round-up before deriving addresses; fixed mapping and static layout assertions. The required span algorithm is:

```text
reject zero count/size or non-power-of-two alignment outside1..64
checked payload = count * size
checked rounded = (payload + 63) & ~63
checked needed_span = 64 + rounded
find first adequate free span; refuse if none (no fallback)
split only if remainder >=128; else charge whole span
commit ownership/counters only after checks; partition invariant remains exact
```

Allocation attempts/injected failure counters are not permission to mutate live ownership. Validate/coalesce offsets without C relational comparisons on foreign pointers. Block walk is bounded by arena geometry and strictly advancing valid spans; detect cycles/corruption, never follow arbitrary metadata indefinitely. No VLA/alloca/input recursion. All eight fixed transcript buffers and allocator metadata are inside the mapping; no test-only heap escape disguised as a successful allocator.

- [ ] Implement each fixed case with literal independent expectations; no expectations computed using the allocator under test:

| Case / check | Required result |
| --- | --- |
| `exact-fit`, `exact-plus-one` | payload268435264 fits with prefix128+header64; payload268435265 refuses; asking268435456 payload also refuses; free/close returns empty partition |
| `alignment` | One-byte alloc/free for each valid1..64 power succeeds with pointer-mod-alignment native boolean;0/3/128 refuse; no pointer values emitted; rounding padding charged (7 attempts) |
| `overflow-zero` | SIZE_MAX multiplication/add/round-up and zero count/size refuse, live partition/data unchanged |
| `fragmentation` | Allocate A/B/C each67108864 payload then D67108480 (fills arena with headers); free B,D;100MiB request refuses despite aggregate free capacity; free C coalesces and100MiB retry succeeds; no other mapping |
| `realloc-peak` | Old100MiB filled with fixed pattern, grow180MiB refuses because old+new cannot coexist; whole old data checksum and live spans preserved; after explicit old free180MiB alone fits |
| `realloc-success` |8MiB->16MiB grows with both spans charged in peak; old prefix preserved, old freed only after copy; shrink to4MiB retains16MiB physical span; free then realloc(NULL,32768) follows alloc; zero resize preserves old (3 attempts) |
| `calloc-reuse` | calloc32x16 zeros data; allocate A4096/B8192/C4096; free B then A, allocate12288 at A's old address while C remains live; free all/coalesce; no stale-content promise for ordinary alloc (5 attempts) |
| `invalid-free-interior`, `invalid-free-foreign`, `invalid-free-double` | Separate children, each allocates64 once; NULL no-op; respective interior/foreign/double-free fences with ARENA_CORRUPT; no dereference-before-range check or continue-as-healthy |
| `leak-close` | Nonzero live snapshot gives ARENA_LEAK even if actual unmap succeeds; no reset clears evidence; failed/unconfirmed unmap preserves sealed handle and refuses further work |
| `io-transcript` | fd3 copy and fd4 generation allocated within arena; bounded actual fd closes and exact expected output checksum/length, final live0 |
| `map-refused`, `unmap-refused`, `late-child`, `oversize-output`, `invalid-frame` | Fixed failures; no fallback/ready claim; parent holds references until all physical events; late child holds one64-byte allocation; output control uses one65536-byte arena buffer plus repeats one byte (total65537); invalid-frame emits unknown event; map/unmap cases allocate no payload |

Control sizes/modes are compile-time/source-defined, not sizes parsed from input or a model. Valid-attempt counts K are fixed: exact-fit1, exact-plus-one2 (the +1 and full-capacity payload requests), alignment7, overflow-zero0, fragmentation6, realloc-peak3, realloc-success3, calloc-reuse5, each invalid-free1, leak-close1, io-transcript8, map/unmap-refused0, late-child1, oversize-output1, invalid-frame0. Count injection only after size/alignment/overflow validation and before a free-span/exhaustion decision; invalid arithmetic is not a valid allocation site. No case exceeds8. Only exact-fit marker writes need touch the edges; report this as accounting/range testing, not physical resident availability or exhaustive coverage. The realloc-preservation test touches/checks its bounded100MiB old region; no simultaneous out-of-arena new copy. Never allocate maliciously/unboundedly to test failure.

### Step 3 — deterministic failure injection at every allocation

- [ ] Compile test variants with `ARENA_TEST=1`, `ARENA_FAIL_ALLOCATION=N` (N0 disables), and separate `ARENA_FAIL_MAP=1` / `ARENA_FAIL_UNMAP=1` cases. No runtime env/IPC option or production injection surface. One shared injection point covers alloc/calloc and realloc's new allocation before mutation.
- [ ] Fixed `io-transcript` attempts in order:1 input copy32768;2 calloc64x16;3 codec-like8192;4 pixel-like65536;5 rotate-like65536;6 grow attempt for3 to16384;7 encoder-like16384;8 output copy32768. These are synthetic labels, not libpng/JPEG execution. For each N1..8 refuse at exactly that attempt, release only actually acquired blocks, preserve old realloc data when N6 fails, and require final logical live0 or explicit leak/corrupt failure. Failing initial mapping must not try malloc or another map.
- [ ] Apply the same compile-time injection to each allocation attempt in every other fixed case (at most8 per transcript; overflow-only cases have no valid allocation site). Stop a scenario at its injected failure and verify owned cleanup, not later happy-path assumptions. Bound total child cases to128; if instrumentation exceeds this, stop/report rather than create an unbounded fault sweep. Include allocation site/attempt as fixed numeric evidence. This tests the synthetic sites only; it does not prove closure of unlinked codec code.

### Step 4 — implement manual supervision and real cleanup controls

- [ ] Fixed compiler/files, exact new-case enum, at most one owned child/no queue. Write synthetic input from a bounded parent buffer; all helper copies are arena-charged. Bound fd1/2/4 independently before retention/parsing; max64 numeric frames/512bytes and fixed schema. No child-controlled command/import/path, raw error text, inherited secrets or image input.
- [ ] Fence on5000ms monotonic deadline or any protocol/output error before accepting later facts. Request SIGKILL only on the captured ChildProcess object. Wait actual exit AND stdout/stderr/input3/output4/ChildProcess close even if kill returns true, promise rejects or timeout fired. Consume stream/error/close races and rejections, refuse cleanup/new child while unresolved; no `finally` deletion based on elapsed time. A held-fd pure event test is labelled model-only; actual native tests must capture actual OS/Node events.
- [ ] Add a fixed6s late sleeper with arena held and no meaningful work; parent must reject at5s and retain until actual exit/fd closure. Do not spin unbounded CPU or claim configured CPU5 is exhaustion proof. Fixed oversized output and malformed-frame cases cannot become successful output even if child naturally exits0 before kill. Compile-time unmap failure is a negative logical result; actual child exit can dispose resources but does not turn it into leak-free success.

### Step 5 — green, report and stop for review

- [ ] Re-run the exact manual test command; then run the fixed manual matrix:

```sh
node --test --test-concurrency=1 scripts/fixtures/native-image-arena.test.mjs
node scripts/qualify-native-image-arena.mjs
node --check scripts/qualify-native-image-arena.mjs
node --check scripts/fixtures/native-image-arena.test.mjs
git diff --check
```

These are proposed future commands, not runs performed by this docs revision. Save red/green exit statuses, exact test/case counts, expected negative codes, ignored late facts, fd/exit observations, operation/peak accounting, allocator/source/compiler/binary hashes and fixed baseline observations in the new report. Separate synthetic allocator success from unknown baseline, native corruption and codec closure. No `npm test`, plugin build, existing AS rerun, dependency install or deployment. Report unsupported/refused cases honestly; no false all-green boundary claim because the expected negative test passed.

- [ ] Self-review source for malloc/calloc/realloc/strdup/map/file allocation routes outside the single arena acquisition, persistent counters outside arena, backing files, unchecked rounding or old-before-new realloc release. A simple symbol/text scan is only a clue; inspect reachable source/init/cleanup paths and document exclusions. It cannot audit libraries not linked yet.
- [ ] Commit only this task's new files as `experiment: exercise bounded native image arena without codecs`; report counts/SHA/limits and stop. Root independently reviews before any codec audit/implementation assignment; do not continue the foundation/A2 live paths.

## Later gates — deliberately not implementation tasks in this plan

1. Root reviews synthetic result and baseline boundary; no whole-process cap or corruption sandbox inferred. Baseline inventory includes startup/runtime/stack/call-depth and unaccounted lazy allocations, not a guessed fixed RSS number.
2. A separately assigned source audit selects immutable commits/hashes/build options for libpng/zlib/libjpeg-turbo, verifies all creation/init/deferred/error/cleanup allocations and JPEG system memory backend, and reviews advisories. Callback availability or `max_memory_to_use` is not proof; backing-store and default/system allocators must be absent/rejected in the actual configuration. No library is downloaded/installed/linked by Task1.
3. Only an independently reviewed real codec assignment adds complete frame decode/reencode, truncate/trailing/APNG/multiframe rejection, orientation and metadata stripping, transform/realloc peaks and all output budgets. Synthetic checksums/buffers and fake foundation metadata do not establish any of those properties. Real decoder remains unavailable until these gates, baseline and hostile-byte validation are reviewed. No new mandatory OS-sandbox/cloud/permissions demand is invented to hide the residual native-code risk.
