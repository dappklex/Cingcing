# Shared native image arena v1 — synthetic qualification, 2026-11-15

Status: implementation evidence **pending root independent review**, not a production or codec capability. Source-only canonical prerequisite from the [approved plan](../plans/2026-11-15-shared-native-image-arena-v1.md). No PNG/JPEG, upstream library build, image, callback closure or feature activation. `prototypeOnly=true`, `codecQualified=false` and `baselineQualified=false` are unconditional.

## Scope, provenance and API

Normal merge rootad4e794 completed as932a781, preserving history; the sole add/add conflict was the plan's approval-status line, resolved to the reviewed root text. This change creates exactly six files:

- [native/image/arena-v1.h](../../../native/image/arena-v1.h)
- [native/image/arena-v1.c](../../../native/image/arena-v1.c)
- [scripts/fixtures/arena-v1-probe.c](../../../scripts/fixtures/arena-v1-probe.c)
- [scripts/qualify-arena-v1.mjs](../../../scripts/qualify-arena-v1.mjs)
- [scripts/fixtures/arena-v1.test.mjs](../../../scripts/fixtures/arena-v1.test.mjs)
- This report.

The h/c derive from repository source commit454d55ecd6ead2de273775980cf044eca0e363fa, reviewed through root4b25193bccc10330d522a015d0446c67a8ff51e1. Both include the original source hash, repository MIT notice/Copyright(c)2026 Cingcing contributors. [LICENSE](../../../LICENSE) SHA256 is85d6442bed7b5cbb6a21c2d334d44c96eb275c81d1eeb548048da069caf17b78. No third-party allocator source or installation.

The C diff is only notice/include name, sizeof(ArenaStats)==64 assertion, attempt admission/inspect64→ARENA_ATTEMPT_LIMIT4096, recomputed live<=ARENA_LIVE_BLOCK_LIMIT1024 and in-budget live admission/denied increment. Header adds non-overridable4096/1024 constants and its own guard. Original seven function types, ArenaCode ordinals0..10, eight uint64 stats, MAGIC, prefix128/header64/alignment64,268435456-byte mapping, first-fit/split/coalesce/calloc/realloc/close algorithms remain. No new persistent fields, history heap/list, fallback, grow/reset, alternate capacity or codec copy. Real void\* receivers precede typed views; no typed\*\* casts.

Old64-attempt pins remain unchanged:
`a51c4debd0df06365d69c5c2178df320e78a5eb1c90202083e317d5d4a8213a0` /
`28335b2dfb7761a16929febae6cb51549f2bc6e76898ebaf721ca0789e3fa112`.
Old arena/stack/AS sources/controllers/tests/reports were neither edited nor executed. The baseline red compiled the NEW derivative path with copied64 logic, never the old .c or old controller. No src/runtime/main/WS/package/build/current-state/profile/deploy change or guard run.

Manual exports are only frozen ARENA_V1_CASES and createArenaV1Qualification(), no options; returned runCase(name),saveReport(),cleanup() are frozen. saveReport writes private bounded evidence and returns a frozen report. Invalid catalog name→INVALID_CASE, concurrent→CHILD_BUSY, closed→EXPERIMENT_CLOSED; synchronous reservation limits64 admitted cases before spawn. No queue/arbitrary command/path/flags/env/hash/cap selector. Private test exports exist only in temporary copies. No production authority/capability route.

## Measured counter and memory semantics

Valid arithmetic/alignment/nonzero sizes precede attempt consumption. Valid call4097 returns EXHAUSTED with all eight stats, including denied, unchanged at4096. In budget, live1025 refusal consumes attempt+denied but changes no current object/data/live-byte/peak state or poison flag. Admission and inspection use matching caps. Free never resets; shrink/same-size retain physical spans without consuming an attempt even at4096. Zero/overflow after exhaustion still yield original INVALID_SIZE/SIZE_OVERFLOW without changing counters.

The8192-byte pointer table itself is charged: span8256, one block/attempt. Its1023 one-byte objects yield live1024/requested9215/span139200. Refusal yields attempts1025/denied1, retains objects; final cleanup live0. Grow64→128 at full live refuses with old pointer/data intact. Explicitly free another block, then grow while old remains charged: attempts1026, final live1023/span139136, peak139264. These are deliberate fixed fixture continuations, not codec retry behavior.

Exact payload268435264 fits after128+64 overhead; +1 refuses. Large controls touch edge/sentinel bytes, not every page or full residency. The unsplittable64-byte tail is charged. Fragmentation refuses167772224 span despite aggregate201326272 free, then coalescing after an explicit middle free permits it. Grow64→128 peaks320. Old span134217664 plus new134217728 exceeds available268435328 by64 and refuses, although final new alone fits. All pointer tables/work data are inside the arena and count toward both limits.

Fixed scalar handles/counters/check bitmask,64-byte ArenaStats ABI snapshots and scalar number formatting remain control scaffold outside the pool, not hidden working buffers or qualified baseline. No VLA/alloca/recursion/stdio/custom pthread stack/codec. The trusted C API does not enforce process-wide one-open or concurrent mutation safety: this fixed program opens one Arena per child (map-refusal none, open(NULL) none). Future helper call-graph/owner closure is separate.

## Final fixed native catalog

Final standalone exit0,26/26 code/check matches,0 skips/substitutes. Every native receipt observed exit + ChildProcess close + stdout/stderr/input3/output4 close and fd4 actual bytes0. Negative controls stay negative despite healthy process disposal. Stats are final pre-close snapshots, not RSS.

|   # | Case                      | Result                    | Attempts / denied | Live blocks | Peak span | Logical / returned close             | Wall ms |
| --: | ------------------------- | ------------------------- | ----------------- | ----------: | --------: | ------------------------------------ | ------: |
|   1 | attempt-65                | ARENA_OK                  | 65 / 0            |           0 |       128 | ARENA_OK / ARENA_OK                  |     397 |
|   2 | attempt-4096-4097         | ARENA_EXHAUSTED           | 4096 / 0          |           0 |       128 | ARENA_OK / ARENA_OK                  |     394 |
|   3 | live-1024-1025            | ARENA_EXHAUSTED           | 1025 / 1          |           0 |    139200 | ARENA_OK / ARENA_OK                  |     402 |
|   4 | free-one-live-retry       | ARENA_EXHAUSTED           | 1026 / 1          |           0 |    139200 | ARENA_OK / ARENA_OK                  |     402 |
|   5 | live-grow-denial-retry    | ARENA_EXHAUSTED           | 1026 / 1          |           0 |    139264 | ARENA_OK / ARENA_OK                  |     474 |
|   6 | invalid-no-attempt        | ARENA_INVALID_SIZE        | 0 / 0             |           0 |         0 | ARENA_OK / ARENA_OK                  |     559 |
|   7 | exhausted-shrink-free     | ARENA_EXHAUSTED           | 4096 / 0          |           0 |       320 | ARENA_OK / ARENA_OK                  |     396 |
|   8 | exact-payload             | ARENA_OK                  | 1 / 0             |           0 | 268435328 | ARENA_OK / ARENA_OK                  |     400 |
|   9 | payload-plus-one          | ARENA_EXHAUSTED           | 1 / 1             |           0 |         0 | ARENA_OK / ARENA_OK                  |     471 |
|  10 | calloc-zero-and-clear     | ARENA_INVALID_SIZE        | 1 / 0             |           0 |       128 | ARENA_OK / ARENA_OK                  |     471 |
|  11 | null-contract             | ARENA_INVALID_SIZE        | 0 / 0             |           0 |         0 | ARENA_OK / ARENA_OK                  |     395 |
|  12 | alignment                 | ARENA_BAD_ALIGNMENT       | 7 / 0             |           0 |       128 | ARENA_OK / ARENA_OK                  |     395 |
|  13 | fragment-coalesce         | ARENA_EXHAUSTED           | 6 / 1             |           0 | 201326912 | ARENA_OK / ARENA_OK                  |     394 |
|  14 | unsplittable-tail         | ARENA_EXHAUSTED           | 2 / 1             |           0 | 268435328 | ARENA_OK / ARENA_OK                  |     466 |
|  15 | realloc-success-peak      | ARENA_OK                  | 2 / 0             |           0 |       320 | ARENA_OK / ARENA_OK                  |     396 |
|  16 | realloc-old-new-limit     | ARENA_EXHAUSTED           | 2 / 1             |           0 | 134217664 | ARENA_OK / ARENA_OK                  |     396 |
|  17 | realloc-invalid-preserves | ARENA_INVALID_SIZE        | 2 / 0             |           0 |       256 | ARENA_OK / ARENA_OK                  |     397 |
|  18 | wrong-pointer-poison      | ARENA_CORRUPT             | 1 / 0             |           1 |       128 | ARENA_CORRUPT / ARENA_CORRUPT        |     468 |
|  19 | interior-pointer-poison   | ARENA_CORRUPT             | 1 / 0             |           1 |       128 | ARENA_CORRUPT / ARENA_CORRUPT        |     395 |
|  20 | double-free-poison        | ARENA_CORRUPT             | 1 / 0             |           0 |       128 | ARENA_CORRUPT / ARENA_CORRUPT        |     397 |
|  21 | logical-leak              | ARENA_LEAK                | 1 / 0             |           1 |       128 | ARENA_LEAK / ARENA_LEAK              |     469 |
|  22 | map-refused               | ARENA_UNAVAILABLE         | none              |        none |      none | none / none                          |     469 |
|  23 | unmap-refused             | ARENA_CLEANUP_UNCONFIRMED | 0 / 0             |           0 |         0 | ARENA_OK / ARENA_CLEANUP_UNCONFIRMED |     470 |
|  24 | allocation-first-refused  | ARENA_INJECTED_FAILURE    | 1 / 1             |           0 |         0 | ARENA_OK / ARENA_OK                  |     396 |
|  25 | allocation-last-refused   | ARENA_INJECTED_FAILURE    | 4096 / 1          |           0 |       128 | ARENA_OK / ARENA_OK                  |     397 |
|  26 | realloc-new-refused       | ARENA_INJECTED_FAILURE    | 2 / 1             |           0 |       128 | ARENA_OK / ARENA_OK                  |     395 |

Map/allocation/unmap refusals are fixed compile-time injections, not observed OS exhaustion. Poison and logical leak remain CORRUPT/LEAK after owned unmap and exit. Unmap refusal retains a sealed Arena, subsequent alloc returns SEALED; child exit physically disposes process resources while the receipt remains CLEANUP_UNCONFIRMED.

## Staged red and current verification

Only new manual files were invoked:

```sh
node --test --test-concurrency=1 --test-name-pattern='attempt boundary' scripts/fixtures/arena-v1.test.mjs
node --test --test-concurrency=1 --test-name-pattern='live boundary' scripts/fixtures/arena-v1.test.mjs
node --test --test-concurrency=1 --test-name-pattern='model|nine actual|physical build|pre-directory|failed artifact' scripts/fixtures/arena-v1.test.mjs
node --test --test-concurrency=1 --test-name-pattern='model admission cap' scripts/fixtures/arena-v1.test.mjs
node --test --test-concurrency=1 --test-name-pattern='nine actual' scripts/fixtures/arena-v1.test.mjs
node --test --test-concurrency=1 scripts/fixtures/arena-v1.test.mjs
node scripts/qualify-arena-v1.mjs
node --check scripts/qualify-arena-v1.mjs
node --check scripts/fixtures/arena-v1.test.mjs
git diff --check
```

| Private evidence                                | Result / facts                                                                         | Direct captured children      |
| ----------------------------------------------- | -------------------------------------------------------------------------------------- | ----------------------------- |
| /tmp/cingcing-arena-v1-initial-red.log          | Missing behavior0/3; not capacity proof                                                | 0                             |
| /tmp/cingcing-arena-v1-attempt-baseline-red.log | Compiled red0/2 exit1: both counts64/denied0, CHECK_FAILED; actual exit/fd barriers    | 2 native +60 tools            |
| /tmp/cingcing-arena-v1-attempt-green.log        | 2/2 exit0:65 succeeds;4096 then4097 EXHAUSTED/denied0                                  | 2 native +60 tools            |
| /tmp/cingcing-arena-v1-live-red.log             | 0/1 exit1:1025 accepted, denied0, peak139328 (extra128 span)                           | 1 native +30 tools            |
| /tmp/cingcing-arena-v1-live-green.log           | 1/1 exit0:1025 refused/denied1, peak139200, no corruption                              | 1 native +30 tools            |
| /tmp/cingcing-arena-v1-controller-focused.log   | 6/6 exit0: protocol/build/artifact/source/admission controls                           | 9 Node +45 tools              |
| /tmp/cingcing-arena-v1-tool-facts-red.log       | 0/1: owned tool receipts not yet recorded                                              | 30 tools                      |
| /tmp/cingcing-arena-v1-tool-facts-green.log     | 1/1 after tool receipts/test hash recording                                            | 30 tools                      |
| /tmp/cingcing-arena-v1-full-green.log           | First full10/10,29775.03ms, before additional close-pair model                         | 26 native +9 Node +75 tools   |
| /tmp/cingcing-arena-v1-matrix.json              | Historical first catalog26/26 exit0                                                    | 26 native +30 tools           |
| /tmp/cingcing-arena-v1-close-model-red.log      | 0/1 exit1: expected EXHAUSTED hid CORRUPT close; all model frames pass receiver schema | 2 Node before assertion stops |
| /tmp/cingcing-arena-v1-full-final.log           | Close-pair correction10/10 exit0,26660.84ms,0 failures/skips/cancellations             | 26 native +9 Node +75 tools   |
| /tmp/cingcing-arena-v1-matrix-final.json        | Close-pair correction26/26 exit0, all expected codes/physical barriers                 | 26 native +30 tools           |
| /tmp/cingcing-arena-v1-header-red.log           | 0/1 exit1: foreign fixtures header shadowed canonical header and caused COMPILE_FAILED | 5 tools                       |
| /tmp/cingcing-arena-v1-full-header-final.log    | Final current-source10/10 exit0,35369.52ms,0 failures/skips/cancellations              | 26 native +9 Node +75 tools   |
| /tmp/cingcing-arena-v1-matrix-header-final.json | Final current-source26/26 exit0, all expected codes and physical barriers              | 26 native +30 tools           |

A preliminary scaffold syntax error was corrected before meaningful compiled reds and spawned no probe/tool children; it is not capacity TDD evidence. Two preliminary executions of the close model each stopped after2 Node children before the final case-ID/schema self-check; the preserved red above uses matching case2 IDs and validates every frame. Across development/acceptance:162 native probe children,42 controlled Node protocol children,605 captured tool children. These count direct ChildProcess handles, not compiler descendants or Python/shell/git static commands/all host processes. Fixed C loops replace4096 children; no simultaneous captured child per invocation.

Historical allocator observations remain actual measurements, not failed codec runs. Self-review found a protocol gap: an expected negative body could hide an unapproved corrupt close and still match. A model derives real exit/fd evidence from the same existing Node child, changing synthetic allocation frames only: expected body5 with close7/7 was wrongly accepted. Fixed exact close pairs are now18–20→7/7,21→8/8,23→0/9, other non-map cases→0/0. The additional red justified ONE fresh final full test and ONE fresh final catalog after the previous pass; native h/c/probe bytes did not change between these acceptance rounds. A second concrete include-allowlist gap was then reproduced: quote include in the probe searched fixtures before canonical -I. The private-copy admission test adds a fixed same-name #error header; old lookup failed compilation (not a capacity red). The probe now uses angle include with the sole fixed canonical -I, while canonical C includes its own neighboring pinned header. The foreign header is ignored and the issued-record/source-change checks pass. This one-line probe-source correction plus its manifest/test update justified the final full/catalog rows above; h/c candidates did not change. Both prior acceptance rounds are historical, not final-source evidence.

## Physical/controller tests and limits

Capture owns handle/pipes through exit+process close+all captured closes.5000ms monotonic work fence rejects late facts even when natural exit precedes a delayed timer; signals only its captured child. PID/kill ACK/timeout/Promise rejection is not disposal. A separate1000ms settlement observation may reject CLEANUP_UNCONFIRMED while retaining references/lease, never extending work or releasing on time. Unknown blocks next spawn/cleanup; stuck-kernel termination was not induced. Missing-event latch tests are models.

Each stdout/stderr/fd4 retains<=65536 bytes before parse; <=64 frames/512 bytes, exact numeric schema/case/ordered unique milestones/checks, final stats→close→one final last. All26 fd4 contracts are zero actual/declared bytes/checksum, including early/injected failures. Nine fixed Node programs test SEALED close, LEAK close followed by bodyOK, undeclared byte, checksum mismatch, foreign case, duplicate final,513-byte frame,5200ms late output, fd4 byte65537. Failures retain actual exit/pipe evidence and bounded output. The added denial/corrupt-close model uses one of those same exited Node children; it is not another child or native allocator evidence.

Only canonical arena-v1.c + fixed probe.c + canonical include directory compile; new and old Arena symbols are never linked together. Private literal h/c/probe hashes are checked before acquisition and source bytes after compilation. No inherited flags/env, system codec library, configure/build script, source glob, public spawn port or user-selected limit/hash. shell:false/env:{}; fixed installed compiler/SDK discovery. CLI takes no args.

Build failure has no caller cleanup handle: known-disposed failure deletes artifacts/record before lease release; pre-directory failure leaves no fake record. Unknown child/deletion rejection retains record+lease; closed/sealed never substitutes for deletion. Unexpected exceptions expose fixed codes; discarded rejection checks observe0 unhandledRejection. Folder0700/logs+JSON0600/binary0700. Successful CLI artifacts intentionally remain for review; failed builds do not accumulate abandoned directories.

Export-only private test copies use actual copied pinned sources. A fixed tiny #error probe's hash is installed ONLY into the private copy's exported Map, not the original/public module: actual compiler failure/exit/pipe closure then artifact retirement are exercised. The fixed error source never yields an executable. Missing-source copy tests pre-acquisition failure. Private copied record path→NUL induces real fs.rm rejection (not OS exhaustion), retaining lease and refusing next factory/repeated cleanup. Admission64 private-record mutation is a counter model, not64 actual children. Fixture-only deletion requires no owned child and does not reset the retained module lease. These scaffolds do not qualify production provenance/credentials.

Final manual: one shared factory executes26 native cases; another build is admission-model only (0 native); three expected first-compiler failures:30+30+3\*5=75 tools. Final standalone30 tools = SDK discovery, compiler version, OS version/build,26 compilations. Tool receipts contain actual exit/process close and their captured stdout/stderr close; no tool fd3/fd4 close is invented. Compiler-driver descendants/process-tree containment is unqualified.

## Final configuration and hashes

Tested macOS27.0 build26A428, darwin/arm64, Nodev25.2.1 executable basename node; SDK27.2, Apple clang21.0.0 (clang-2100.4.1.1). Other OS/architecture/Node/Electron VM remains unqualified; unsupported platform/tool/source is typed refusal, never another backend. This does not qualify the live plugin VM.

Fixed flags: -std=c11 -O1 -Wall -Wextra -Werror -isysroot installed Xcode SDK -I canonical native/image -DARENA_TEST=1 -DARENA_V1_PROBE_TEST=1 -DARENA_V1_PROBE_CASE=1..26. ARENA_FAIL_MAP1 only22; UNMAP1 only23; ALLOCATION1 only24,4096 only25,2 only26;0 otherwise. No capacity override. Normal cases use test profile/injection0, not production ARENA_TEST0 certification. Actual argv hashes identify fixed flags/private output paths without printing argv/paths; binaries may hash differently across link/output locations.

| Final artifact      | SHA256                                                           |
| ------------------- | ---------------------------------------------------------------- |
| arena-v1.h          | 6acc8ef5d38f3d31dedb33c4db52b3c1c601bdc2768d8a47b46dc22a6622cb3d |
| arena-v1.c          | 29ef20c0036a34afbddead4eb60102e62dff87c4d7255ad2efedd755e2f71d36 |
| arena-v1-probe.c    | f5f99f32080a4f050ead7065d98338f152cb0844790d0dff6968c22f60a310a4 |
| controller          | db1fd16d011a169a71603d32a23b33f55b0b959d538e2e03fd19fb9e8a456a93 |
| manual test         | 60f2b9f72756a4c807798e5ebdc688ebaa6957ef763b8f3d133c2fb2b5a9e25a |
| source-set manifest | d250a81fe57f5021ed7ecb982226bd495bcb36f27c1ea1c9101e70f30d55de2b |
| Node executable     | 87989003817c5347d6bad48e46897e1b6509328bb7e8295d83cb6b40af836b9c |
| compiler executable | fc5e3cbba6ad54059295cad716aacb05ace8235f5f7a6031f1d8c15d24bd6d66 |
| limits.h            | 4e09d7a2307887fe787c65e31d63747720c4d462b7ba3bf8f45e401d74f0b246 |
| sys/mman.h          | 07adbf7f11a601e6461ca508a2deca037103008600608f8dbe93a4b0887d46e9 |

Canonical h/c hashes are candidates for root review, not already-approved consumer pins. Consumers later pin BOTH reviewed values; mismatch refuses capability, never forks private PNG/JPEG source. Manifest hashes ordered name/NUL/hash entries; selected header hashes are not complete OS/runtime closure.

| Case | Executable SHA256                                                | Actual argv SHA256                                               |
| ---: | ---------------------------------------------------------------- | ---------------------------------------------------------------- |
|    1 | b9edc7ebf78ad00277daccea185562631073a8b18b6053116dc43524c075954c | c6af5b5ec3d52c184cb7fdbd8be7f26904670298ff02d10f8a69b87c32a7eab5 |
|    2 | 0610fa791c48219fd7710729c4a82f253bf97fa7ff09bb50b9d1318be53dd648 | 732ce525632f3e6d3cf0fc51b2122b09a822c8d685026b9643d1002bf9e82fdb |
|    3 | 4b8d3f8bb2e33b09af5808668a060887fefd576105b15abca178b69a44883a48 | c769197c03a3210109bb98eb09ff3d70773a246456107b39483fb746a6ea6fac |
|    4 | 2d2ea88dbcfb25db459a0b0dc2cf3e9dd952a0df9cb4b148c8c2493ca42dc046 | 229578763172b9199802f08972804b2dd3b3d98c722db75bc81e69e399d4f6d8 |
|    5 | 22dc5da7daff15993f8f898d3c850c28e61dcba0190ad8ff6c780d43eaf76fb0 | d90d591eae0541d5c17582fac37fe374630308917543954d733f651b4794979d |
|    6 | 4362f473d4962d33b120f337479eed8811bbffc61ec046dd2a5fe3bdf20fcca8 | b6577f9b6235c208a77cf7a376cfaa987eb2637c3510287df7c21ebda0e89369 |
|    7 | 1f14d04676f569b2d1d7200442dbd371aca096031fb3a21a4b82b8b7cb775f53 | 7bf2456e68312b769a864ba1a04f63c8f0bdaa49b4dff5ac4fd2a74bec52c6cc |
|    8 | 16d553f72cd95be1d8bdde9effe42a41353c1ec451099612231682dfbe16ae7d | fce23b417bd00af1d501a8bea37dd6dfd06b159363eb10ad16931ac450c917fb |
|    9 | fbd8f4d3bb356bce57109e35a328541bda29e448aa4ba5473496e89ee48d819e | dd88a5c8e252be11e72b0a367bae66cd5864d6cd8be6b3c1270d6fdcbc4e3a35 |
|   10 | c444993e71c48891643ba64048a7b262010e5f8164634dddc861b975172bea7a | b0763a3d2c139a3d51637e0a3c4eafb5cbb2dc13fb27133285b8e15be914f463 |
|   11 | b3702c40c0c4b1675472b292538ce23229d1a6bbb8bb4092ac07f34f898a5101 | f3f37e2d7722fa5491a853fce9745e8b9ae42d397f13e187980eca9fadf08738 |
|   12 | 3ba54d6b457bb3864e4d893f5ccd1e4379b6c99695b3055db2a5604b1c0f4ce2 | a52c54c89b6da6e95bb1944222a4ed7f1dbbcd804247664f905bbc6ebb7dce2f |
|   13 | a1b2524830b9a906fafd2ccdfedbed908af0c32ae29890bb6cdbe2452c10c3bf | c8c35a6d9354e45d404bb4647b2479358f1b2ec3ef28600105ce10d05b6e2aae |
|   14 | 0694413341397d7e88fa23a7934cabbe79f5d71c0e3fb76be5fc02baac5a5e12 | c5253e55ed6f2c7a8e1d5b3034e004a98155344ab4c15863747a87d9fef8d48d |
|   15 | 861e0b5e90ef85c7b723d8a1980fbdf7701e87ef4612d1346c3b65537935669e | b44d8679243be558732c4931976e3f9854a6f06eedfb5f6dbcecc3992020adf3 |
|   16 | 06f6cedb2c8a146490bf441f88484638090e32e8b31918e5968f623c557b9f03 | f02dfc97ce5e55f885eb90177a7126c9ddf40722ccd055ea9ab32ee3f9f5910d |
|   17 | 1d2289c916d32cbf7d1b529d79ca4128bb451aa99d6b5a0d0ea320536e077b3e | 132dd59eaf28578f7cfe6906ade8707ac564b7313a5b2960e24eaa972082b2c3 |
|   18 | 1dc197553668607b41896aaf5d4ef5b1d6ef7cdb10d83e3b1d89780257556582 | 410cc7e5bdb5e6fb385b39f819d10ab104db8b6cdd46579e3b62a59804d06339 |
|   19 | 5690c0e63f044ff309138bdc32a6b393d2ce97bf4164dadcffa0ae5b123a34a8 | a6a1a95c1d3845801b4ba548927589c0aad96dd34eb1a49d98ee9c296cd8a0b7 |
|   20 | a73025b78381386a03bc84dfdb941e3c771ca11287dedf84f215bb79c1b128e8 | 9667adb53385efcf57cc681a32dc67aca6a3c890d332cc28ea762697d1dbe9d4 |
|   21 | 548b35388b61f11b171ee749c331b0c6678a23a919e6cb98e7b08f10a93e50cd | c35d3672ebaedf8ff45f5a2292591bbf9dfd8735bd6e3a59e54d5620f89f2a44 |
|   22 | ebcf093c59e29c14af4ce4d5f78da8a6534ace3a5d13606fbfd5190108603e9e | e41654dffe30db3aa9c4e5e6d12f60ffe70bf017d2bf0db9dcbdf3b2d7dd44bf |
|   23 | 87fff014dfb56041ea72ca859850c6f8ffe3141d1cac208b9c7557318961fa2b | 05ce1e289799f9abd45c9f126dcd4893a871292fe7118031cd90f467b0546d0a |
|   24 | 79e72934502b0ed1d7daa7bdfa31b905dfd05f619cc278c29668189467d82719 | 2f0d454ef61d69cac0d7fa2284893a27ba5917f05d862f774fb812c1bd56e3b5 |
|   25 | 2100ce148ea1aa08a32619df49e7cdc7a197c447881bb4a5340cbc9a35c59b7b | 880a254a21a6f8645b608ed106f0e2c27cd05a402ae16f3a26af299f0f47e889 |
|   26 | c1526e29a3e3bc4c5deb41de9428b0f7d6d310f0f7be4d6e0c3c6e31f660975d | 49317a0c58a912251e8b51a7706dbc0e120dadfa3347e358d769ae267834c623 |

Final artifactId: `cingcing-arena-v1-444cuA`, with private logs/binaries/receipt.json retained. `/tmp/cingcing-arena-v1-manual-receipt.json` holds final full-test evidence before explicit successful artifact cleanup. Final full/catalog controller/test hashes agree. Historical first-catalog controller hash `4f669587d14217288c7a4b86db0664a70530f17bb6f7a66abd99fcb36ec79f09` is not final source identity.

## Review stop and non-claims

Only selected allocator/counter/layout and direct-child disposal mechanics on this exact route are established. One Arena is not all process VM/RSS or baseline+256; large cases touch selected bytes only. Parent/compiler/libSystem/loader/TLS/default stacks/lazy allocations and ABI control are outside the arena and unaudited. No native OOB/UAF/syscall sandbox, malicious-pointer security boundary, CPU exhaustion bound, concurrency or descendant containment. No baseline size/codec closure certification.

No old AS/arena/stack or guard run, fullrepo suite, plugin build, dependency/image/live SDK/API/model/credential/current-data/profile/deployment; installed Apple SDK/compiler use above is local and explicit. Root independently reviews these six exact files/hashes before accepting the canonical module. PNG/JPEG bridges, framing/EXIF/palette/entropy/decode/encode tests and execution-domain/baseline closure are separate assignments; no automatic follow-on.

## Scoped JS controller review correction — current evidence

The sections/tables/JSON above remain valid historical58a9eca observations. Root independently reviewed the allocator/header/probe clean; this correction changes ONLY controller, manual test and this report. Canonical h/c/probe bytes, API, layout,4096/1024,26 C cases and all old experiments/codecs/production remain unchanged. Current source identity and evidence are below; root rereview still precedes canonical acceptance.

**Finding1 / literal return contracts.** Receipt previously checked milestone schema/IDs/monotonic counters but ignored actualCode(values[1]). Two actual bounded Node programs reproduce the original case1: code0/checks true/finalOK is the positive control; code5/checks true/finalOK was incorrectly ARENA_OK/checksMatched. New receipt uses a private frozen literal ordered code array for EACH of26 fixed cases, chosen from the reviewed probe/API contract, never from received code/check booleans. Body/close/negative facts are still retained; contradictions become INVALID_FRAME, not healed by later checks/exit.

Representative contracts: case1[0]; case2[0,5]; live3[0,5]; live-free/grow4/5[0,5,0]; invalid6[2,2,4,4,4]; exhausted7[0,5,2,4,2,4,5]; calloc10[2,2,0]; null-contract11[2,2,1]; invalid-resize17[2,4,3,2,0]; poison18–20[7]; first-injection24[10]; last-injection25[0,10,5]; grow-injection26[10].21–23 have none. Live first0 is a known-healthy snapshot marker; case11 last1 is actual arena_open(NULL) UNAVAILABLE even though arena_stats of the existing arena is OK0. These meanings must not be conflated. All26 actual native transcripts match; original critical4096/4097 and live1024/1025 literal stats tests remain intact.

Additional model counterexamples for2/11/24/25 use the same actual exited Node positive-control handle's physical fields, replacing only synthetic allocation frames: omitted budget denial, mistaken stats-return0 instead of open-return1, hidden injected failure and reordered injection/budget codes. Their independently literal valid milestone snapshots/code vectors are accepted as their expected negative bodies; wrong-code counterparts refuse. This is protocol validation, not Node allocation/physical fields fabricated as native allocator proof or a second allocator simulation.

**Finding2 / same trusted manifest across awaits.** Build now takes one original per-build private trustedHashes snapshot before initial checks. Recaptured bytes after the four awaited discovery tools MUST match that same snapshot before any compile; postcompile bytes MUST also match it, never the newly observed baseline alone. No public hash override/repair/fallback. The private bad-compile fixture's pre-existing test-only allowlist customization occurs before its build starts and is not a production surface.

The new deterministic source-drift fixture changes ONLY its owned temporary probe copy by a fixed persistent comment. An export-only test extension wraps the unchanged capture function in that private copy: it pauses the first SDK discovery result AFTER actual tool exit/process/stdout/stderr close, before build resumes discovery. The source edit completes while no child is owned, then the barrier resumes. Old code accepted a factory and compiled26 variants; the red fixture explicitly cleaned that known-disposed accepted test artifact before failing. New code returns SOURCE_MISMATCH after exactly4 physically closed discovery tools, zero compile labels/binaries, metadata still null, artifacts/record removed before lease release. The fixture operator restores its own original bytes (never changes the manifest); a new factory then builds with30 closed tools and cleans normally. It does not modify canonical worktree C/h/probe or any other worktree.

The artificial barrier is test-copy-only and bounded; it grants no production scheduling/override API. Existing physical-unknown and deletion-failure retain/refuse behavior is unchanged and still covered by the full regressions. **Hash checks are fingerprint observations, not an atomic source snapshot or proof against malicious concurrent edit-and-restore/ABA changes**; no broader architecture/host-tamper claim follows.

### Fresh scoped red/green and current acceptance

```sh
node --test --test-concurrency=1 --test-name-pattern='milestone actual|persistent private' scripts/fixtures/arena-v1.test.mjs
node --test --test-concurrency=1 scripts/fixtures/arena-v1.test.mjs
node scripts/qualify-arena-v1.mjs
node --check scripts/qualify-arena-v1.mjs
node --check scripts/fixtures/arena-v1.test.mjs
git diff --check
```

| Private evidence                                     | Result                                                                                                             | Direct captured children      |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ----------------------------- |
| /tmp/cingcing-arena-v1-review-red.log                | Meaningful0/7 exit1: original milestone and four code models misaccepted; persistent discovery edit issued factory | 2 Node +30 tools,0 native     |
| /tmp/cingcing-arena-v1-review-green.log              | 7/7 exit0,5260.48ms; drift refuses before compile, then restored private original builds normally                  | 2 Node +34 tools,0 native     |
| /tmp/cingcing-arena-v1-review-full.log               | 17/17 exit0,35380.92ms,0 failures/skips/cancellations;12 parent tests+5 milestone subtests                         | 26 native +11 Node +109 tools |
| /tmp/cingcing-arena-v1-controller-review-matrix.json | 26/26 expected case/code/check matches, exit0, all physical barriers;30 closed tools                               | 26 native +30 tools           |

This scoped dispatch totals52 native,15 Node protocol and203 captured tool children; models add no children. A preliminary private fixture string-quoting syntax error was corrected before the meaningful red and spawned no controlled children; it is not behavioral red evidence. One targeted red/green pair, ONE current full manual test and ONE current catalog were run after the two corrections, without old matrices/guards/fullrepo/plugin build. Tool counts are direct captured handles, not all driver descendants/host processes. Full-test109 = original75 + source-drift refusal4 + next-factory30. Native26+Node11=37 protocol/native cases in that manual invocation, below64; serial captures remain enforced.

Old /tmp/cingcing-arena-v1-matrix-header-final.json and /tmp/cingcing-arena-v1-manual-receipt.json are preserved untouched. New full-test evidence is /tmp/cingcing-arena-v1-manual-review-receipt.json, before its successful explicit artifact cleanup. New catalog artifacts remain private under the artifactId below. No historical table/code/hash was replaced or relabelled as codec failure.

### Current fixed source/artifact identity

Host/Node/compiler/SDK and fixed flags match the prior tested route. Current h/c/probe hashes below match58a9eca exactly; controller/test are the changed producer/verifier pair. These are evidence hashes awaiting root review, not enabled codec or production pins.

| Current artifact    | SHA256                                                           |
| ------------------- | ---------------------------------------------------------------- |
| arena-v1.h          | 6acc8ef5d38f3d31dedb33c4db52b3c1c601bdc2768d8a47b46dc22a6622cb3d |
| arena-v1.c          | 29ef20c0036a34afbddead4eb60102e62dff87c4d7255ad2efedd755e2f71d36 |
| arena-v1-probe.c    | f5f99f32080a4f050ead7065d98338f152cb0844790d0dff6968c22f60a310a4 |
| controller          | f6c7779d0cd5bf7e805887e67e3e97b54d5d44ee1fe6301910fe638791df002d |
| manual test         | a146c7653e549c680bed28ad49916a6e5e8c79b6fa41d1e8ca95c4693a9f3825 |
| source-set manifest | d250a81fe57f5021ed7ecb982226bd495bcb36f27c1ea1c9101e70f30d55de2b |

| Current case | Executable SHA256                                                | Actual argv SHA256                                               |
| -----------: | ---------------------------------------------------------------- | ---------------------------------------------------------------- |
|            1 | b9edc7ebf78ad00277daccea185562631073a8b18b6053116dc43524c075954c | 8d6d7375d4b4c389f85d52df405c493e0d9b034a7b052b211fe4bd86db528f4c |
|            2 | 0610fa791c48219fd7710729c4a82f253bf97fa7ff09bb50b9d1318be53dd648 | a6f0e9532760846fd32aada502823bc6d1423d2468064d077317832344bafbb3 |
|            3 | 4b8d3f8bb2e33b09af5808668a060887fefd576105b15abca178b69a44883a48 | f02378991b91624d01dd3f3d807e663deef780d848d99c219633638fe40dc95c |
|            4 | 2d2ea88dbcfb25db459a0b0dc2cf3e9dd952a0df9cb4b148c8c2493ca42dc046 | 231815afe0559fd71aa51dc4b5b4e80bf28cded8d7c7bdc19f50ff3d21c82602 |
|            5 | 22dc5da7daff15993f8f898d3c850c28e61dcba0190ad8ff6c780d43eaf76fb0 | e0bd7b63f66463e037585d151f0b8915ac6fc9414ac306e382caf2e7a668656c |
|            6 | 4362f473d4962d33b120f337479eed8811bbffc61ec046dd2a5fe3bdf20fcca8 | 310e4062154645e8c6de9e58e78139dc7686a87f63ed1704dee5cdc542d02b45 |
|            7 | 1f14d04676f569b2d1d7200442dbd371aca096031fb3a21a4b82b8b7cb775f53 | 576f0812a3c4b7015e58e0c939e78453940881e553e8e789d5f71230ed17c694 |
|            8 | 16d553f72cd95be1d8bdde9effe42a41353c1ec451099612231682dfbe16ae7d | 35e8caf7d5db9f011995757a630bc329ea6981b62bee00615662ae29768a2b00 |
|            9 | fbd8f4d3bb356bce57109e35a328541bda29e448aa4ba5473496e89ee48d819e | dd13bc0a7be3e3f124c0311e340558d77c0d3145eee561461dba36f8f4d8c41a |
|           10 | c444993e71c48891643ba64048a7b262010e5f8164634dddc861b975172bea7a | d1eea4537a8fa21fa69c9703fb9baee6f2d8a23c91fd65f186a877242a22f442 |
|           11 | b3702c40c0c4b1675472b292538ce23229d1a6bbb8bb4092ac07f34f898a5101 | 30aec3fe17d0ddf9a61e146a1cd33011eea275a29eda2ed621718d9edc244277 |
|           12 | 3ba54d6b457bb3864e4d893f5ccd1e4379b6c99695b3055db2a5604b1c0f4ce2 | 924679dee6a815540fafbda0f5cf6e4fc7d202e0d4297afc637d893adb1786be |
|           13 | a1b2524830b9a906fafd2ccdfedbed908af0c32ae29890bb6cdbe2452c10c3bf | abb7b70b245ea0b805802a69afdfea41cfc3448e272226f86796c98b58ac3c91 |
|           14 | 0694413341397d7e88fa23a7934cabbe79f5d71c0e3fb76be5fc02baac5a5e12 | d0a6906a1df475fee9ec32be89601e61cfe2b65239eed440d305b6a8a0413dc4 |
|           15 | 861e0b5e90ef85c7b723d8a1980fbdf7701e87ef4612d1346c3b65537935669e | f13287854df2a21ea350d9d6f2814734eef8c2663c9d047fe8bb66ac627d5e09 |
|           16 | 06f6cedb2c8a146490bf441f88484638090e32e8b31918e5968f623c557b9f03 | e10e437b2fd919ae840a7f8afa504a3982a2166215e1cfb9f55c8926f25172e4 |
|           17 | 1d2289c916d32cbf7d1b529d79ca4128bb451aa99d6b5a0d0ea320536e077b3e | 55f833530a950a6e46b11b8834236f0cdc2b31a62b43081dec0be8b4772fa4f5 |
|           18 | 1dc197553668607b41896aaf5d4ef5b1d6ef7cdb10d83e3b1d89780257556582 | 27b9d9ff3f55654b9386bbf5c0eec2ca87271ee02d72359e3488a5e116034023 |
|           19 | 5690c0e63f044ff309138bdc32a6b393d2ce97bf4164dadcffa0ae5b123a34a8 | 141bdb65b58a7dc54390534fc4f63f1d0f6e8e8597ed3b698dccd18ac611d11b |
|           20 | a73025b78381386a03bc84dfdb941e3c771ca11287dedf84f215bb79c1b128e8 | 16da4cff63031400aae72a6289a9cb162cb3a7145d5219ae1363041328f560a9 |
|           21 | 548b35388b61f11b171ee749c331b0c6678a23a919e6cb98e7b08f10a93e50cd | 5ba64879655f1db7f0a710c0114b739a334a27fdde6e36d9db45a932c2f24edc |
|           22 | ebcf093c59e29c14af4ce4d5f78da8a6534ace3a5d13606fbfd5190108603e9e | 9ca98b912c133b3fbaa8055df77214b68bdb575839dadad81454df5f51335257 |
|           23 | 87fff014dfb56041ea72ca859850c6f8ffe3141d1cac208b9c7557318961fa2b | 62f64e2ae2416234a3c2e761d3d785f9efd167e5e05d8aa1dcc25ea059e932cb |
|           24 | 79e72934502b0ed1d7daa7bdfa31b905dfd05f619cc278c29668189467d82719 | c13d6f9a4e0bb085b21db2390b0ed7133c28e6cf8b1e1de5506c8bfa71a8d689 |
|           25 | 2100ce148ea1aa08a32619df49e7cdc7a197c447881bb4a5340cbc9a35c59b7b | e1bb16617acab0a41c2e9722667b5972d20c2b1a7df57178ba4f580dce23d4fc |
|           26 | c1526e29a3e3bc4c5deb41de9428b0f7d6d310f0f7be4d6e0c3c6e31f660975d | 6802eaae5c48c0d21d2fc98d447898ed750da1941bb59096653da6c29f95c11c |

Current artifactId: `cingcing-arena-v1-4w8z7v`. Full-test and catalog controller/test identity agree; all26 receipts and30 catalog tools have actual exit/process/captured-fd close. Baseline/codec flags remain false and all prior VM/RSS/native-corruption/descendant/other-runtime limitations remain. No source activation, PNG/JPEG assignment or production operation; stop for root independent rereview.

## Root source acceptance

Root merged the implementation and controller correction as `3739da6` and `c446d93` after independent C/probe and controller reviews. The original milestone contradiction now refuses `INVALID_FRAME`; the valid control remains `ARENA_OK`. Review models accepted all26 saved valid transcripts and rejected53 individual milestone-code mutations. The same original trusted manifest is checked before discovery, before compilation and after compilation. Neither review repeated the native catalog or compiler experiment.

Root additionally ran the manual file's selected latch/schema and milestone protocol tests:7/7 passed, with only two controlled Node children and explicitly labelled models; no native/compiler/old experiment ran. Syntax, whitespace and exact h/c/probe/controller hashes match the current evidence above. These exact canonical h/c hashes are accepted for future source consumption within the allocator-only scope. Codec tasks remain separately unassigned; this acceptance establishes neither codec correctness, a fixed platform baseline, whole-process VM/RSS bounds nor native corruption containment. Historical candidate/failed-run descriptions above remain unchanged as historical evidence.
