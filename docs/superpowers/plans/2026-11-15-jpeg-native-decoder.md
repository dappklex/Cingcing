# JPEG Native Decoder Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `superpowers:executing-plans` to implement this plan task-by-task only after root assigns implementation. Steps use checkbox (`- [ ]`) syntax. This documentation assignment does not authorize execution or delegation; root coordinates the separate PNG/zlib work and reviews each later implementation increment.

**Goal:** Qualify one finite, full-frame JPEG decode/orient/scale/fresh-encode helper whose covered working allocations stay inside one exact 268435456-byte arena, without activating it in the product.

**Architecture:** Immutable libjpeg-turbo3.2.1 with audited project-owned allocation/error/I/O overlays and mandatory slow/fast AC strictness guards. One joinable worker executes all codec work on its arena-charged8MiB stack; reported mechanics do not qualify this future codec callgraph. The single native child/parent retains fixed work/time/output and actual-disposal requirements. Project-controlled static storage review precedes first helper/codec execution; final binary/link/compiler evidence follows an authorized build before qualification. System internals are trusted UNQUANTIFIED dependencies, not a compiled all-platform baseline proof.

**Tech Stack:** C11; pinned libjpeg-turbo static sources; fixed reviewed compiler/SDK/CMake toolchain; a manual Node child supervisor and serial fixture tests outside the ordinary product test glob. No TurboJPEG, ImageIO, external image service or implicit fallback.

## Global Constraints

- Status: **root-directed platform-trust revision PROPOSED for independent review; no JPEG task assigned.** The [source audit](../reports/2026-11-15-jpeg-source-audit.md) is source evidence, not a working codec. Root must review this revision before assigning Task1; no source acquisition/build/native execution occurs here.
- Pin **3.2.1 / `7b4993786d856cbccabfc0ed2f923ba000e326cc`**. Archive digest reported by the official release API: `c27ad72a68da151177929aa969ae773a2da5ac2af9ce946079314fdac8cece7f`. Archive/signature have not been independently verified here. Exact immutable source/line links and license/advisory lookup 2026-11-15 are in the audit.
- Arena quantity and ownership are the [reviewed memory contract](../specs/2026-11-15-native-image-memory-contract.md): one 268435456-byte mapping, prefix 128, block header 64,64-byte spans, all input/pixel/metadata/transform/encoder/output work and allocator fragments charged. No heap fallback, second mapping, codec backing file or payload-plus-overhead cap.
- The canonical arena pair has allocator-only source acceptance below (root3739da6+c446d93 / d64af66), fixed4096/1024, unchanged API/enum/eight stats/quantity/layout. Consume the exact accepted hashes, no derivative. Old64-attempt and stack/AS experiments stay unchanged. [Stack mechanics](../reports/2026-11-15-arena-owned-stack-qualification.md), rootbb5438c+d5df1e6, qualify only the reported host/placement/guards/join.
- ALL native project/codec input work,8388608-byte worker stack/guards/alignment/metadata, I/O/frames/scratch and old+new peaks remain in one268435456-byte arena. Main only finite fixed scalar/control/readonly storage with known sizes/counts and bounded callgraph/stack use; no extra project user threads or purposeful platform heap/TLS/cache for work. System pthread control/TLS/dyld/libSystem/lazy internals are trusted UNQUANTIFIED installed-OS size/count/error-path/total dependencies. No whole VM/RSS/baseline+256, corruption/concurrency/descendant containment claim; no automatic alternative/migration/permission architecture.
- Full main-frame decode, not a header, EXIF thumbnail or decoder-scaled preview, precedes transform/encode. Input<=10000000 bytes; dimensions1..8192 each; checked pixel product <=20000000. Decode at full resolution. Output normalized<=10000000 bytes; tool longest edge<=1600 and encoded bytes<=600000. Existing1048576-byte JSON/base64 envelope remains a separate later transport limit.
- Whole operation has one fixed5000 ms monotonic parent deadline starting before spawn; no deadline refresh or retry. Timeout, kill ACK, rejected result or final JSON cannot release physical ownership. Actual captured exit, process close and every owned pipe/FD close are required. Late messages cannot restore success.
- Memory-route dependency: original proposal c63cd73 is followed by the reviewed synthetic stack report (rootbb5438c+d5df1e6), not a platform-baseline proof. The future codec adapter consumes charged stack/guards/slop and still needs its actual project inventory/build/lifecycle evidence; no adapter/native task is assigned by this revision and no default-stack or scratch fallback is enabled. Entropy strictness remains independent.
- First supported JPEG subset: SOF0, 8-bit Huffman, one scan, grayscale or unambiguous three-component YCbCr, strict complete framing. Unsupported images are refused explicitly. Warnings, truncation and metadata inconsistency are failures. Silent AC run recovery requires an explicit hash-bound fatal patch in both slow and fast paths; warnings-fatal and full-frame/EOI checks alone are insufficient.
- No whole-process VM/RSS, baseline+256, native-corruption, concurrency or descendant confinement guarantee. Unknown PROJECT work/stack placement blocks qualification; system TLS/lazy/runtime internals remain trusted UNQUANTIFIED rather than required to become fixed. No new OS/cloud/user-permission architecture.
- Initial implementation is manual/offline qualification only. No existing parser/main/runtime/context-worker/provider/tool inventory, schema, package loader, plugin build or deployment changes. No real credentials, customer files, network/model calls or production activation. Future synthetic fixture generation and building require the separate implementation assignment, not this documentation task.

## Current seam and honest integration limit

`src/inbound-image-validation.mjs:81` currently invokes a trusted injected decoder and then checks complete/decoded/metadata/orientation/consumption booleans, bounds, output magic and `transformVersion === "fixture-v1"`. Its tests exercise fake decoders; that version check must not be bypassed or relabelled as real JPEG proof. The future manual supervisor implements the same **operation shape** below, with a distinct `jpeg-3.2.1-arena-v1` version. Initial tests consume it directly. Mounting that version in A2 validation and exercising its full cache/authority lifecycle is a separate reviewed adapter change, outside these tasks.

```js
// Trusted manual constructor only; there is no IPC/model/path/limit selector.
const q = await createJpegQualification(); // compiles fixed pin into private temp dir
const decoder = q.decoderPort();
const op = decoder.normalize({
  inputFd,
  outputFd,
  expectedFormat: "jpeg",
  mode: "image", // or "tool"
  maxWidth: 8192,
  maxHeight: 8192,
  maxPixels: 20000000,
  maxOutputBytes: 10000000, // exactly 600000 in tool mode
  toolMaxEdge: 1600,
  toolMaxBytes: 600000,
  deadlineMs: 5000,
  signal,
});
// normalize returns synchronously; abort cannot await a codec/model result.
// op = { result: Promise<NormalizedOutput>, abort(): void,
//        settled: Promise<{closed: true}> }
```

Reject unknown fields/limits/mode/format before spawn with a fixed logical failure; do not turn this signature into caller configuration. `result` only resolves after valid codec/output/arena receipts AND physical cleanup. It may reject earlier on deadline, with `settled` still pending; neither releases the owned record. `settled` resolves only after all physical facts; failure to confirm stop retains the record and blocks cleanup/reuse. A failed abort, arena leak or output contradiction stays failed after later physical close. A subsequent `q.cleanup()` may retry unfinished disposal evidence, not rerun decoding.

`NormalizedOutput` is the exact own-data record:

```js
{
  inputFormat: "jpeg", format: "jpeg", mimeType: "image/jpeg",
  width, height, frames: 1, bytes,
  complete: true, decoded: true, metadataStripped: true,
  orientationApplied: true, noTrailingData: true, encoderDerived: true,
  transformVersion: "jpeg-3.2.1-arena-v1"
}
```

These fields summarize validated native facts; a child's assertion alone cannot establish them. Parent checks exact input/output FD identities and final size, independently bounds receipts, and validates logical-close and output consistency. The manual supervisor does not claim model image acceptance or enable provider `images=false`.

## File map and ownership

All paths here are future files. There are no new source/test files in this documentation commit.

| File                                                               | Single responsibility                                                                                                                                                   |
| ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `native/image/arena-v1.h`, `native/image/arena-v1.c`               | Consume only accepted allocator-only hash pair below, fixed4096/1024; no private derivative or limit change                                                             |
| `native/image/jpeg/pin.json`                                       | Commit/archive/source/patch/license hashes, selected translation units, option manifest and toolchain provenance                                                        |
| `native/image/jpeg/CMakeLists.txt`                                 | Private explicit static target and overlay composition; no product install target                                                                                       |
| `native/image/jpeg/memory.h`, `memory.c`                           | Eight jmemsys backend entry points, first-init arena context and explicit charged allocations                                                                           |
| `native/image/jpeg/worker-stack.h`, `worker-stack.c`               | Conditional thin adapter to root-qualified shared stack mechanics; all codec work on one charged joinable worker, never an independent unqualified stack implementation |
| `native/image/jpeg/error.h`, `error.c`                             | Fixed fatal/warning callbacks, setjmp/longjmp unwind and initialized-object destruction                                                                                 |
| `native/image/jpeg/framing.h`, `framing.c`                         | Complete JPEG marker/scan framing and bounded EXIF/metadata policy                                                                                                      |
| `native/image/jpeg/io.h`, `io.c`                                   | Arena input source and bounded output-FD destination; no FILE or memory-destination helper                                                                              |
| `native/image/jpeg/transform.h`, `transform.c`                     | Full-frame RGB orientation and one deterministic aspect-preserving tool downscale                                                                                       |
| `native/image/jpeg/job.h`, `job.c`                                 | One decode/transform/new-encode pipeline and fixed logical result                                                                                                       |
| `native/image/jpeg/child.c`                                        | Fixed control protocol, borrowed fd3/fd4, one job and bounded numeric receipts                                                                                          |
| `native/image/jpeg/test-driver.c`                                  | Closed-case native assertion/fault driver; test variants never accepted from product inputs                                                                             |
| `native/image/jpeg/patches/0001-strict-ac-run.patch`               | Mandatory hash-bound slow/fast AC nonzero-run and ZRL fatal bounds, including discard branches; preserves notices and marks changes                                     |
| `scripts/qualify-jpeg-native.mjs`                                  | Manual fixed-source compiler/child ownership supervisor; no network/install/source-path override                                                                        |
| `scripts/fixtures/jpeg-native-cases.mjs`                           | Closed synthetic fixture catalog, input hashes, expected outcomes/golden pixel landmarks and provenance                                                                 |
| `scripts/fixtures/jpeg-native.test.mjs`                            | Serial manual protocol/allocation/framing/pixel/FD failure matrix                                                                                                       |
| `docs/superpowers/reports/2026-11-15-jpeg-native-qualification.md` | Future actual measurements, pin/toolchain/binary/project-storage and platform-trust ledger and remaining failures; not created now                                      |

The build expects the fixed private cache `native/image/jpeg/.private/upstream/7b4993786d856cbccabfc0ed2f923ba000e326cc` containing the exact verified release (untracked0700 staging, no symlink/path override); it never fetches as an implicit build step. No vendor tree/license copies or compiled binaries enter this documentation commit. Later distribution must include retained upstream notices/README.ijg, modified-file notices and required IJG product attribution; source cache and emitted private artifacts have0700 directories/0600 files.

## Native internal interfaces

These are private C interfaces, not public authority inputs or arbitrary pointer/command protocols. `JpegJob` lives in the arena and includes both JPEG structs, custom error/source/destination managers and bounded scratch. The only outside-arena copies are fixed scalar ABI/control snapshots subject to the project-controlled storage ledger; finite readonly tables also require known size/count and callgraph evidence. No global/TLS context registry. On the conditional preferred route, all public native calls execute in the same charged worker; bootstrap main handles scalar lifecycle control only. All public native calls establish a fresh live error-unwind frame; an arena-resident jmp_buf does not extend the lifetime of a returned C stack frame.

```c
/* job.h; includes arena-v1.h and fixed stdint/size declarations */
typedef struct JpegJob JpegJob;
typedef enum { JPEG_IMAGE = 1, JPEG_TOOL = 2 } JpegMode;
typedef enum {
  JPEG_OK = 0, JPEG_INVALID_FRAMING, JPEG_UNSUPPORTED, JPEG_METADATA_INVALID,
  JPEG_DIMENSION_LIMIT, JPEG_INPUT_LIMIT, JPEG_ARENA_FAILURE, JPEG_ARENA_LIMIT,
  JPEG_CODEC_FAILED, JPEG_OUTPUT_LIMIT, JPEG_IO_FAILED
} JpegCode;
typedef struct {
  uint32_t input_width, input_height, width, height, orientation;
  uint32_t frames; uint64_t consumed_bytes, output_bytes;
} JpegFacts;
JpegCode jpeg_job_create(Arena *, JpegJob **);
JpegCode jpeg_job_run(JpegJob *, int input_fd, int output_fd,
                      JpegMode, JpegFacts *);
JpegCode jpeg_job_destroy(JpegJob **); /* frees context last, no arena_close */
/* framing.h */
typedef struct {
  uint32_t width, height, components, orientation;
  uint64_t eoi_end, metadata_bytes;
} JpegFrame;
JpegCode jpeg_frame(JpegJob *, const uint8_t *, size_t, JpegFrame *);
/* io.h */
JpegCode jpeg_bind_input(JpegJob *, const uint8_t *, size_t);
JpegCode jpeg_bind_output(JpegJob *, int fd, uint64_t byte_cap);
/* transform.h: output allocations are owned by job and charged together. */
JpegCode jpeg_orient_rgb(JpegJob *, uint32_t orientation);
JpegCode jpeg_scale_tool(JpegJob *);
```

Custom backend definitions must match pinned `src/jmemsys.h`, including jpeg_get/free_small, jpeg_get/free_large, jpeg_mem_available, jpeg_open_backing_store, jpeg_mem_init and jpeg_mem_term. The first allocation is `jpeg_get_small` inside `jinit_memory_mgr`, before public hooks exist; `client_data` is preserved by both Create routines ([immutable initialization evidence](../reports/2026-11-15-jpeg-source-audit.md#3-allocationlifetime-audit-from-the-first-instruction)). `jpeg_job_create` allocates and sets `err`/`client_data` before Create, and the error jump target is installed before even version/size checks. No late-hook workaround is permitted.

## Finite format/metadata/transform policy

### Framing and codec agreement

1. Read the exact input FD size,1..10000000, into arena storage using checked bounded pread; compare identity/size before and after reading. No mmap or implicit input copy outside the arena. No leading bytes before SOI or bytes after the genuine final EOI, including whitespace.
2. One SOF0 and one SOS. Grayscale component ID1 at1x1; YCbCr IDs1/2/3, chroma1x1, Y sampling1x1,2x1 or2x2. One scan contains every frame component exactly once, baseline spectral parameters0/63/0. Reject unsupported SOF, DNL, DAC, hierarchical/differential markers, conflicting color declarations, CMYK/YCCK and progressive/multi-scan data. Validate table IDs/counts/segment lengths and restart interval/sequence; never resynchronize by ignoring a warning.
3. Marker traversal is length-aware. Inside entropy data handle FF00 stuffing, legal fill and RST0..7 according to DRI; do not treat an SOI-shaped byte sequence inside a length-delimited APP segment as a second JPEG. Reject unexpected markers/second SOS/SOF/EOI, top-level concatenation and MPO `MPF\0` APP2. APP/COM are accepted only before SOS in this subset. No prefix/tail is ignored.
4. **Mandatory semantic prerequisite:** apply and qualify the strict AC-run overlay below before claiming full-frame validation. The pinned decoder can silently map an out-of-block AC run into coefficient63 without a warning. Neither CHECK_BIT_BUFFER nor complete rows/exact EOI detects that semantic repair. The custom source never inserts EOI or returns suspension on unexpected EOF. Header values must match the framer. Read every main-image scanline at full input resolution with `scale_num=scale_denom=1`, `JDCT_ISLOW`, RGB, no crop/skip/quantizer/buffered mode. Check actual returned rows, all warnings fatal, then finish to EOI. Compare the source's consumed offset and complete framed EOI end to exact input size; a successful `jpeg_read_header`/`jpeg_finish_decompress` alone is insufficient.
5. Decoder output is one full RGB buffer with checked `w*h*3`; its lifetime continues until all transforms using it finish. Destroy decoder state and release compressed input only after successful finish/consumption checks. No thumbnail decoding or partial-frame shortcut even for1600-edge output.

### Required AC strictness patch and actual branch coverage

The immutable pin's [slow path603–645](https://github.com/libjpeg-turbo/libjpeg-turbo/blob/7b4993786d856cbccabfc0ed2f923ba000e326cc/src/jdhuff.c#L603-L645) and [fast path701–735](https://github.com/libjpeg-turbo/libjpeg-turbo/blob/7b4993786d856cbccabfc0ed2f923ba000e326cc/src/jdhuff.c#L701-L735) do not reject an AC run that reaches zigzag64. [jutils45–69](https://github.com/libjpeg-turbo/libjpeg-turbo/blob/7b4993786d856cbccabfc0ed2f923ba000e326cc/src/jutils.c#L45-L69) pads its natural-order array with16 extra entries whose value is63, specifically for recovery. This policy is incompatible with the proposed strict decoder, independently of how working memory is stored. Original `jdhuff.c` SHA-256 is `712ecd1b7e2b520ce0648cb742f1dad89f675ab8871dc054227cb28aed84b377`; `jutils.c` SHA-256 is `70c0ba2953ca8f4abd6858d8ed71aa3266f37d529313b8e0cdfa0d1a43e31b2e`. The future patch ledger must verify these preimages and record exact patch/postimage hashes; a shifted/mismatched source cannot silently receive the overlay. No patch file is created by this documentation correction.

For each AC iteration, preserve the loop's current `1<=k<=63` invariant. Before a nonzero AC symbol consumes amplitude, advances k or indexes/writes the natural-order array, require `r <= 63-k`; otherwise fatal JPEG_INVALID_FRAMING. For0xF0 ZRL, require `16 <= 64-k`; k48 is legal (zeros48..63, then loop increment to64), k49 is not (would include64). Keep legal0x00 EOB and valid completion immediately after coefficient63; a blanket reject of k==64 after loop increment is wrong. Apply these rules to both slow and fast storing branches and their discard branches before lookup/write/skip. Use the existing fatal callback, not WARNMS, clamping, padded-index acceptance, suspension or slow fallback. Any partial output remains unavailable and unpublishable; actual cleanup cannot rewrite the failure.

Future fixed fixture catalog (generated only under the later implementation assignment): grayscale baseline, explicit DC table with category0 code0 length1, AC symbols `[0x00,0xF0,0xF1,0xE1,0x01]` assigned canonical length3 codes000..100, legal amplitudes1, checked segment lengths/stuffing/end padding and genuine single EOI. Nonzero63-valid sequence is F1,F1,F1,E1 (indices16/32/48/63);64-invalid is four F1 (16/32/48/64). ZRL-exact-end is F1,F1,E1,F0 (next k48 before16 zeros); ZRL-overrun is F1,F1,F1,F0 (next k49). Add ordinary EOB and last-coefficient-without-extra-EOB positive controls. These are static symbol descriptions, not images run or a substitute for future actual decoder tests.

The [actual selector767–805](https://github.com/libjpeg-turbo/libjpeg-turbo/blob/7b4993786d856cbccabfc0ed2f923ba000e326cc/src/jdhuff.c#L767-L805) requires buffered bytes>=512\*blocks_in_MCU, no restart interval and no unread marker for fast. Use a fixed 1024x8 grayscale frame (128 one-block MCUs), no restart, dense valid neighboring blocks (63 symbols0x01/amplitude1 per block). A compile-time **test-only** source window 1 byte forces the real slow path at MCU0/64/127 of that frame; separately use window 8192 bytes for the fast controls. Their 253 bits/block provide >512 remaining bytes at target MCU0 and MCU64 (zero-based) without trailing junk; place each malformed/valid-neighbor pattern there. Record actual entry bytes/blocks/restart/marker and fixed counters at the real slow/fast entry and specific fatal guard, plus target/rejected MCU ordinal and maximum actual lookup index. Tests require the **offending guard** to fire in the selected branch, not merely fast entry followed by slow fallback at EOI. A last-MCU single-block remainder naturally falls below512; qualify that through actual slow execution rather than appending illegal tail bytes to fabricate fast coverage. The exact complete fixture bytes/hash and observed entry counts must be reported at implementation time; an unexpected branch is a failing/uncovered case, never `fastCovered:true` supplied by a fixture. Closed compile-time native driver cases also exercise the actual storing/discard guards with real decoder state and MCU_data NULL for discard, recording those as internal branch tests separately from full-frame RGB results; they expose no arbitrary pointer or runtime selector.

### EXIF, ICC and discarded data

This is a proposed supported subset backed for its exact layout by [pinned CIPA2024 / Exif3.0 primary evidence](../reports/2026-11-15-exif-layout-evidence.md), SHA-256 `0ae2ad6094748979560dd665abe25e5c80e134492a8ce1a5af607ed152ae1f80`, with printed/PDF section pages and future endian/orientation/pointer fixtures. The narrow layout research gap is closed; full/current Exif compliance and parser behavior are not claimed. All numeric metadata bounds and strict duplicate/overlap/thumbnail/type refusals below are our product policy; standard-permitted UTF-8 type129 and thumbnails remain unsupported.

- Aggregate APP/COM payload<=262144 bytes, each segment payload<=65533, at most 64 APP/COM segments; arithmetic is checked before inspecting/copying. No source payload is emitted, logged or interpreted as a path/URL. APP0 JFIF/JFXX and APP14 Adobe declarations are bounded/checked; reject JFXX embedded thumbnails and any transform inconsistent with the finite grayscale/YCbCr policy. No metadata-derived libjpeg color-space fallback.
- At most one Exif APP1. Parse TIFF endian marker and magic 42, offsets relative to TIFF start and type-size/count/range with checked arithmetic. Maximum 32 IFDs, depth 4,256 total entries, iterative traversal/visited offsets in the arena. Supported TIFF field types1,2,3,4,5,7,9,10; reject unsupported types, cycles, overlap into directory structures, out-of-segment values, invalid pointers/counts and truncated metadata. Structural checks cover discarded GPS/Exif sub-IFDs as well as the orientation-bearing IFD; discard does not license unchecked pointer traversal.
- Orientation is IFD0 tag 0x0112, typeSHORT, count 1, value 1..8. Duplicate orientation, conflicting placement/value or malformed Exif is fatal. No Exif or a structurally valid Exif with no orientation means1. First profile refuses nonzero IFD1/thumbnail references rather than claiming to validate a separate thumbnail frame. GPS/text/maker data remains bounded opaque data once its storage span is checked; no maker-note interpreter or recursion into unknown vendor formats.
- ICC APP2 chunks: bounded header/sequence/count consistency, unique chunk index, total profile<=262144 and within aggregate metadata cap. Do not call jpeg_read_icc_profile or a color-management library; strip ICC and state that output is not ICC color-managed. Non-ICC/non-MPF unknown APP2 payload may only be bounded-and-discarded if it does not alter accepted color semantics; no parsing into an image. XMP/COM text is discarded with length validation, never XML parsed or copied. MPF is refused rather than stripped to execute only a first frame.
- Fresh encoder copies no APP/COM/ICC/Exif/GPS/XMP/source markers. Its own minimal JFIF header is allowed and checked. Output orientation is physically applied pixels, not a copied orientation tag or a receipt assertion.

### Orientation, scale and encode

The test oracle uses asymmetric synthetic colored landmarks; output is compared with a documented lossy tolerance, not hash equality to a different JPEG implementation. Orientation 1=identity,2=horizontal mirror,3=180°,4=vertical mirror,5=transpose,6=90°clockwise,7=transverse,8=270°clockwise;5..8 swap dimensions. Use explicit checked index mappings into an arena-allocated destination; both old/new buffers remain charged until confirmed no longer used. Identity may retain the same buffer, not allocate a hidden copy.

For tool mode only, after full decode/orientation choose `scale = min(1,1600/max(w,h))`; output width/height are `max(1,floor(original_dimension*scale))`, with exact integer rational arithmetic and longest edge<=1600. Use a deterministic area/box resampler with checked integer accumulators/weights in arena scratch, no unbounded kernel caches. Normalized mode keeps oriented full dimensions. Encode a new baseline YCbCr JPEG with fixed4:2:0 sampling, quality 90 normalized/85 tool, integer DCT, no optimize/progressive/multi-image, no source metadata. A fixed64KiB arena output chunk writes to the bound destination; exact-cap bytes may succeed, cap+1 fails without a quality retry. A small source may still exceed its output budget: fail closed.

Peak estimates such as input 10 MB + two 20 MP RGB buffers 120 MB + tool<=7.68MB are only planning arithmetic; codec tables/strip buffers/alignment/fragmentation and realloc peaks are additional charged work. They do not prove every admitted geometry fits 256 MiB. Retain bounded exhaustion, not a larger arena or dimension-dependent uncharged stack workspace.

## Shared allocator prerequisite — root assigns separately, not a codec task

**Canonical shared arena source accepted (root,2026-11-15):** `native/image/arena-v1.h/.c` is accepted allocator-only under root3739da6+c446d93 / d64af66, per the [source acceptance report](../reports/2026-11-15-shared-native-image-arena-v1.md#root-source-acceptance). Exact SHA256 h `6acc8ef5d38f3d31dedb33c4db52b3c1c601bdc2768d8a47b46dc22a6622cb3d`; c `29ef20c0036a34afbddead4eb60102e62dff87c4d7255ad2efedd755e2f71d36`. Both codecs consume this same pair and original API/enum; no private copy/derivative or new limits. This prerequisite's source acceptance is complete, but no codec Task1 is assigned and no project/codec/platform baseline gate is thereby passed. Existing64-attempt allocator and stack/AS experiments stay byte-identical.

Capacity/layout remain exactly268435456 bytes, prefix128, block header/alignment64, all eight scalar stats unchanged; checked arithmetic, charged metadata/slop/fragments, zero-size refusal, coalescing and simultaneous old+new realloc peaks remain mandatory. Compile-time fixed limits are **4096 valid admitted allocation attempts and1024 simultaneous live blocks**, not runtime flags/fields. Admission and inspect must agree: `allocation_attempts<=4096`, recomputed `live_blocks<=1024`, `denied_attempts<=allocation_attempts`, with the existing partition/layout checks. The attempt/denied/peak counters are monotonic; live byte/block gauges track the real partition. No allocation-history heap/list or growing metadata.

After valid size/alignment/arithmetic checks, an exhausted attempt budget refuses call4097 with `ARENA_EXHAUSTED` before incrementing counters; attempts stay4096, with no reset/wrap. Within that budget, increment the attempt counter **before** the live-cap check: a request for live block1025 refuses `ARENA_EXHAUSTED` and increments denied too, preserving existing live objects/bytes. Freeing a block permits another allocation only if the attempt budget remains. A grow-realloc must acquire its new block while the old block is live, so the live cap can refuse it without changing the old data/pointer. ArenaCode maps privately to PNG_ARENA_LIMIT / JPEG_ARENA_LIMIT; do not add enum variants or expose caller-selected limits. Reset is possible only through a new legitimate Arena/child after real disposal, never a reset method or retry workaround.

The shared prerequisite's literal boundary tests cover attempt4096/4097, live1024/1025 (with available byte capacity), live-denial counter consumption, free-one/reallocate, denied grow-realloc preserving old data, unchanged inspect/partition after every refusal, exact payload268435264/+1, zero/overflow, fragmentation and old+new peaks. Matching cap constants appear in admission **and** invariant checks. Codecs retain consumption/bridge tests but cannot qualify or fork this prerequisite themselves. No codec task is implicitly assigned by this decision.

## Task 1: Reproducible pin, private target and fail-closed harness

**Prerequisite:** accepted canonical source hashes below, independent root review of this [platform-trust revision](../reports/2026-11-15-native-image-platform-trust-boundary.md), then a separate Task1 assignment. The old all-platform quantitative closure gate has not passed; it is explicitly narrowed. Source-capsule creation does not require a nonexistent final codec binary. All actual project storage/callmap/stack-use gaps must close before first codec/helper native execution; incomplete later units may leave a pin-only deliverable explicitly execution-blocked.

**Files:** Create `native/image/jpeg/pin.json`, `CMakeLists.txt`, `test-driver.c`; `scripts/qualify-jpeg-native.mjs`; `scripts/fixtures/jpeg-native-cases.mjs`, `jpeg-native.test.mjs`. Later tasks extend these same files.

**Interfaces:** `createJpegQualification()` has no arguments and returns `{decoderPort(), runCase(caseId), saveReport(), cleanup()}`. `runCase` accepts only exported readonly `JPEG_CASES` names; one captured child at a time, at most 64 runs/instance, no queued retries. Before Task5 it cannot expose a resolving decoder port. `saveReport` returns a fixed own-data summary with no source bytes/private paths/prose. A test-only closed-case native driver has no arbitrary command/pointer/address capability.

- [ ] Establish Task1's actual-capsule project inventory as source is created: selected vendor/config/project units, object/symbol storage/owner, finite outside-control/readonly sizes/counts, work-array arena/worker placement, init/error/destroy lifetimes, bounded static callmap/stack usage. No main-stack work buffer, TLS context/cache, extra project threads or unknown project allocation. Pure Node pin/manifest tests may run first; an authorized build can supply static compiler/import/stack facts, reconciled before helper execution. Missing Task2 project units are not imagined closed: pin-only Task1 can stop, and any later source extension updates this gate before its first execution. System internals are recorded separately as trusted UNQUANTIFIED, not required to become fixed/fully closed.

- [ ] Write tests that fail when pin/source/patch hash or fixed toolchain provenance is missing, source path escapes its private cache, or an unrecognized case/argument is accepted. Add an explicit pre-qualification `decoderPort` refusal. Example permanent test (the helper creates only bounded synthetic inputs in its private directory):

```js
import test from "node:test";
import assert from "node:assert/strict";
import { createJpegQualification } from "../qualify-jpeg-native.mjs";
test("unqualified build and caller override cannot open decoder", async () => {
  await assert.rejects(createJpegQualification({ binary: "/tmp/other" }), {
    code: "INVALID_INPUT",
  });
  // A separate closed-case fixture supplies an absent/mismatched source cache.
  // Its constructor must fail before spawn with CAPABILITY_UNAVAILABLE.
});
```

- [ ] Run `node --test --test-concurrency=1 --test-name-pattern='pin|override|unqualified' scripts/fixtures/jpeg-native.test.mjs`; capture a missing-module/incorrect-admission RED before implementation. Do not fake a successful codec merely to scaffold the harness.
- [ ] Implement strict own-data constructor/no-argument checks and fixed case inventory. Add the private target with the exact CMake options in the audit and NO_GETENV=1. Explicitly exclude stock jmemnobs/jdatasrc/jdatadst/jdicc/jcicc/jerror units; reject duplicate/unknown translation units and unreviewed dependency linkage. Omit TurboJPEG/tools/tests/PNG/zlib/SIMD/arithmetic. Record compiled-but-unreachable mode units; a mode not disabled by real upstream flags is not described as absent. This task can validate pin/target manifests without pretending the incomplete overlay links; real helper linkage starts only when its custom units exist.
- [ ] Verify the official archive digest/signature using a private temporary keyring with the upstream primary key fingerprint verified from official provenance; no global import. Check the checked-out tree commit and every used file/patch hash. If signing-key identity or archive/commit correspondence cannot be established, report CAPABILITY_UNAVAILABLE instead of inventing verification. Use C11 and explicit Release C flags `-O1 -DNDEBUG`; reject ambient compiler/CMake flag overrides. Record compiler/CMake/SDK executable identity/version, flags, target triple, explicit source/link maps and `SOURCE_DATE_EPOCH` chosen from the pinned commit. Never silently download/build with a different system toolchain. Byte-identical output is a measured result, not assumed from these flags.
- [ ] Rerun the same narrow command; expected positive pin acceptance only with exact verified artifacts, and fixed refusals otherwise. Commit the pin/harness scope with no product-build changes.

## Task 2: First-init backend, strict entropy and conditional charged stack closure

**Files:** consume-only `native/image/arena-v1.h/.c` at root's exact reviewed hash; create JPEG `job.h`, `memory.h/c`, `error.h/c`, `worker-stack.h/c` (conditional adapter only), `patches/0001-strict-ac-run.patch`; extend target/driver/manual tests/case catalog.

**Interfaces:** Preserve the memory contract's `arena_open/alloc/calloc/realloc/free/stats/close` signatures and enum exactly. Consume the accepted allocator-only fixed4096-attempt/1024-live-block policy and matching inspect checks without editing the shared module. `job.h` declares the native interfaces above; `memory.c` initially implements `jpeg_job_create`/`jpeg_job_destroy`, while Task4 adds `jpeg_job_run` in `job.c`. `jpeg_job_create(Arena*,JpegJob**)` installs context/error before Create. All eight pinned backend functions use `cinfo->client_data` to recover that arena, even while `cinfo->mem==NULL`. Assert selected pool ALIGN_SIZE<=64 and check all size_t/long/backend-size conversions; do not truncate an arena request into a smaller successful allocation. Backend mem_init returns a policy value without system allocation; mem_term does not unmap context. `jpeg_open_backing_store` is always a fatal fixed failure; mem_available is a hint, never the cap.

- [ ] Add closed-case REDs `bootstrap-context-oom`, `first-init-oom`, `pool-small-oom`, `pool-large-oom`, `virtual-no-backing`, `warning-fatal`, `codec-work-on-charged-stack`, `strict-ac63-neighbor`, `strict-ac64-reject`, `strict-zrl-exact-end`, `strict-zrl-overrun`, `arena-exact`, `arena-plus-one`, `attempt4096`, `attempt4097`, `realloc-old-new-peak` and `leak-close`. Check first-init failure at the initial manager allocation, not only allocations after replacing public hooks. Make physical cleanup and preserved logical failure independent assertions:

```js
test("first allocation refusal cannot escape to system heap", async () => {
  const q = await createJpegQualification();
  try {
    const r = await q.runCase("first-init-oom");
    assert.equal(r.code, "JPEG_ARENA_FAILURE");
    assert.equal(r.backendFirstAttempt, 1);
    assert.equal(r.fallbackCalls, 0);
    assert.equal(r.physicalClosed, true);
    assert.equal(r.outputBytes, 0);
  } finally {
    await q.cleanup();
  }
});
```

`backendFirstAttempt` is the library-backend ordinal, excluding the earlier arena context allocation; both still count toward the arena ceiling. `backendFirstAttempt` and `fallbackCalls` are fixed test-driver facts, not trusted production success proof; corroborate through source/link maps and compile-time interposition of direct allocation calls in the qualification target.

- [ ] Run the `first allocation|arena|charged stack|strict AC|ZRL|backing|warning` narrow test-name selection and record failures before implementation.
- [ ] Verify the exact reviewed shared module hashes and bind the private target/include list to `native/image/arena-v1.h/.c`; missing/mismatched hashes are CAPABILITY_UNAVAILABLE. Do not create or copy an allocator or change any cap. Consume its already-reviewed4096-attempt/1024-live-block boundary receipt and retain JPEG bridge controls proving ARENA_EXHAUSTED maps privately to JPEG_ARENA_LIMIT, existing allocations remain intact, and no fallback/reset is attempted. The shared prerequisite owns literal allocator boundary/invariant tests; this task must not claim to qualify that dependency itself.

- [ ] Implement custom error callbacks: no jpeg_std_error stock implementation, formatting, stderr, locale or exit. Own jpeg_std_error-compatible initializer supplies fixed callbacks; any warning is fatal. Keep one fixed error code, installed jump target and initialized-object flags in arena; destroy partial cinfo only when mem exists, never destroy context first. Re-arm setjmp in each still-active create/run/destroy invocation before any fallible codec call; never longjmp to a jump target whose function already returned. Keep cleanup flags in the arena and obey C setjmp/volatile rules for locals read after a jump. Never longjmp from a signal handler or across another thread. Preserve first logical failure through cleanup, including leak/corrupt/unmap failure.
- [ ] First consume root-reviewed successful synthetic stack qualification; absent/failed/unknown qualification keeps this route unavailable. The preferred adapter reserves checked stack payload `R=S+2*P+(P-1)` inside the one arena for S=8388608 usable bytes, two guards P each and alignment slop; the normal allocator header/rounding is additionally charged inside that same arena, where P is a checked supported page size. Verify explicit joinable attributes, actual stack range and same-worker setjmp/longjmp; no default-stack/malloc/second-mapping or silent manual-scratch fallback. Main finishes bootstrap before creation and performs no codec calls, body I/O, arena mutation/stats scan or shared bookkeeping writes while the worker may run. The worker owns all framer/init/decode/transform/encode/error/destroy work. For a created worker, actual join success precedes main's guard restoration and stack/control free; only a provably never-created worker permits the initialized setup-only unwind without join, with guard restoration still checked. Unknown creation/join or restore failure retains resources, forbids reuse, and uses parent actual-exit/all-FD disposal rather than claiming successful joined cleanup. This is a dependency on reviewed mechanics, not authorization to implement/rerun the synthetic experiment here.
- [ ] Retain the full per-site storage ledger: marker DHT/APP arrays, derived Huffman arrays, potentially nested encoder entropy buffers, full-size IDCT workspace and compiled/rejected alternative-mode arrays. Under qualified custom-stack execution they stay upstream automatic arrays but their actual activation records/peak depth must fit the charged worker stack; the FDCT workspace already uses pools and remains charged there. No uncharged main-stack work or hidden scratch migration. Generate a reachable-call manifest from Create, read/start/scanline/finish/destroy and compressor equivalents; classify every allocator/error/manager and rejected branch. No stock source/memory destination/ICC helper survives linkage.
- [ ] Implement `0001-strict-ac-run.patch` against the exact preimage hashes above, independent of stack-route success. Put the nonzero-run and ZRL fatal bounds before amplitude/index/store/skip in both slow/fast storing and discard branches, preserve legal block end/EOB, mark modified upstream notices and record postimages. Add test-only compile-time guard-site instrumentation with fixed scalar counters/MCU ordinals in the charged job, not a growing trace or a public runtime switch. The unpatched symbol-neighbor cases must first expose silent recovery, then patched cases must show the actual correct branch's fatal guard and no lookup>=64; no warning count is accepted as a replacement. No actual JPEG RED/GREEN is claimed by this document.
- [ ] Rerun the narrow matrix, injecting refusal at every reachable allocation index observed by each accepted bounded fixture. Exhaustion must yield no ready output and no fallback/backing file. The4096 ceiling is a ceiling, not permission to spawn4096 children per invocation: split the fixed fixture/allocation-index catalog into explicit serial batches<=64, without one resettable unbounded test queue. Record uncovered allocation indices honestly. Commit this independently reviewable closure increment.

## Task 3: Complete JPEG/EXIF framing before codec admission

**Files:** Create `framing.h/c`; extend `test-driver.c`, `jpeg-native-cases.mjs`, manual tests and pin patch/source hashes. No parser/main production edits.

**Interfaces:** `jpeg_frame(JpegJob*,const uint8_t*,size_t,JpegFrame*)` consumes an arena-resident bounded immutable buffer, returns one fixed enum and scalar facts. It never publishes pointers/resource keys/metadata and never invokes libjpeg/header repair. Scratch is arena allocated; no data recursion or growing JS metadata representation.

- [ ] Add RED fixtures with exact mutations: missing SOI/EOI, every segment-length off-by-one/truncated byte, corrupt Huffman table, FF00 and restart-boundary controls, legal APP embedded SOI bytes, trailing1byte/whitespace, two concatenated JPEGs, MPF signature, extra scan/frame, progressive/CMYK/12bit modes, conflicting JFIF/Adobe, malformed TIFF offsets/count products/cycles/duplicate orientation/IFD1 thumbnail, over 32 IFDs/depth 4/256 entries/64 APPs/262144 metadata bytes. Positive controls include no metadata and one well-formed orientation for each1..8; every refusal has a valid neighboring control. Fixed fixture bytes/hash/provenance stay in the closed catalog, never download a corpus on test execution.

```js
test("true EOI does not permit trailing or a second frame", async () => {
  const q = await createJpegQualification();
  try {
    assert.equal((await q.runCase("frame-one-valid")).code, "JPEG_OK");
    assert.equal(
      (await q.runCase("frame-tail-one")).code,
      "JPEG_INVALID_FRAMING",
    );
    assert.equal((await q.runCase("frame-mpf")).code, "JPEG_UNSUPPORTED");
  } finally {
    await q.cleanup();
  }
});
```

- [ ] Run `--test-name-pattern='frame|EXIF|metadata|orientation'` with the serial manual test command; capture REDs for the new semantics rather than just absent exports.
- [ ] Consume the exact CIPA artifact/hash and section/page map in the layout evidence report; mismatch or unresolved required field semantics is CAPABILITY_UNAVAILABLE, not permission to guess. Add its16 II/MM×orientation pixel-golden controls, inline/count/type/overflow and Exif/GPS/Interop graph cases; label product-boundary/thumbnail/type refusals separately from standard facts. Follow only schema-known pointer edges, never ordinary inline LONGs or vendor blobs. Implement iterative bounded parsing with checked ranges before pointer dereference; unknown/vendor contents remain opaque within validated spans. Correct the documented policy in the same reviewed increment if primary evidence contradicts it; do not claim all EXIF support.
- [ ] Implement complete marker/entropy framing and immutable scalar frame result. Classify unsupported markers deterministically. For limits test exact and+1 without spending codec work: a tiny fixed driver can call the framer with synthetic marker/table data while large declared geometries remain byte-small. It must not fake full decode as a JPEG success in the report.
- [ ] Rerun exact limits and neighboring positive controls; write source-to-test traceability for every framing/metadata rule. Commit this parser/profile scope separately before integrating decode.

## Task 4: Full-resolution decode, orientation, tool scale and fresh encode

**Files:** Create `io.h/c`, `transform.h/c`, `job.c`; extend Task2's `job.h` without duplicating create/destroy implementations; extend private target, driver/cases/manual tests and pin hashes.

**Interfaces:** `jpeg_job_run` consumes bound borrowed regular input/output FDs and a fixed JpegMode. No filenames, URL, resource key, quality or output-format option is accepted. Return JPEG_OK only if framing, full decode, EOI consumption, fresh output and all logical cleanup invariants hold. Its input/output byte counters are scalar facts; parent still validates the real FD.

- [ ] Add REDs for full-frame corruption after a valid thumbnail/header, all 8 asymmetric orientation results, non-square5..8 dimension swaps,5000x4000=20 MP versus5001x4000>20 MP, plus8192/8193 dimension controls,4000-edge tool downscale to1600,1pixel edge, normalized/tool budget exact/+1, truncated scan warnings, the63/64 and ZRL neighbor matrix above at first/interior/last MCU with actual slow/fast guard coverage, and output stale/extra/short-write/fsync faults. Positive full-frame color landmarks must be read back by an independent fixed oracle; merely requesting a real encoder or checking JPEG magic is insufficient.

```js
test("orientation 6 is applied to main pixels before fresh encoding", async () => {
  const q = await createJpegQualification();
  try {
    const r = await q.runCase("orient6-asymmetric");
    assert.equal(r.code, "JPEG_OK");
    assert.deepEqual([r.width, r.height], [24, 40]);
    assert.equal(r.mainRowsDecoded, 24); // input40x24, not EXIF thumbnail
    assert.equal(r.pixelOracleMatched, true);
    assert.equal(r.sourceMarkersRetained, 0);
    assert.equal(r.physicalClosed, true);
  } finally {
    await q.cleanup();
  }
});
```

The fixture fixes input40x24; the oracle checks top/right/bottom/left color landmarks after90°clockwise rotation, with pinned numeric lossy tolerance. Its parser must not treat the same codec's unchecked claim as an independent oracle. A separate raw RGB gold record and decode-only oracle build are test artifacts, not product fallback paths; their working memory and bounds are reported separately.

- [ ] Run the serial `orientation|full frame|dimension|tool|output` selection and capture REDs. For capacity exact/+1, drive the **same destination implementation** through the closed native writer driver with exactly600000/600001 and10000000/10000001 generated bytes; that is output-I/O boundary proof, not a claim those arbitrary bytes form a JPEG. Add actual valid JPEG controls below each cap and an actual codec over-budget negative.
- [ ] Implement custom source/destination managers. Use pread/pwrite loops with EINTR handled without changing limits/deadline; zero/short results checked, offsets/total overflow checked, buffer bounds fixed. A positive short pwrite is JPEG_IO_FAILED, not permission to publish the partial destination or retry a fresh encode; EINTR before a completed write may repeat the same bounded call without refreshing the deadline. Output must be regular, nlink1, initially empty, same dev/ino and size before/after. No stdio, malloc memory destination, temp backing, marker saving or ICC read helper. Final fsync plus fstat size must equal counted writes, mode cap and receipt; no ready partial output on any error. Parent repeats identity/size checks after child exit, leaving borrowed cache FD close to the cache.
- [ ] Require the exact hash-bound strict AC overlay and actual branch evidence first, then implement full-frame scanline loop/finish/source-consumption cross-check before image use; rows, fatal warnings and EOF alone are not sufficient. Apply all 8 index maps, full charged rotation peak, then rational area scale only for tool mode, then a newly initialized encoder with fixed settings and no copied metadata. Destroy encoder/decoder and free all job buffers before logical arena close. No automatic repair, file truncation to fit, re-encode-quality search or retry with another backend.
- [ ] Rerun positive pixels and all negative boundaries. Test late input size/identity mutation as refusal, not continued decode of a replaced FD/path; no symlink/hardlink/nlink weakening. Record all sampled peak/live/attempt counts, including any admitted geometry that correctly refuses due to real peak exhaustion. Commit this pipeline increment without exposing a product capability.

## Task 5: Physical child supervision and decoder-port qualification seam

**Files:** Create `child.c`; extend `qualify-jpeg-native.mjs`, tests/driver/cases. No edits to context-process/main/runtime/provider/HTTP/MCP inventories.

**Interfaces:** Native child consumes exactly fd3 input, fd4 output and one fixed scalar control frame; parent supplies fd handles, never paths. Parent decoderPort is the synchronous operation factory described above. Root's corrected arena controller is read as a protocol reference, not rerun/modified/copied blindly.

- [ ] Add REDs for hanging before header/after full decode/before final, child JSON success before exit, pipes pending after exit, result rejection while FD remains open, missing/contradictory close facts, leak/corrupt returned-close versus OK final, output1byte with declared0, late valid frame after timeout, invalid/repeated/missing request correlation and discarded Promise rejection. Add successful actual decode+exit+all-FD-close and failed decode+actual close controls.

```js
test("timeout does not fabricate physical decoder close", async () => {
  const q = await createJpegQualification();
  try {
    const r = await q.runCase("held-fd-after-timeout");
    assert.equal(r.code, "CLEANUP_UNCONFIRMED");
    assert.equal(r.reuseAllowed, false);
    assert.equal(r.outputPublished, false);
    assert.equal(r.ownerRetainedUntilClose, true);
    assert.equal(r.eventualPhysicalClosed, true); // controlled late close, not TTL
  } finally {
    await q.cleanup();
  }
});
```

- [ ] Run `--test-name-pattern='timeout|physical|receipt|late|discarded'` serial and record REDs with bounded held-FD fixture receipts. Never wait indefinitely for a deliberately paused test actor; the controller should reject truthfully while retaining the record.
- [ ] Implement one fixed monotonic5000 ms admission-to-finish deadline. Install all subscriptions/latches before input release. Abort synchronously fences success and signals only the captured child; no PID search/process-group kill/unrelated ownership. Observe rejected internal Promises without converting rejection into success. No automatic retry/resubmit, restart/adopt or queue after uncertainty.
- [ ] Use exact versioned numeric receipt schema, <=64 frames and512 bytes/frame, bounded stdout/stderr65536 bytes each; no paths, pointers, source bytes or arbitrary library prose. Use fixed numeric formatting without printf/locale/heap helpers; classify its finite fixed scalar control snapshots in the project-controlled ledger rather than hiding an image I/O buffer there. Separate fixed JPEG body code, arena logical close, returned close, output counters and native process exit; malformed/missing facts cannot pass. Fixed codes include INVALID_INPUT, CAPABILITY_UNAVAILABLE, INVALID_FRAME, WALL_TIMEOUT, OUTPUT_LIMIT, CHILD_FAILED, CLEANUP_UNCONFIRMED plus JPEG/arena enum outcomes. Do not replace an earlier logical error with later exit0/closed=true.
- [ ] Preserve corrected arena close semantics: OK iff no live work, LEAK iff work remains, CORRUPT preserved regardless of live count; returned close may retain CLEANUP_UNCONFIRMED; otherwise require allowed consistent code pairs. Actual successful arena unmap does not erase a logical leak. Require exact output bytes/size identity in every completed receipt, not only successful cases; overflow or partial data remains failed even after physical cleanup.
- [ ] Await captured exit AND ChildProcess close AND every owned pipe/dup close before settlement. fd3/fd4 are borrowed cache descriptors in the port and remain caller-owned; the child-owned copies die on actual exit, and parent-owned pipe/fixture copies need their own close acknowledgments. Do not invent stream close events for numeric inherited stdio. Manual fixture controller closes its own input/output handles before temp cleanup. If any close is unknown, reject cleanup with CLEANUP_UNCONFIRMED and retain its record; late acknowledgments may release resources but cannot publish a late image.
- [ ] Rerun timeout and negative-receipt controls and then actual small JPEG positives. Commit only after both logical and physical predicates are independently asserted.

## Task 6: Compiled closure ledger, licenses and bounded offline qualification

**Files:** Extend `pin.json`, private target/driver/manual tests; create the future qualification report. No new product wiring, authority tracker, grant, model capability or native image input admission.

**Interfaces:** `saveReport()` yields fixed source/toolchain/build/project-storage/platform-trust/matrix facts; test evidence never substitutes for a missing allocation route in the ledger. `decoderPort` may be used only in this unmounted manual qualification; product activation remains unavailable until a later adapter review.

- [ ] Add fail-closed ledger tests: unreviewed project/codec allocator/stdio/tempfile import, reachable working array outside the qualified charged stack/arena, missing or mismatched strict AC overlay, absent source hash, SIMD unexpectedly linked, stack-size unknown or source mode mismatch must refuse qualification. Include exact positive manifest neighbor. Example pure manifest assertion:

```js
test("unknown project allocation route cannot be hidden as platform baseline", () => {
  const bad = { ...reviewedFixtureManifest, unresolvedWorkingRoutes: 1 };
  assert.throws(() => validateQualificationManifest(bad), {
    code: "CAPABILITY_UNAVAILABLE",
  });
});
```

`reviewedFixtureManifest` is an immutable closed synthetic manifest exported by `jpeg-native-cases.mjs`; `validateQualificationManifest` is an exported pure helper in the manual supervisor, with an exact own-data schema. It does not manufacture child stop receipts or accept caller manifests at runtime. Raw link/stack ledgers remain private bounded artifacts; `saveReport` exposes digests and fixed counts only.

- [ ] Run the serial `ledger|baseline|manifest` selection and capture RED before adding the validator.
- [ ] Generate reachable TU/call/symbol/stack reports from the actual pinned compiled helper on its qualified charged worker stack. For every selected Create/init/marker/table/row/color/IDCT/FDCT/Huffman/finish/error/destroy path, record storage kind, allocation owner, size bound, lifetime, error cleanup and test/fault evidence. Check first-init and omitted stock helpers specifically. Audit generated wrappers/compiled-but-rejected modes and bounded call depth. No input-sized VLA/alloca or data recursion. Audit the active error-unwind frame and compiler setjmp behavior as well as normal call paths. Compiler spills and fixed stack frames require actual compiler-specific accounting, not source grep alone.
- [ ] Reconcile the project-controlled outside inventory against the final authorized binary: finite readonly tables and main scalar/control frames with actual sizes/counts, bounded reachable callgraph, compiler stack/spill evidence and source/config identity. All selected codec/project work arrays and error/cleanup storage belong to the charged worker/arena; unresolved PROJECT work blocks qualification. List system pthread control/TLS/cached semaphore/dyld/libSystem/lazy internals only as explicit trusted UNQUANTIFIED dependencies: no installed-OS size/count/error-path/aggregate guarantee, no claim source grep/instrumentation/RSS closes them. Do not purposefully delegate input work to their heap/TLS/cache. This final evidence follows build; it is not a prerequisite to creating the Task1 capsule.
- [ ] Reconcile build hashes and retained licenses with the pin. Repeat exact same private build inputs in two clean directories and report whether outputs match; if build IDs/paths differ, explain bounded reproducibility limits and retain distinct hashes rather than claiming identity. Recheck official advisories against the pin without auto-upgrading. Retain IJG/Modified BSD/component notices and modified-file statements with the produced artifacts.
- [ ] Run only the closed serial matrix in explicit groups<=64 cases per qualification instance, with no network/customer files. Fixed future commands are:

```sh
node --test --test-concurrency=1 scripts/fixtures/jpeg-native.test.mjs
node scripts/qualify-jpeg-native.mjs
node --check scripts/qualify-jpeg-native.mjs
git diff --check
```

These are proposed implementation verification commands, **not run in this audit**. The manual CLI accepts no execution arguments; it executes the fixed bounded qualification catalog, not arbitrary JPEG paths. Any total matrix larger than64 is explicitly split into independently reported instances; no silently refreshed unlimited queue.

- [ ] Publish actual positive/expected-negative/failure/skip/physical-close counts separately, actual source/compiler/SDK/binary/patch hashes, covered allocation indices and gaps, complete pixel/metadata/framing matrix, peak spans, remaining project gaps and explicitly unquantified platform trust. No skipped/expected-negative case is described as a successfully decoded image. Commit report plus final qualification corrections for independent root review, then stop before product adapter/activation.

## Fault/test coverage map

| Contract                                    | Positive proof                                                                                                   | Red/negative/fault boundary                                                                                                                          |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Initial allocation closure                  | Both Create routines use the same arena before mem methods exist                                                 | First manager allocation refused; no libc fallback; partial init destroy                                                                             |
| All selected work charged                   | Qualified charged stack range plus complete work/activation/pool ledger                                          | Missing stack qualification, bad join/guard restoration, uncharged work or allocation refusal retains failure                                        |
| Exact cap/finite metadata                   | Shared prerequisite:268435264 payload, full partition,4096 attempts/1024 live blocks                             | +1 payload/attempt/live count, denial counters, free/reallocate, simultaneous realloc old+new, corrupt/free/leak; codecs consume exact reviewed hash |
| Complete framing/full frame                 | Small grayscale/YCbCr valid EOI, full main rows and strict AC overlay qualified                                  | Silent AC overflow, truncate/warnings, unknown marker, EOI tail/concat/MPO, header/thumbnail-only corruption                                         |
| Entropy semantics                           | 63-valid, ZRL48..63 exact-end, genuine EOB; real guard-site branch counts                                        | 64-invalid, ZRL49..64; first/interior/last MCU, actual slow/fast coverage without invented last-MCU fast                                             |
| EXIF/privacy                                | All8 applied pixel orientations, no copied source markers                                                        | Duplicate/invalid/range/overflow/cycle/IFD bounds, ICC bad sequence, GPS/text no copy                                                                |
| Geometry/scale                              | Full-resolution input then rational<=1600 tool output                                                            | 8193,5001x4000>20 MP, checked product arithmetic at20 MP/+1, peak exhaustion, no decoder thumbnail shortcut                                          |
| Output bytes/FD                             | Valid JPEG below cap; exact-size same-manager I/O control                                                        | 600001/10000001, short/extra/stale bytes, changed dev/ino/nlink, fsync failure                                                                       |
| Fixed deadline/cleanup                      | Actual exit+process+owned FD close after normal/error work                                                       | Hung codec, pending close after exit, late frame, kill ACK, timeout no receipt                                                                       |
| Receipt integrity                           | Consistent body/arena-close/output facts                                                                         | Leak/corrupt/unknown close plus claimed OK, missing/duplicate/oversize final                                                                         |
| Project storage/platform trust/supply chain | Actual capsule then final source/compiler/link/stack ledger and notices; explicit unquantified system dependency | Unknown PROJECT work outside arena or provenance/patch mismatch refuses; platform trust never supplies a total bound                                 |

## Source-backed decisions and unresolved prerequisites

Known source facts and immutable line links live in the companion audit: first memory-manager allocation precedes public hooks; jmemnobs uses system malloc/free; max_memory_to_use is virtual-array policy, not a cap; default memory destination and ICC helper escape the backend; stock source repairs EOF with EOI; default warnings can continue; finish-to-EOI does not reject trailing bytes; slow/fast AC overflow can silently map through a padded natural-order entry; selected stack arrays hold working data. Strictness and memory closure are independent obligations. The plan responds to those exact paths, not only a header API.

Concrete next gate: root reviews this proposed revision, then may separately assign Task1. Canonical allocator-only source is already accepted and exact-host stack mechanics are recorded; neither proves this codec's project inventory. The actual Task1 capsule/callmap/stack-use inventory precedes first codec/helper execution, final binary/linkmap/compiler evidence follows authorized build before qualification, and actual allocation/fatal/pixel/fault/physical-disposal gates remain. The old universal platform-baseline requirement was not met: system internals are now explicitly trusted UNQUANTIFIED, not called bounded/qualified. No automatic scratch-migration/OS/cloud/user-permission alternative. No linked overlay, valid pixels,5s behavior, provider acceptance or mounted decoder is claimed; the separate EXIF report closes only its narrow research question.

## Documentation self-review

Coverage: first-init/backend/pool/virtual/error/I/O/SIMD routes and project storage audit and explicit platform trust map to Tasks1/2/6; canonical allocator4096/1024 boundary/invariant qualification to the separately assigned prerequisite, consume-only integration to2; strict slow/fast AC-run/ZRL bounds and conditional stack/storage ledger to2, framing/EXIF/privacy to3; full-frame orientation/scale/new output/FD budgets plus actual guard-site branch matrix to4; fixed deadline/actual-stop and corrected close/output protocol to5; reproducible source/license/fault evidence to1/6. Every future file has one role, signatures agree with the unmounted operation seam, and fixed budgets are shared rather than enlarged. The task's current deliverables remain only this plan and its audit report. No implementation, fixture generation, build, tests, old experiment rerun or activation was performed.
