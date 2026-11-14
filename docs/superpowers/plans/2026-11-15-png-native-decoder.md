# Offline Native PNG Decoder Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans only after root assigns a specific task below; follow TDD and review checkpoints. One assigned worker, no helpers unless root explicitly assigns them. Checkboxes describe future work, not work performed by this document.

**Status:** proposal pending root independent review. This dispatch authorizes source audit and these two documents only; **no task below is currently assigned or approved for execution**.

**Goal:** Build an independently auditable, manual-only PNG full-frame decode/fresh-reencode candidate using pinned libpng/zlib and one inclusive fixed arena, without integrating or enabling an image feature.

**Architecture:** One captured native child owns all input, framing, zlib validation, RGBA pixels, codec state/scratch and encoded output inside one268435456-byte arena. A separate framing/IDAT preflight establishes exact consumption before libpng decodes every row/pass; a fresh writer produces only RGBA8 PNG, which is independently validated before the child writes its bounded output. Parent supervision retains child and all fds through actual exit/close; its receipt is not production authorization.

**Tech Stack:** Fixed installed clang/SDK, C11, Node builtins/manual node:test, statically selected official source files. No package manager, system libpng/zlib substitution, upstream build scripts, ImageIO, actual customer images or runtime/main imports.

## Global constraints

- Governing [memory contract](../specs/2026-11-15-native-image-memory-contract.md), reviewed [synthetic allocator report](../reports/2026-11-15-native-image-arena-experiment.md), and new [source audit](../reports/2026-11-15-png-zlib-source-audit.md). Root4b25193 includes the reviewed controller correction. Preserve the old arena and AS experiments unchanged; no automatic rerun or mutation of them by this plan.
- Source pins: libpng1.6.59 commit `cd952f49f95bb27154ae77dbb103032d95f6e580`, codeload SHA-256 `ef1bccad2b2a58eb3c09e06ffe3b72b8604abda8b5011e4c4bb5391989040f26`; zlib1.4 commit `99623ef7097352da7993ba614161fd6a311e046e`, codeload SHA-256 `f0d590dd90243a12f551ee13359bf6c634249c55b316fa2b7dbecabe7ae9a904`. Recheck official advisories before any later build; a changed candidate needs a new audit, not silent retargeting.
- Exactly one anonymous arena268435456 bytes,128-byte allocator prefix,64-byte block headers/alignment; metadata, bootstrap/destroy scratch, libpng/zlib scratch, input, output, full frames and simultaneous old/new resize spans included. No malloc fallback, second mapping, backing file or hidden temporary pixel buffer. No whole-process VM/RSS or baseline+256 total claim; no native-corruption containment/OS sandbox claim.
- Raw input<=10000000 bytes, width/height1..8192, checked product<=20000000 pixels, at most4096 chunks. RGBA8 frame bytes<=80000000; admission ceilings do not promise all admitted geometries finish within memory/time/output limits.
- One child at a time/no queue,5000ms whole-job monotonic wall deadline including all passes; stdout/stderr each<=65536 bytes,<=64 numeric frames<=512 bytes each. **fd4 remains<=65536 bytes in this offline qualification**. Do not silently adopt the image service's larger10000000-byte normalized/600000-byte tool budgets or expand the reviewed synthetic controller. Larger encoded output refuses OUTPUT_LIMIT.
- One PNG/job/process. Parent signals only the actual captured child handle and awaits exit+ChildProcess close+stdout/stderr/fd3/fd4 close. Timeout/kill ACK/exit without all pipes/negative logical close never releases unknown ownership or creates success. Child output stays private until valid final facts and physical disposal; no cache/ready/MCP/provider result.
- First accepted profile is `PNG_RGBA8_NO_PROFILE_V1`: static PNG, all legal standard color/depth combinations and Adam7 read, converted to RGBA8 with explicit16->8 high-byte strip; no gamma/color-profile fidelity promise. iCCP/eXIf rejected METADATA_UNSUPPORTED; never claim EXIF orientation was applied to rejected input. Other ancillary data is CRC-checked and discarded; APNG always rejected. This is a deliberately narrower offline profile, not complete image-service compatibility.
- No `src/`, main/runtime/Store/authority/credentials/lifecycle/CLI/package/build/public route changes. No production decoder object, no `fixture-v1` impersonation, no download/SDK/model/API/customer data or deployment. JPEG audit/EXIF common interfaces coordinate through root only; do not edit that worker's files.

## Files and ownership for future assignments

| New file(s) | Responsibility |
| --- | --- |
| `native/png/UPSTREAM.json`, `native/png/THIRD_PARTY_NOTICES.md` | Exact pins/archive/per-file hashes, selected unit list, config/patch hashes, license provenance |
| `native/png/vendor/libpng/`, `native/png/vendor/zlib/` | Only selected pinned original core/header/license files; no examples/contrib/configure execution |
| `native/png/config/pnglibconf.h`, `native/png/config/build-profile.json` | Explicit checked macro profile and fixed compiler/unit manifest |
| `native/png/patches/libpng-arena-storage.patch`, `native/png/patches/zlib-arena-storage.patch` | Separately reviewable bootstrap/destroy/working-scratch changes against exact original bytes |
| `native/png/arena.h`, `native/png/arena.c` | Narrow reviewed derivative of synthetic allocator; fixed capacity/layout, bounded codec attempt policy, no edits to old fixture |
| `native/png/png-job.h`, `native/png/png-memory.c` | Arena-owned job/handle ledger, callback bridge, sticky failures, forbidden-fallback stubs |
| `native/png/png-frame.h`, `native/png/png-frame.c` | Checked PNG framing/chunk rules, bounded scalar cursor, exact-IEND/IDAT preflight |
| `native/png/png-codec.c` | Selected low-level read/write APIs, complete RGBA frame, fresh encoded output, cleanup |
| `native/png/png-helper.c` | Single-job fixed fd protocol, final logical close facts, no path/command options |
| `scripts/qualify-native-png.mjs` | Manual fixed build/source catalog, owned-child supervisor, bounded evidence and output capture |
| `scripts/fixtures/native-png.test.mjs`, `scripts/fixtures/native-png-controls.mjs` | Manual-only tests, fixed synthetic PNG builder/case catalog and test-only child controls |
| `docs/superpowers/reports/2026-11-15-png-native-qualification.md` | Future measured configuration/closure/baseline/hostile-byte/cleanup evidence, with limitations |

Do not create these files during this docs task. Later source acquisition stays bounded to50MiB per upstream, verifies hashes first, and treats upstream contents as data. Missing/mismatched source, license or config returns CAPABILITY_UNAVAILABLE before compilation; no network-on-demand build fallback.

## Shared internal interfaces

These are proposed trusted C/manual-test interfaces, not model/IPC methods or public service APIs. Every pointer is locally constructed; none is read from a child frame. Capacity/limits/profile/allocator selection are compile-time constants.

```c
typedef struct PngJob PngJob;  /* all persistent fields/scratch in arena */
typedef struct PngFrame PngFrame; /* arena-owned validated scalar cursor state */
typedef enum {
  PNG_STAGE_BOOTSTRAP=1, PNG_STAGE_READ_INPUT, PNG_STAGE_FRAME_SCAN,
  PNG_STAGE_IDAT_CHECK, PNG_STAGE_DECODE, PNG_STAGE_ENCODE,
  PNG_STAGE_OUTPUT_CHECK, PNG_STAGE_WRITE_OUTPUT, PNG_STAGE_DESTROY,
  PNG_STAGE_CLOSE
} PngStage; /* closed IDs1..10; no stage strings from input */
typedef enum {
  PNG_OK, PNG_UNSUPPORTED, PNG_FORMAT_INVALID, PNG_CRC_INVALID,
  PNG_TRAILING_DATA, PNG_ANIMATION_UNSUPPORTED, PNG_METADATA_UNSUPPORTED,
  PNG_DIMENSION_LIMIT, PNG_INPUT_LIMIT, PNG_OUTPUT_LIMIT, PNG_ARENA_LIMIT,
  PNG_ZERO_ALLOCATION, PNG_CODEC_FAILED, PNG_IO_FAILED,
  PNG_ALLOCATOR_CORRUPT, PNG_CLEANUP_UNCONFIRMED
} PngCode;
PngCode png_job_open(Arena *arena, PngJob **out);
/* Arena must already be actual/local/active; allocation failure leaves out=NULL. */
PngCode png_frame_check(PngJob *, const unsigned char *input, size_t length,
                        PngFrame **out);
PngCode png_idat_check(PngJob *, const PngFrame *);
PngCode png_decode_rgba(PngJob *, const PngFrame *);
PngCode png_encode_fresh(PngJob *);
PngCode png_check_encoded(PngJob *);
PngCode png_job_destroy(PngJob **);
/* Destroy all actually created streams/objects/buffers; sticky failure survives. */
```

`PngJob` privately owns `Arena*`, original input, input length, current stage/error, immutable validated dimensions/format, read/write png/info handles, preflight z_stream, full RGBA plane, separate simultaneous scratch slots, encoded buffer/counter and fixed allocation-site counters. No external heap registry or row table. Getter/destroy callbacks use actual context, not serialized membership booleans. The final fixed scalar result/stat snapshot is copied before Job free/arena_close; no unmap then dereference.

PNG malloc callback `(png_structp,size)` obtains the exact Job from `png_get_mem_ptr`, checks representable positive size and calls arena_calloc with align64; PNG free validates through arena_free. Direct zlib callback `(opaque,uInt count,uInt size)` checked-multiplies in size_t before arena_calloc; zfree shares the same exact arena. NULL allocation returns no fallback. Zero request returns NULL and latches PNG_ZERO_ALLOCATION; free(NULL) no-op. No normalization to1/sentinel. The bridge must not call system malloc or infer the calling Job from a mutable global/TLS slot.

Errors/warnings never inspect/copy/emit upstream message prose. Compile error text/warning formatting out where supported; custom fatal callback latches a fixed stage error then uses the current libpng longjmp contract. A fixed failure cannot be overwritten by successful free/unmap/exit. Free callbacks record errors and return, never throw/longjmp through destruction; allocator corruption remains failed. All handles needing cleanup live in arena Job fields, avoiding C setjmp indeterminate automatic-variable cleanup.

Manual controller exports only `createPngQualification()` -> Promise of `{runCase(name), saveReport(), cleanup()}` and a frozen fixed `PNG_CASES`; no arbitrary child command/source/path/import/caller limits. `runCase` returns a frozen version1 receipt with a locally catalog-derived scope (`callback_synthetic`, `framing_synthetic`, `png_profile_offline` or `supervisor_control`), fixed numeric code/stage, dimensions, input/output byte counts, declared/actual checksum, consumed input/IDAT counts, arena stats and logical/returned close plus actual exit/process/fd facts. The private source/function body may be exported only in a test-only temporary copy for bounded protocol probes, following the reviewed controller approach; public arbitrary spawning is forbidden.

Helper fd0 ignored, fd1 numeric newline diagnostics, fd2 empty on handled failures, fd3 trusted binary header `(v:u32be=1, caseId:u32be, length:u32be)` followed by exactly length bytes then EOF, fd4 encoded bytes only. Header storage and input copy are arena-owned. No request strings/paths/resource keys/pointers/env/credentials. Version/case/field/size checks precede use, no arbitrary methods. On success fd4 is emitted only after full encode and independent encoded validation; parent still discards it if later cleanup/final/exit fails. Frame schemas and final/close/output-pair validation are specified and frozen in Task4 before implementation.

## Task 1 — source capsule, bounded allocator evolution and callback/storage closure

**Files:** source/config/patch/arena/memory/Job files above, initial helper/controller plus manual tests/controls; future qualification report. No actual PNG decode yet. This is independently rejectable before framing work.

**Consumes:** exact pinned originals and existing synthetic Arena API/constants, by reviewed source copy, not by changing its files. **Produces:** arena-backed callback and scratch machinery, fixed source/build capsule and a manual bounded native closure probe.

- [ ] **1. Write a manual red test first.** The test imports only the proposed manual module and asserts failure on missing capsule/bridge behavior, not a dependency fetch error:

```js
const m = await import('../qualify-native-png.mjs').catch(() => ({}));
assert.equal(typeof m.createPngQualification, 'function');
const q = await m.createPngQualification();
const r = await q.runCase('callback-create-destroy');
assert.equal(r.code, 'PNG_OK');
assert.equal(r.stats.mapped_bytes, 268435456);
assert.equal(r.stats.live_blocks, 0);
assert.equal(r.allCapturedFdsClosed && r.exitObserved && r.processClosed, true);
await q.cleanup();
```

Run `node --test --test-concurrency=1 --test-name-pattern='callback|storage|capsule' scripts/fixtures/native-png.test.mjs`, save failing names/status privately. Never run the old arena or repository suite automatically.

- [ ] **2. Verify capsule and licenses before build.** Compare exact archive hashes and every selected file hash against UPSTREAM.json. Copy original notices; record per-file origin/license and all local changes. Produce the explicit core unit lists from the audit and a curated PNG macro header; no upstream configure/CMake/generator execution. `build-profile.json` fixes clang absolute path/SDK hash/flags, all source names, architecture OPT0, zlib Z_SOLO and forbidden generation/debug options. Set curated PNG_ZLIB_VERNUM to0x1400, assert it equals the pinned zlib header and version1.4, rather than preserving prebuilt0/unknown. Record raw and preprocessed config hashes. Compiler arguments are constructed as arrays, never shell text, for example (paths resolved only from the verified internal capsule):

```js
const CC = '/Applications/Xcode.app/Contents/Developer/Toolchains/XcodeDefault.xctoolchain/usr/bin/clang';
const base = ['-std=c11','-O1','-Wall','-Wextra','-Werror','-fno-common',
  '-fstack-usage','-isysroot',verifiedSdk,'-Inative/png/config',
  '-Inative/png','-Inative/png/vendor/libpng','-Inative/png/vendor/zlib',
  '-DZ_SOLO'];
const pngFlags = ['-DPNG_ARM_NEON_OPT=0','-DPNG_INTEL_SSE_OPT=0',
  '-DPNG_RISCV_RVV_OPT=0','-DPNG_MIPS_MSA_OPT=0','-DPNG_MIPS_MMI_OPT=0',
  '-DPNG_POWERPC_VSX_OPT=0','-DPNG_LOONGARCH_LSX_OPT=0',
  '-Dmalloc=cingcing_png_forbidden_malloc','-Dfree=cingcing_png_forbidden_free'];
// Compile each exact manifest unit separately; only libpng adds pngFlags.
// Native helper/bridge units do not inherit that redirection.
// spawn(CC,[...base,...unitFlags,'-c',verifiedUnit,'-o',privateObject],
//       {shell:false,env:{},stdio:capturedToolPipes});
```

The controller rejects missing compiler/SDK/flags or undeclared units, records all file hashes and links only its resulting explicit object array. No inherited CFLAGS/LDFLAGS/CPATH or `pkg-config`, automatic fetch, `-lz`/`-lpng` is consulted. This is a future fixed compile recipe, not a compilation performed by this document. A missing required macro or newly enabled forbidden feature is fixed CAPABILITY_UNAVAILABLE, never automatic broad-profile substitution.

- [ ] **3. Make a narrowly reviewed allocator derivative.** Copy the reviewed allocator into native/png with provenance and a small diff. Keep one mapping/layout/arithmetic/free/coalesce/old+new realloc/zero refusal. Replace the synthetic64-attempt admission/invariant pair with fixed8192 attempts **in both places**, not caller configuration; add fixed live-block admission1024 so metadata/traversal stays bounded. Counters and any added limits remain in the128-byte prefix, with static layout assertions. Attempt exhaustion is PNG_ARENA_LIMIT, not ARENA_CORRUPT or a reset. Do not call this a generic allocator. Retain compile-time-only selected allocation failure and map/unmap injection. Tests require65+ valid alloc/free operations, exact payload268435264/+1, attempt8192 boundary, live-block1024 boundary, overflow/fragmentation/old+new preservation and final partition; no capacity increase or out-of-arena tracking array.

- [ ] **4. Close scratch and fallback routes before claiming hook coverage.** Review/apply separate local patches: bootstrap and destructor `png_struct` copies get distinct arena slots reachable through trusted mem_ptr; preserve their callback/jmp lifetimes across object free; creator temporary jmp control gets an explicit reviewed placement. Move every reachable chunk/IHDR/PLTE/tRNS/CRC/IDAT discard/writer signature/header/CRC/IHDR data buffer into distinct charged per-instance slots, respecting nested CRC calls. Move zlib inflate_table count/offset and deflate gen_codes next_code arrays into arena-owned state fields and update internal callers. Config-excluded arrays need preprocessed absence evidence. Never alias scratch merely because dimensions are fixed. Scoped libpng malloc/free fallback stubs fail the child with fixed exit70, no allocation/logging; zlib Z_SOLO refuses missing callbacks. No raw source patch or fork is presumed safe until independent review.

- [ ] **5. Instrument and test every selected creation/deferred/error/cleanup allocation site.** Tests cover read/write `_2` creation, info creation, jmp setup (including larger-buffer branch if reachable), zlib inflate/deflate first init/partial failure, deferred window allocation, reset/reset2 reallocation, row buffers, palette/alpha copies, writer zbuffer/finalization and destroy. Use fixed site IDs inside the selected patched sources; context counters themselves are charged. Site enumeration and preprocessed call graph must match before claiming completeness. Inject first and a late replacement occurrence at every reachable allocating site; exercise all selected failure returns and partial-object cleanup. Each manually selected batch has a closed catalog<=128 children, one at a time, and a5s per-child fence. If the required coverage exceeds a batch, list the remaining exact sites/occurrences for another root-assigned fixed batch rather than truncate evidence or run an unbounded sweep.

- [ ] **6. Require explicit zero/fallback/storage negative controls.** A direct zero callback must latch PNG_ZERO_ALLOCATION and return NULL; missing/foreign context and missing zlib callbacks refuse; returning NULL does not call fallback. Exact arena pointers alone may free; foreign/interior/double-free remains corruption. Force bridge failure at first/last object init and on deferred window/reset; original input bytes are not needed for these synthetic closure controls. Test a forbidden default allocation entry actually exits70 and never yields a healthy receipt. Inspect per-unit undefined symbols, final link map, generated stack usage/call graph and named scratch field sizes; absence of malloc imports alone is insufficient.

- [ ] **7. Green, report and stop for independent review.** Repeat the exact Step1 test command serially, record actual site/batch counts, source/config/patch/binary/compiler hashes and unclosed baseline paths. If the storage patch or a zero-size requirement cannot be closed, keep PNG capability unavailable and report the exact callsite; do not start Task2. Commit the capsule/bridge deliverable and its report only after root assigns this task, then stop.

## Task 2 — checked framing and exact IDAT consumption, independently of libpng

**Files:** png-frame.h/c, manual controls/tests and report. **Consumes:** reviewed Job/Arena callbacks and fixed zlib capsule. **Produces:** validated scalar `PngFrame` and zlib-complete IDAT evidence; no pixels or encoded output.

- [ ] **1. Write synthetic-byte red tests.** Extend the closed test-only PNG builder with literal CRC-known1x1 controls and bounded mutations; assertions are independent expected codes, not the parser's own output. No filesystem/customer image input. Examples:

```js
const ok = await q.runCase('frame-rgba1');
assert.equal(ok.code, 'PNG_OK');
assert.equal(ok.consumedInputBytes, ok.inputBytes);
for (const [name,code] of [
  ['frame-trailing-byte','PNG_TRAILING_DATA'],
  ['idat-extra-zlib-member','PNG_FORMAT_INVALID'],
  ['idat-adler-truncated','PNG_FORMAT_INVALID'],
  ['chunk-crc-bad','PNG_CRC_INVALID'],
  ['chunk-fdat-without-actl','PNG_ANIMATION_UNSUPPORTED']
]) assert.equal((await q.runCase(name)).code, code);
```

Run `node --test --test-concurrency=1 --test-name-pattern='frame|idat' scripts/fixtures/native-png.test.mjs`; record meaningful red before implementation.

- [ ] **2. Implement fixed framing state machine.** Read the signature and checked chunk bounds without pointer wrap; verify every CRC before skip/dispatch, including unknown ancillary. Validate type letters/reserved bit and chunk length<=2^31-1; count<=4096. IHDR first/exactly once/13bytes with legal depth/color/method/interlace; PLTE/tRNS singleton/size/color/order constraints; indexed palette fits bit depth, no forbidden palette for gray; contiguous IDAT run with positive total; IEND singleton/zero length at exact EOF. Unknown critical, APNG chunk names anywhere and profile iCCP/eXIf refuse. Known ancillary singleton/order constraints remain checked even when their data is stripped; no logging of names/values. An unknown ancillary may skip only within validated bounds/CRC and cannot cause a retained metadata list. Keep scalar cursor, not one allocation per chunk.

- [ ] **3. Implement independent streaming IDAT/zlib pass.** Traverse validated IDAT payloads in the original arena input without concatenation copy. Arena z_stream plus32768-byte drain scratch; inflateInit2(15) with both callbacks set first. Checked expected filtered byte count uses color channels/depth and Adam7 origins/strides; skip empty passes, add one filter byte per nonempty row. Track actual produced count and supplied/remaining payload explicitly. Require Z_STREAM_END/Adler validation, produced==expected, avail_in and all remaining payload==0; no preset dictionary/raw/gzip/copy/sync/prime APIs. A no-progress call cannot spin; insufficient input at end, extra output, truncated trailer or extra compressed member rejects. Always inflateEnd actual initialized stream before returning.

- [ ] **4. Green boundary matrix and checkpoint.** Cover each1..8-byte signature truncation, chunk header/data/CRC truncation, UINT32/size arithmetic, empty/huge IHDR,8192/+1 and20000000/+1 pixel boundaries, each invalid color/depth, bad filter/compression/interlace flags, PLTE/tRNS before/after/duplicate/bad lengths, CRC failures in critical and ignored ancillary, IDAT split at each zlib header/Adler boundary, zero-length IDAT, noncontiguous IDAT, empty total, invalid window/FDICT, exact/short/long filtered bytes, extra member/padding, missing/duplicate/nonzero IEND, trailing1byte/second PNG, and APNG before/inside/after IDAT. Force deferred window OOM after valid frame parse; all failures preserve sticky facts and actual cleanup. Bound the manual catalog<=128 per batch; record each case/code, no claim that a few mutations constitute arbitrary fuzzing. Re-run the exact Step1 command, inspect diff and commit; root reviews before decode.

## Task 3 — complete pixels and fresh RGBA8 encoding for the narrow profile

**Files:** png-codec.c, helper, manual controls/tests, report. **Consumes:** reviewed frame/preflight and patched libpng capsule. **Produces:** fully decoded and independently checked fresh encoded PNG **only for PNG_RGBA8_NO_PROFILE_V1**.

- [ ] **1. Add red normalization assertions.** Fixed generated controls cover RGB/RGBA/gray/gray-alpha/indexed, legal1/2/4/8/16-bit combinations, tRNS and Adam7. They carry independent literal expected RGBA samples/corner patterns, not only a successful library return:

```js
const r = await q.runCase('codec-adam7-palette-trns');
assert.equal(r.code, 'PNG_OK');
assert.equal(r.frames, 1);
assert.equal(r.profile, 'PNG_RGBA8_NO_PROFILE_V1');
assert.equal(r.outputChunkMask, 7); // fixed bits: IHDR, IDAT, IEND only
assert.equal(r.pixelCheck, true);   // fixed synthetic expected plane comparison
assert.equal((await q.runCase('codec-exif-orientation6')).code,
             'PNG_METADATA_UNSUPPORTED');
```

Run `node --test --test-concurrency=1 --test-name-pattern='codec' scripts/fixtures/native-png.test.mjs`, save red evidence. The identity-only profile never returns orientationApplied:true for the rejected EXIF control.

- [ ] **2. Decode the entire frame with low-level APIs.** Create read struct via `_2` with both arena callbacks/error context; check NULLs before info use and check longjmp buffer setup. Install png_set_read_fn(read,Job,bounded_read) before I/O; bounded_read verifies length<=remaining before copying from the arena input and advances only its arena-owned cursor. Apply png_set_user_limits(read,8192,8192), png_set_chunk_malloc_max(read,8192), png_set_chunk_cache_max(read,64) and png_set_crc_action(read,PNG_CRC_ERROR_QUIT,PNG_CRC_ERROR_QUIT). No FILE/stdio path or deprecated png_info_init_3/default allocator API is called. Read/update info using only selected transforms: palette_to_rgb, expand gray1/2/4, tRNS_to_alpha, strip16, gray_to_rgb, add opaque filler if absent, interlace handling. Check rowbytes==width*4 after update and checked RGBA plane size; rows use addresses within one plane, no uncharged row-pointer array. Initialize Adam7 destination plane, read all passes/rows, then read_end; a header or first-row success is insufficient. Destroy reader/info before writer where safe. Every failing callback jumps into a scope whose stable arena handle ledger still knows exactly what exists.

- [ ] **3. Encode from pixels into a new bounded arena buffer.** New write struct/info via `_2`; install png_set_write_fn(write,Job,bounded_write,bounded_flush) before I/O; bounded_flush performs no FILE operation and cannot create untracked work. Set fixed RGBA8/noninterlaced IHDR, filter NONE and explicit level6/window15/memLevel8/strategy Z_DEFAULT_STRATEGY (libpng may reduce the effective window for small input); no metadata setters, row copying or original compressed bytes. Write callback checked-appends into a65536-byte arena output block, no realloc/fallback/file spill. Overflow latches PNG_OUTPUT_LIMIT and aborts; no partial output publication. Write every row and write_end, destroy writer/info. Independently frame-check output, allowing only IHDR/IDAT/IEND and exact EOF, then re-run exact IDAT validation on encoded data. Only after all checks may helper emit output; all arena/pipe cleanup still gates parent acceptance.

- [ ] **4. Test failure and metadata behavior before green.** Pixel cases require full-plane checks including last row/pass, not dimensions only; malformed filter/palette index, truncated late scanline, bad Adler, invalid CRC and compressed bombs cannot succeed. CRC-valid tEXt/zTXt/iTXt/GPS-like ancillary controls leave no output metadata; iCCP/eXIf, including orientations1..8, refuse fixed METADATA_UNSUPPORTED in this profile. No silently ignored orientation or guessed ICC interpretation. Output65536/+1, write failure/EPIPE, each remaining creation/deferred/encode-final allocation failure, destroy after longjmp and leak/corrupt/unmap failure retain non-OK codes. Large geometry fitting dimension limits can still fail arena/time/output; report it without claiming universal admission success. Repeat the exact Step1 command, report case coverage and commit; stop for root review.

## Task 4 — physical supervisor, strict receipts and reproducible offline qualification

**Files:** manual controller/helper/test controls/report only. **Consumes:** reviewed codec and source capsule; no service adapter. **Produces:** fixed evidence for this exact offline build/host/profile, not production ready capability.

- [ ] **1. Freeze receipt wire and red physical/protocol controls.** fd1 frames have exactly `{v:1,caseId,event,values}` with integers only, fixed counts,<=512 bytes/64 frames; event1 stage `[stageId]`,2 stats `[mapped,liveBlocks,requested,liveSpan,freeSpan,peakSpan,attempts,denied]`,3 close `[logicalArenaCode,liveBlocks,liveBytes,returnedArenaCode]`,4 final `[pngCode,width,height,inputBytes,consumedInputBytes,idatBytes,consumedIdatBytes,outputBytes,checksum32]`,5 synthetic check `[checkId,0or1]` with fixed check IDs1..8. Codes/stages are closed tables from this plan, no unknown fields/prose. Stage events emit only on the fixed stage transitions, not per row/allocation. For cases with an expected synthetic pixel plane, check1 compares the entire plane before encoding; missing/false check is failure and receipt.pixelCheck derives only from that check. Other cases report pixelCheck:null. Receipt.profile is the fixed local profile; only successful png_profile_offline cases can report frames=1 after full decode/reencode/validation (callback/framing/control cases report frames:null and cannot establish decoder success), and outputChunkMask is independently derived by the parent scanning captured output, never taken from arbitrary child fields. Stats range/partition checked independently; close tuples only valid logical OK/CORRUPT/LEAK and equal returned or CLEANUP_UNCONFIRMED. Failed close/final contradictions reject INVALID_FRAME, never become healthy by exit. Every received final, including a negative, must agree with actual output length/checksum. Success requires PNG_OK, valid close/output checks and<=65536 output bytes. Failures before WRITE_OUTPUT require zero output; a recorded I/O/cleanup failure after WRITE_OUTPUT can have bounded partial output, but remains failed and its bytes are discarded. Missing final due to timeout/overflow/process failure is already failure and cannot become healthy; test explicit partial-write controls separately. Test the exact captured path with fixed Node child scripts, not only injected parser JSON.

- [ ] **2. Preserve physical ownership semantics from reviewed experiment without changing its files.** New supervisor captures fixed helper path/argv, shell:false and empty env, private0700 artifacts. Sender byte limits and receiver checks precede parse/retention. Retain child/streams until actual exit AND process/stdout/stderr/fd3/fd4 close. SIGKILL attempts do not satisfy the latch; output/diagnostic callbacks after the monotonic deadline cannot change a failed receipt. Missing exit/fd closure is CLEANUP_UNCONFIRMED with references retained and no second spawn/cleanup. Spawn/error handlers consume all async errors and do not synthesize exit from PID absence. Test-only controlled delayed/held-fd children demonstrate both real events and explicit unknowns; do not fake release to make tests exit.

- [ ] **3. Red/green manual acceptance commands, serial only.**

```sh
node --test --test-concurrency=1 scripts/fixtures/native-png.test.mjs
node scripts/qualify-native-png.mjs
node --check scripts/qualify-native-png.mjs
node --check scripts/fixtures/native-png.test.mjs
git diff --check
```

The fixed CLI runs one closed selected batch<=128 cases, no command/path/allocator selectors. Manual batch definitions name exact cases; a future additional coverage batch is a separately reviewed fixed catalog, not arbitrary external input. Record red failing assertions/status, final tests/case counts and code distribution separately. Expected negatives retain PNG_*/arena/cleanup failure codes. A passed rejection test is not successful decoding.

- [ ] **4. Verify shutdown/output contradictions and qualification boundaries.** Controls: kill ACK without exit, actual exit missing fd4 close, process close before other pipes, late final/output, signal/nonzero exit,0..65537 diagnostic/output boundaries, malformed/foreign/repeated final, valid-looking final after failed close, undeclared byte/checksum mismatch on normal/negative/injected cases, ignored promise/stream rejection, overlapping run and premature cleanup. Output remains held until full proof; cleanup cannot erase logical failure. Record exact physical event counts, timing and retained unknown resources, not PID/timeout claims. No remote disconnect, OS sandbox or arbitrary descendant proof follows.

- [ ] **5. Reproducibility/baseline report and final checkpoint.** Record original/archive/config/patch/per-file/license/compiler/SDK/binary hashes, exact explicit flags/unit list and local alteration notices; check no system -lz/-lpng resolves. List every selected allocation site and scratch object/lifetime, peak old+new frames, all fault coverage and untested paths. Review generated stack/call graph/readonly sections and libc/TLS/loader/lazy init separately; unknown baseline or work arrays still outside arena blocks capability, not hidden in a measured RSS average. Store only bounded private synthetic bytes/tool logs. Final report must say offline profile only, real service decoder remains unavailable. Commit then stop; no Task6, JPEG, download, service wiring or deployment follows automatically.

## Excluded full-feature gates and existing adapter mismatch

The existing `src/inbound-image-validation.mjs` consumes `decoder.normalize({inputFd,outputFd,expectedFormat,mode,maxWidth,maxHeight,maxPixels,maxOutputBytes,toolMaxEdge,toolMaxBytes,deadlineMs,signal})` and currently insists on `transformVersion:'fixture-v1'` plus complete/decoded/metadataStripped/orientationApplied/noTrailingData/encoderDerived booleans. That fake orchestration boundary is **not** a license to spoof those booleans or call this helper production compatible. This plan exports no normalize implementation and does not modify that module.

A later root-assigned adapter needs actual module provenance, fd ownership/cancellation receipts, authority checks across awaits and a reviewed transform/profile version; JSON from an arbitrary child/fake facade cannot confer capability. PNG EXIF orientation, ICC/color policy, scaling/rotation/tool rendition, larger authorized encoded fd budgets and JPEG/common interfaces require explicit later source/hostile-byte review through root. Metadata refusal in the narrow profile is a fixed unsupported result, not a claim to have repaired or normalized all legitimate images. All eight orientation transforms, invalid ICC/TIFF metadata,600000-byte rendition and1048576-byte JSON/base64 limits remain mandatory tests before that broader capability is proposed. No new user technical choice or OS-profile/sandbox action is requested.

## Plan self-review / current evidence

Spec coverage is mapped to source capsule and scratch closure (Task1), exact framing/consumption (Task2), full pixels/fresh encode (Task3), real resource receipts/baseline/report (Task4). This document supplies fixed files, pins, private APIs, failure rules, red/green commands and review stops. It deliberately records narrower iCCP/eXIf/output compatibility instead of claiming full image-service acceptance. No implementation/test/native build/old experiment was run for this docs dispatch. Root reviews this proposal and assigns one bounded task at a time; do not execute this plan automatically.
