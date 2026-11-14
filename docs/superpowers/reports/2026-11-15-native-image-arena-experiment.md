# Native image arena synthetic experiment

**Implementation complete; pending root independent review. Prototype only; real decoder remains CAPABILITY_UNAVAILABLE.** This implements only the first synthetic task of the [approved plan](../plans/2026-11-15-native-image-arena-experiment.md) and [working-memory contract](../specs/2026-11-15-native-image-memory-contract.md). It is not a codec, whole-process VM/RSS cap, native-corruption sandbox or deployment.

## Scope / provenance

Normal merge032a387 brought rootef67aca approval into the existing worktree without reset/history rewrite; only two add/add approval-status document conflicts were resolved to the reviewed root text. The experiment commit adds exactly the six assigned files. The prior [AS experiment](2026-11-15-image-resource-limit-qualification.md), its10 actual children+2 skipped exec cases, source and artifacts were left unchanged and not rerun. No Task6/main/runtime/provider/credential/image-download/codec/package/build changes, dependencies, images, SDK/API/model calls, profiles, installer/entitlement/codesign actions or deployment were performed.

## Implemented boundary

- C API is exactly arena_open/alloc/calloc/realloc/free/stats/close in native-image-arena.h. A single anonymous RW mapping is268435456 bytes. Compile-time layout assertions enforce128-byte arena control and64-byte block headers,64-byte alignment; persistent allocator state/counters and every block header/padding are inside it. No malloc/calloc/system-realloc/strdup fallback, spill file, secondary mapping or reset API exists in the allocator.
- Checked count*size, round-up and header addition precede mutation; zero/unsupported alignment/overflow refuse. Physical block traversal strictly advances through validated bounded spans. Address-ordered first-fit splits only with >=128 remainder, otherwise charges the tail; free merges adjacent spans. Foreign/interior/double-free poison the arena without dereferencing memory derived from that supplied pointer (the partition scan reads only bounded arena headers). This detects the tested API errors, not arbitrary native corruption.
- Grow realloc allocates the new span while old remains charged, copies in-arena, then frees old. Failure preserves old data and live accounting. Shrink retains its charged span. Exact single payload268435264 fits;268435265 and268435456 payload refuse because metadata is part of the cap. Total requested bytes across time is not a simultaneous memory limit; the one fixed region bounds covered live spans.
- close snapshots before unmap and seals first. Logical leak/corrupt codes survive successful unmap and actual process exit. Test-only unmap refusal preserves the sealed mapping/handle; further allocation is refused. The eventual OS child exit physically disposes process resources while the receipt still says ARENA_CLEANUP_UNCONFIRMED. Unknown exit/fd cleanup never becomes a success or frees the parent admission guard.

## Final measured matrix

Host **27.0 / 26A428 / arm64**, SDK27.2, Apple clang version 21.0.0 (clang-2100.4.1.1). Manual matrix: **59 actual native children**,18 base cases plus41 allocation-site failure cases, one captured child at a time. All59 reported actual exit, ChildProcess close and stdout/stderr/input3/output4 close before return/reuse. All matched their independently fixed expected codes; only3 case receipts are ARENA_OK, while56 expected-negative receipts retain failure codes. A passed negative test is not a healthy decoder outcome.

| Base case | Preserved code | Final logical / returned close | Peak live charged span bytes |
| --- | --- | --- | ---: |
| exact-fit | ARENA_OK | ARENA_OK / ARENA_OK | 268435328 |
| exact-plus-one | ARENA_EXHAUSTED | ARENA_OK / ARENA_OK | 0 |
| alignment | ARENA_BAD_ALIGNMENT | ARENA_OK / ARENA_OK | 128 |
| overflow-zero | ARENA_SIZE_OVERFLOW | ARENA_OK / ARENA_OK | 0 |
| fragmentation | ARENA_EXHAUSTED | ARENA_OK / ARENA_OK | 268435328 |
| realloc-peak | ARENA_EXHAUSTED | ARENA_OK / ARENA_OK | 188743744 |
| realloc-success | ARENA_INVALID_SIZE | ARENA_OK / ARENA_OK | 25165952 |
| calloc-reuse | ARENA_OK | ARENA_OK / ARENA_OK | 17152 |
| invalid-free-interior | ARENA_CORRUPT | ARENA_CORRUPT / ARENA_CORRUPT | 128 |
| invalid-free-foreign | ARENA_CORRUPT | ARENA_CORRUPT / ARENA_CORRUPT | 128 |
| invalid-free-double | ARENA_CORRUPT | ARENA_CORRUPT / ARENA_CORRUPT | 128 |
| leak-close | ARENA_LEAK | ARENA_LEAK / ARENA_LEAK | 128 |
| io-transcript | ARENA_OK | ARENA_OK / ARENA_OK | 230848 |
| map-refused | ARENA_UNAVAILABLE | not received / not received | not received |
| unmap-refused | ARENA_CLEANUP_UNCONFIRMED | ARENA_OK / ARENA_CLEANUP_UNCONFIRMED | 0 |
| late-child | WALL_TIMEOUT | not received / not received | not received |
| oversize-output | OUTPUT_LIMIT | not received / not received | not received |
| invalid-frame | INVALID_FRAME | not received / not received | not received |

Additional concrete facts:

- Fragmentation filled the exact partition with three67108864-byte payloads and a67108480-byte payload; separate B/D holes could not hold100MiB despite134217472 free span bytes. Freeing the intervening C block allowed the same request after coalescing. No backend change was made.
- A100MiB old region was filled/checked across its full data after a refused180MiB grow; only after explicit old free could180MiB fit. The successful8->16MiB grow peaked at25165952 charged bytes (both blocks), and4MiB shrink kept the16MiB span. These are logical arena accounting facts, not RSS measurements.
- Input3/output4 transcript copied32768 generated bytes entirely through arena buffers; parent and native checksum matched4177920, peak live spans230848. calloc zeroing and deterministic lowest-address non-LIFO reuse were checked. Exact-fit checks touched edge markers rather than every mapped page; no full resident/commit availability proof is claimed.
- Fixed compile-time variants N1..8 refused each reachable allocation of every bounded transcript:41 cases, with attempt counters matching selected N and logical live0 after cleanup. Map/unmap refusals are explicit test injection, not claims of observed OS exhaustion. Invalid-size/overflow requests create no valid allocation site; realloc growth shares the injection point. No runtime environment/IPC injection selector exists.
- The6s sleeper was fenced at the fixed5000ms monotonic deadline; actual SIGKILL exit and all captured fd/process closes were observed after5003ms in the correction matrix. No late result was accepted. killRequested is only an attempt, not physical-stop evidence. This is not instantaneous hard-real-time termination or CPU exhaustion proof. CPU soft/hard5s configuration/readback passed the fixed native check; core-file limit0 was configured per child.
- Output overflow attempted exactly65537 bytes through the controlled output fd; parent retained at most65536, returned OUTPUT_LIMIT and awaited physical disposal. The bad-frame control returned INVALID_FRAME even if native exit was0. Leak-close retained one64-byte live allocation in the final snapshot and ARENA_LEAK; double-free retained ARENA_CORRUPT even though live count was0. Normal child exit never overwrote either logical failure.

Counts by final code: {"ARENA_OK":3,"ARENA_EXHAUSTED":3,"ARENA_BAD_ALIGNMENT":1,"ARENA_SIZE_OVERFLOW":1,"ARENA_INVALID_SIZE":1,"ARENA_CORRUPT":3,"ARENA_LEAK":1,"ARENA_UNAVAILABLE":1,"ARENA_CLEANUP_UNCONFIRMED":1,"WALL_TIMEOUT":1,"OUTPUT_LIMIT":1,"INVALID_FRAME":1,"ARENA_INJECTED_FAILURE":41}. Maximum observed numeric frames per matrix case=19.

## Controller / privacy / retention

The manual-only controller exports createArenaExperiment with runCase/saveReport/cleanup plus the fixed readonly ARENA_CASES and pure latch/schema test ports. The latter do not produce physical receipts. Case names are from the closed59-entry catalog, never commands/paths/limits/imports; CLI accepts no invocation options. More than128 runs, overlapping run and premature cleanup refuse fixed codes. All rejected public promises remain rejected to awaiters while internally observed to prevent a discarded busy/cleanup rejection from terminating a parent with an owned child.

Fixed compiler/source args use shell:false and empty child environment. Source compilation uses C11/O1/Wall/Wextra/Werror, the installed SDK and ARENA_TEST=1; N0..8 and separate map/unmap macros create11 private binaries. There are no dependency/image or plugin builds. Temporary directory0700 and raw streams/receipt files0600 are fixed private artifacts, never caller-supplied paths. Compiler-driver internals are tooling, not a universal descendant-process containment proof; the controller only signals its captured direct handle, never a PID scan/group/unrelated process.

Parent retains actual ChildProcess/stream references until exit plus every captured close event; spawn error/PID absence is never synthesized as exit and a no-exit spawn-error deadline rejects with CLEANUP_UNCONFIRMED while retaining the record and refusing reuse; no Promise.race/finally/TTL release. Input .end() and output half-close are not counted as close acknowledgments. Unexpected reverse input-pipe data/EPIPE in a positive transcript or fd errors fail closed. Numeric wire is versioned, case-correlated, exact-schema, <=64 frames/512 bytes; byte checks precede parse, with separate65536-byte retained caps on stdout/stderr/output4. Invalid counters/partition/live-block combinations and missing/contradictory close/final facts refuse. Logical close fields stay separate from physical exit fields. No pointers/raw bytes/paths/environment/arbitrary error prose are returned as diagnostic facts.

Captured buffers/checksum metadata belong to the Node controller, not the native arena. Raw known synthetic output and bounded tool logs remain only in private artifacts; no raw logs/binaries are committed. Output is never ready/publication/Agent evidence. Final artifact directory identifier: **cingcing-native-arena-5m9fkW**; receipt.json and fixed per-case streams are retained there for local review, without a private absolute path in this report.

## Baseline / source-review limits

The source has one allocator mmap site and no direct heap allocator/backing-file calls. All persistent allocator fields live in the128-byte prefix and64-byte blocks. Probe working-data buffers are arena allocations. Fixed scalar ABI handles, fixed-size64-byte stats snapshots and at-most64-byte diagnostic snapshots, integer formatting operands and two fixed scalar probe-control globals are outside the mapping as control scaffold; they are not hidden pixel/input/output storage. No VLA/alloca/recursion or input-sized stack allocation is used. Library/loader/stack reservation, TLS/lazy libSystem/syscall-wrapper effects and parent/compiler memory have **not** undergone complete baseline closure audit. No whole-process bound or baseline+256 total is certified.

This allocator is deliberately single-threaded and capped to64 valid attempts per synthetic child, not a production generic allocator. API range checks/magic/partition validation do not contain OOB/UAF code execution or prove filesystem/network/parent confinement. No libpng/zlib/libjpeg-turbo is linked or audited here; init allocations, JPEG system backend, transform/encode/output memory, malicious image handling, metadata stripping and full decoder safety remain unqualified. Root must independently review before any codec audit or implementation assignment. Real decoder remains unavailable; no mandatory new sandbox/cloud/user-permission gate is invented.

## Fresh red/green / reproducible commands

```sh
node --test --test-concurrency=1 scripts/fixtures/native-image-arena.test.mjs
node scripts/qualify-native-image-arena.mjs
node --check scripts/qualify-native-image-arena.mjs
node --check scripts/fixtures/native-image-arena.test.mjs
git diff --check
```

Initial meaningful RED /tmp/cingcing-native-arena-red.log:3 expected failures before implementation. Additional focused REDs: /tmp/cingcing-native-arena-stats-red.log rejected-inconsistent-stat requirement; /tmp/cingcing-native-arena-discarded-red.log exposed unhandled busy/cleanup rejection while a real child was owned. Final GREEN /tmp/cingcing-native-arena-green.log: **4/4 tests**,0 fail/cancel/skip, including the full59-case matrix and one extra real I/O child for discarded-rejection cleanup (60 actual native cases in that test invocation). Separate final manual /tmp/cingcing-native-arena-matrix.json: **59/59 expected-code matches**, all59 physical cleanup receipts,11 compiled variants; prototypeOnly=true, productionQualified=false. No existing/native-AS/fullsuite tests or plugin builds were run. Static syntax/format/diff checks are recorded with the commit handoff.

## Independent controller review correction

The C allocator/header/probe passed independent review unchanged. Two controller bugs were reproduced with actual bounded synthetic Node children: a close returning ARENA_SEALED followed by final ARENA_OK was accepted, and an exact-fit transcript could emit one fd4 byte while declaring zero bytes/checksum and still be accepted. Both had actual exit, ChildProcess close and all four captured fd closes; physical disposal did not establish a logically valid receipt. This correction changes only the controller, its existing manual test file and this report; no additional committed fixture or public spawn API is introduced.

The controller now accepts logical close only ARENA_OK/ARENA_CORRUPT/ARENA_LEAK, with returned close equal to that logical code or ARENA_CLEANUP_UNCONFIRMED. OK requires no live blocks; LEAK requires a nonzero live count. A non-OK returned close must match final exactly; a successful close allows the probe's body result codes OK/INVALID_SIZE/BAD_ALIGNMENT/SIZE_OVERFLOW/EXHAUSTED/CORRUPT/INJECTED_FAILURE, not SEALED/UNAVAILABLE/LEAK/CLEANUP_UNCONFIRMED. Map refusal remains the separate no-stats/no-close ARENA_UNAVAILABLE transcript. Impossible pairs or contradictory finals return INVALID_FRAME while retaining the reported logical/returned close fields and independent physical facts.

Every completed transcript must declare its actual fd4 byte length and uint32 additive checksum, including expected-negative and allocation-injection early-failure transcripts. Only the normal successful io-transcript emits32768 bytes with checksum4177920; injection variants and other completed cases require zero output. The overflow rejection control must be fenced by capture's byte limit, never accepted as a completed healthy transcript. Output violations return INVALID_FRAME. An already fenced timeout/overflow/protocol/child failure stays failed; absent/truncated final facts are not reinterpreted as a successful output contract. No partial output is published or treated as allocator/codec success.

Permanent regressions use a0700 temporary copy of the actual controller with only test exports appended. The capture/receipt function bodies are unchanged in that copy. Fixed inline Node programs exercise20 close/final scenarios and14 output scenarios through the real captured child and fd path, with a fixed byte catalog0/1/32768, one child at a time, the existing5s watchdog and64KiB caps. All34 children report actual exit, process close and four fd closes before fixture cleanup. Their numeric allocator/CPU frames are deliberately synthetic protocol inputs, not evidence that a Node child used the C arena or configured a CPU limit. Positive controls preserve OK/CORRUPT/LEAK/CLEANUP_UNCONFIRMED/INJECTED_FAILURE as appropriate; contradictions remain failures even after physical disposal.

Fresh evidence (all commands exited as stated):

- Original reviewer probes, unchanged, against the original export-only review copy: `/tmp/cingcing-arena-close-original-red.log` and `/tmp/cingcing-arena-output-original-red.log`, each exit1 with ARENA_OK instead of the expected failure.
- Permanent RED command `node --test --test-concurrency=1 --test-name-pattern='captured close|captured outputs' scripts/fixtures/native-image-arena.test.mjs`: `/tmp/cingcing-arena-receipt-permanent-red.log`, exit1,0/2 pass; the two real child receipts incorrectly returned ARENA_OK at the new assertions.
- Same permanent command after correction: `/tmp/cingcing-arena-receipt-permanent-green.log`, exit0,2/2 pass,34 actual synthetic Node children.
- Both unchanged original probe scripts rerun against a fresh export-only copy of the corrected controller: `/tmp/cingcing-arena-close-original-green.log` and `/tmp/cingcing-arena-output-original-green.log`, each exit0, code INVALID_FRAME with exit/process/all-fd close true (2 actual synthetic Node children). The output probe retains outputBytes1 as a fact rather than claiming valid output.
- Full manual test command above: `/tmp/cingcing-arena-receipt-full-green.log`, exit0, **6/6 tests**,0 fail/cancel/skip; **60 actual native children plus34 synthetic Node protocol children** in that invocation. The original4/4 evidence/logs remain preserved separately.
- Fresh `node scripts/qualify-native-image-arena.mjs > /tmp/cingcing-arena-receipt-matrix.json`: exit0, **59/59 fixed expected-code matches**, all59 actual exit/process/all-fd closes,11 compiled variants; unchanged3 ARENA_OK/56 expected-negative codes including41 injection failures. No old AS experiment or full repository tests were rerun.

Controller syntax, manual-test syntax, local Prettier check and `git diff --check` passed. The C/header/probe diff against the preceding implementation is empty and their hashes remain unchanged. The artifact table below now identifies the fresh corrected-controller matrix; compiler and binary hashes also match the preceding measurement. Prototype-only/no-codec/baseline/VM/RSS/corruption-containment limitations remain unchanged. Root review of this correction is required before any later assignment.

## Measured artifact SHA-256

Each hash identifies this measured source/build, not every rebuild, host runtime or library baseline. Binary hashes can change across toolchain/private build paths; no claim of universal byte-identical rebuilds.

| Artifact | SHA-256 |
| --- | --- |
| C/header combined | ec0f84f62f799e023edabf5d44e09faabc58a5e74cbfdddb7c82a310b2ebcfc4 |
| native-image-arena.h | a51c4debd0df06365d69c5c2178df320e78a5eb1c90202083e317d5d4a8213a0 |
| native-image-arena.c | 28335b2dfb7761a16929febae6cb51549f2bc6e76898ebaf721ca0789e3fa112 |
| native-image-arena-probe.c | 214860781319d3a23f74599c56a9b0876fb735934e1ba2320d70eb0b290b907f |
| Node controller | ad8e75105a6a638231ce8d2baab42e8ef0b391af77f8c307536fa66e46e1f21d |
| fixed Xcode compiler | fc5e3cbba6ad54059295cad716aacb05ace8235f5f7a6031f1d8c15d24bd6d66 |
| probe variant 0 | 3b3bf9467560703c1cdfd4c3cd5826cd419e434ba4a28865223a3e3741ed6520 |
| probe variant 1 | 2977a6ed88e41d8eccd12de90d1b4375b84bd2645f70ebc2e396f60c1d41c75f |
| probe variant 2 | d3d8c1aac57729290fa961be835ccf2eaae1ba05e1323814bea5b4df3b745bf1 |
| probe variant 3 | 07bd400ac5c8aae6c25198c1e6cfc126d866620829c574094eed38add21b9c88 |
| probe variant 4 | 5d08cda26914e0952a5c8cc853d5fdc52f3c13d363819e0c7c0b9eca6f84ba8b |
| probe variant 5 | 3a5b80388ee7a6be7455b8289b54b62e81272917af82e1bbecae0fc623c5175d |
| probe variant 6 | 47269fb9687e85d43cc7d439bee0002ddc361eb4de3b9c465564ed237acf93e0 |
| probe variant 7 | d63a50eb93e65028df6ef32eb8ff0ce40f049b12a2dafce09426f74aefa762ec |
| probe variant 8 | 3633365033ef475a2cb0cd56fdd4c01c7992c129baa1834e58aa12b29ad043ca |
| probe variant map | fd8c163fc63cc0383dba55a601a21320551c1992d4ab7cfc6b9ba003d4337a72 |
| probe variant unmap | f4373a1684337837c8940bfbd362d5909843aa88d11c476ff63ef566dea02e11 |

Implementation is complete only for this synthetic task; root review is next. No automatic codec, download, native-image feature activation or Task6 follows.
