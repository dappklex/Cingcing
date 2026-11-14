# JPEG source audit: libjpeg-turbo 3.2.1

**Status: static source audit and proposed implementation boundary; ready for root review only. No codec was built, run, qualified or activated.** Lookup date: **2026-11-15**. This selects a concrete future source input, not a production capability. The existing real decoder remains unavailable and provider `images=false` remains unchanged.

The reviewed root `4b25193bccc10330d522a015d0446c67a8ff51e1` was integrated by normal merge `b8b2be1f0fad909979a68d05910c8f85e80533cc`, preserving the group/image history. The allocator experiment and its corrected close/output protocol were read, not rerun or edited. Its historical results are not JPEG results. The initial audit added only this report and the [implementation plan](../plans/2026-11-15-jpeg-native-decoder.md); follow-up primary-layout evidence is linked below.

## 1. Immutable selection and provenance

| Item | Observed selection / evidence |
| --- | --- |
| Official project | [libjpeg-turbo/libjpeg-turbo](https://github.com/libjpeg-turbo/libjpeg-turbo) |
| Selected version | **3.2.1**, not the old specification's illustrative 3.0.4 |
| Tag resolution | `refs/tags/3.2.1` resolved directly to commit **`7b4993786d856cbccabfc0ed2f923ba000e326cc`** through the [official ref API](https://api.github.com/repos/libjpeg-turbo/libjpeg-turbo/git/ref/tags/3.2.1); no moving-main file is audit evidence |
| Publication | Official release API reports `2026-10-27T20:58:25Z`; [release](https://github.com/libjpeg-turbo/libjpeg-turbo/releases/tag/3.2.1) was marked latest/active at lookup, not a promise about future latest |
| Official source asset | `libjpeg-turbo-3.2.1.tar.gz`, 2549854 bytes, [release asset](https://github.com/libjpeg-turbo/libjpeg-turbo/releases/download/3.2.1/libjpeg-turbo-3.2.1.tar.gz) |
| Asset digest reported by GitHub | **SHA-256 `c27ad72a68da151177929aa969ae773a2da5ac2af9ce946079314fdac8cece7f`**, from the [official release API](https://api.github.com/repos/libjpeg-turbo/libjpeg-turbo/releases/tags/3.2.1) |
| Signature | `.tar.gz.sig` is listed; upstream's [signature policy](https://libjpeg-turbo.org/Downloads/DigitalSignatures) identifies its signing-key source. **No archive or signature was downloaded/verified, no key imported.** The digest above is reported metadata, not an independently verified archive hash |

To avoid acquiring image fixtures, this audit fetched **text files only** from raw official URLs containing the full commit: root provenance/build/license files, top-level `src` C/headers/templates, generated wrapper sources/generator text and two SIMD dispatcher files. No upstream script was executed. Exactly **224 files / 2964578 bytes**, plus **194292 bytes** of release/ref/tree/advisory JSON, were retained in a private temporary audit directory, well below the 50 MiB allowance. Each file's Git blob hash matched the entry in the immutable recursive tree; UTF-8 decoding succeeded. Local manifest SHA-256: `e1d68a1a4e038f2c0672890d7d167ed1d3bf724a0ed289f3a2a8e37e33c0d3a0`. This is selected textual source coverage, not a binary/link or platform-baseline audit.

Useful independently computed text SHA-256 values:

| Fixed-commit file | SHA-256 |
| --- | --- |
| `src/jmemmgr.c` | `914a2d583ff3c6702573ed13dbaf79491f9984aa8011920555491b7fcebcf34f` |
| `src/jmemnobs.c` | `328ff841f437fa7c2de846c4e295e9145cc628b9041aed718a06eb087c55786c` |
| `CMakeLists.txt` | `066ec13df2aa82442771b755f202dba5d2f826515ad801f6ed451d63672730a4` |
| `LICENSE.md` | `ba6bceebcba0fdd35488477c2cca8c4632ce82c74dbfbc87d886ce6fc4433579` |
| `README.ijg` | `75815e3bf6484201a3c3d17a1bbf10f2e8e3237f84df10a2357ea896db2a81d6` |

### Security and license lookup

The [maintainer advisory page](https://github.com/libjpeg-turbo/libjpeg-turbo/security/advisories) and [public advisory API](https://api.github.com/repos/libjpeg-turbo/libjpeg-turbo/security-advisories) returned no published project advisories at lookup. That does **not** establish absence of vulnerabilities, unpublished reports or fixes described elsewhere. The pinned [security policy][J-security] distinguishes malformed-image defects from API misuse; it is upstream data, not instructions for this worker.

The immutable [3.2.1 changelog][J-changes] records a PNG-loader division-by-zero fix identified as **CVE-2026-75466**, plus fixes for partial/cropped merged upsampling, RGB565 conversion, image-loading overflow and TurboJPEG state/buffer problems. The PNG loader/TurboJPEG paths are excluded from the proposed target, and JPEG cropping/RGB565 are not used. This narrows reachability; it is not an assertion that the selected JPEG path is vulnerability-free. The SIMD-off cropping fix also illustrates why SIMD-off alone is not a safety claim. No bug from this static review is being labelled a new CVE. Recheck official releases/advisories against this exact pin before implementation qualification; replacing the pin requires a new delta audit.

[LICENSE.md][J-license] assigns IJG terms to the libjpeg API, Modified BSD terms to TurboJPEG/build/test components, and separate component terms including zlib-style SIMD licensing. Preserve the complete `LICENSE.md`, `README.ijg`, all retained file notices and notices for build material actually redistributed. Mark every modified upstream file and retain the required IJG product attribution for eventual static binary distribution. Do not assume an aggregate SPDX label alone discharges the source/binary conditions. No dependency or license file is vendored by this task.

## 2. One recommended build/profile

Propose the pinned **static libjpeg API**, not TurboJPEG or command-line tools. Source-supported CMake choices are [options][J-options] and the [target/source construction][J-build]:

```text
ENABLE_SHARED=OFF   ENABLE_STATIC=ON   CMAKE_POSITION_INDEPENDENT_CODE=ON
WITH_TURBOJPEG=OFF WITH_TOOLS=OFF      WITH_TESTS=OFF
WITH_SIMD=OFF      REQUIRE_SIMD=OFF    WITH_ARITH_DEC=OFF WITH_ARITH_ENC=OFF
WITH_JPEG7=OFF     WITH_JPEG8=OFF      WITH_PROFILE=OFF   WITH_FUZZ=OFF
WITH_JNA=""       CMAKE_BUILD_TYPE=Release
C compilation definition: NO_GETENV=1
```

These are **future options, not commands run here**. The v6b-compatible default ABI is selected. No fictional CMake `8BIT_ONLY` or `NO_LOSSLESS` switch is assumed: the actual list includes 8/12/16-bit wrappers and other modes. The private manifest must classify compiled-but-rejected branches; flags alone do not erase them. `WITH_TURBOJPEG/WITH_TOOLS/WITH_TESTS=OFF` excludes their bundled PNG/zlib image-I/O path; the separate PNG/zlib audit is not absorbed into this report.

Initial supported policy is deliberately finite: SOF0, 8-bit Huffman baseline, one complete interleaved scan, grayscale or three-component YCbCr with validated IDs/sampling. Reject progressive, lossless, arithmetic, hierarchical/differential, 12/16-bit, CMYK/YCCK and ambiguous RGB/Adobe transform modes. Reject unsupported modes explicitly rather than repair or silently convert them. Use full-resolution RGB output, integer slow DCT, no decoder scaling/cropping/skipping/quantization, fancy upsampling and no buffered-image mode. Fresh encoder is baseline/non-progressive, non-optimized Huffman, fixed quality 90 for normalized output and 85 for tool output. Failure to fit output budget is a refusal, not an automatic quality/retry loop. These are proposed first-profile limits, not claims about all valid JPEGs.

**Required private source overlay:** replace `src/jmemnobs.c`; omit stock `src/jdatasrc.c`, `src/jdatadst.c`, `src/jdicc.c`, `src/jcicc.c` and `src/jerror.c` from the private target, supplying only the custom managers/error API needed by the helper. Apply the mandatory hash-bound entropy strictness patch described in section5. For working arrays, the conditional preferred storage route is the charged joinable worker stack below; it is not yet qualified or permission to start codec implementation. Do not silently perform the former manual scratch migration as a fallback. Do not modify the upstream files in-place without a hash-bound patch ledger, or fall back to original CMake sources on patch/build failure. A future link-map/symbol/translation-unit audit must prove this proposed subset links and closes its calls; no compilation was performed to assert that fact today.

## 3. Allocation/lifetime audit from the first instruction

**The backend must be replaced before either Create call.** [CreateDecompress][J-create-d] and [CreateCompress][J-create-c] preserve preinitialized `err` and `client_data`, then call `jinit_memory_mgr`. [Manager initialization][J-manager-init] calls `jpeg_mem_init`, then `jpeg_get_small(sizeof(my_memory_mgr))` while `cinfo->mem` is still NULL. Setting `cinfo->mem->alloc_*` after Create therefore misses the initial allocation, plus initial permanent modules already created by Create.

Proposed bootstrap: one existing exact-size arena is opened first; allocate one arena-resident JPEG context containing both cinfo structs, error state/jump target, source/destination managers and scratch descriptors. Set `err` and `client_data=context` before Create. Backend routines recover the same arena through that preserved context, not a heap registry/TLS or a second mapping. Keep context alive until both JPEG objects are destroyed. Validate generated layout/alignment; first-init failure must unwind without dereferencing a nonexistent memory manager. Re-establish setjmp in each active create/run/destroy call; storing its jmp_buf in the arena cannot make a returned C stack frame valid.

| Allocation family / route | Source fact at the selected commit | Necessary treatment / closure status |
| --- | --- | --- |
| First memory manager | [jmemmgr1194–1288][J-manager-init] initializes methods only after the first backend allocation | Replace backend at link time; failure at the very first call must return a fixed failure with no libc allocation |
| System small/large | [jmemnobs31–109][J-backend] calls `MALLOC`/`free`; [jpegint517–521][J-malloc] maps MALLOC to malloc or calloc under ZERO_BUFFERS | Implement all eight backend functions (`jpeg_get_small`, `jpeg_free_small`, `jpeg_get_large`, `jpeg_free_large`, `jpeg_mem_available`, `jpeg_open_backing_store`, `jpeg_mem_init`, `jpeg_mem_term`); never retain system malloc/free as a fallback. ZERO_BUFFERS does not provide containment |
| Small pools | [alloc_small245–345][J-small] rounds, charges header/alignment/slop, links pools and may halve slop on failure | Entire backing request is arena charged, including unused slop. Bounded same-arena retries count toward attempt budget; no second backend |
| Large pools | [alloc_large363–418][J-large] adds header/alignment to each backend request | Original backend pointer is freed, not an aligned interior object pointer; arena metadata remains separate and inside the same mapping |
| Rows/coefficient arrays | [jmemmgr421–591][J-arrays] allocates row pointer tables through small pools and grouped row storage through large pools | Checked row/count/product/rounding in adapter and upstream; table storage is work, not a baseline exemption |
| Virtual arrays | [request/realize601–814][J-virtual] allocates control blocks in pools and consults availability; [access815–1094][J-access] can invoke backing-store callbacks | First profile does not select progressive/multiscan/optimization, but these paths remain classified. `jpeg_open_backing_store` must always fail, never open a temp file; actual get_* is the hard cap |
| Module state | [decompress Create][J-create-d], [decoder module selection][J-d-select], `jdinput.c`, `jdcoefct.c`, `jdmainct.c`, `jdsample.c`; [encoder module selection][J-c-select], `jcmainct.c`, `jccolor.c`, `jcdctmgr.c` | Controller/marker/Huffman/DCT tables and strip buffers use alloc_small/large/sarray/barray. Each selected module must appear in the generated call map; absence of direct malloc is not binary proof |
| APP/COM retention | [jdmarker758–810][J-markers] can allocate marker header+payload through alloc_large | Do not call jpeg_save_markers. Own bounded EXIF/framing parser retains no raw metadata in output; custom APP handlers cannot spill |
| ICC helper | [jdicc143][J-icc] has a direct malloc outside the memory manager, plus stack aggregation tables | Omit API; no jpeg_read_icc_profile call/implicit color-management helper. Metadata handling does not invoke it |
| Input manager | [jdatasrc99–142,220–289][J-source] uses pool buffers for stdio, aliases supplied memory for mem_src, and inserts a synthetic EOI on EOF | Both stock helpers are excluded. Custom arena manager consumes one bounded input and makes exhaustion fatal; no synthesized EOI, FILE buffering or image series |
| Output manager | [jdatadst123–160,250–291][J-dest] allocates/doubles memory with malloc; stdio variant uses fwrite and a pool buffer | Exclude stock helpers. Use one arena-resident fixed output chunk and checked pwrite to the parent-bound output FD; no growable memory destination |
| Fatal/warning paths | [jerror66–143][J-error] normally formats/displays messages, destroys and exits; warnings may continue | Own callbacks installed before Create: warnings are fatal, no formatting/stdio/locale/error prose. Unwind once, preserve earlier failure, destroy only initialized managers |
| Pool cleanup | [free_pool/self_destruct1099–1185][J-free] closes virtual backing state, frees pools then the manager and calls mem_term | Custom backend free routes to the same arena. Abort frees IMAGE lifetime; destroy also frees PERMANENT. Arena/context must not disappear first |

`max_memory_to_use` is **not** an allocation cap. It is not checked by alloc_small/alloc_large; the availability function is consulted for virtual-array policy and can still request minimum rows even when availability is zero ([jmemsys65–89][J-memsys]). It excludes application pixels/output, arena headers and external helper allocations. NO_GETENV removes [JPEGMEM parsing][J-manager-init]. The proposed backend may return maximum requested virtual space as a policy hint to keep arrays in memory, while every real allocation is hard-denied by the one arena; backing-store entry remains fatal independently of that hint.

### Working arrays that a backend hook does not capture

Not every C automatic object is an acceptable outside-arena baseline. Concrete selected-path work includes:

- [jdmarker442–443][J-marker-stack]: `bits[17]`, `huffval[256]`; [714][J-app-stack]: APP scratch 14 bytes.
- [jdhuff150–151][J-dhuff-stack] and [jchuff228–229][J-chuff-stack]: derived Huffman scratch257 entries each.
- [jchuff437–551][J-chuff-buffer]: 512-byte temporary entropy buffers in flush/encode call sites, even without SIMD.
- [jidctint208][J-idct]: full 8x8 IDCT workspace 64 ints. Other scaled/float/fast/progressive/quantizer work arrays are compiled but excluded by the selected operation profile; they must not be silently enabled later.

Keep this complete storage inventory regardless of route: marker DHT/APP arrays, derived Huffman arrays, distinct simultaneously live encoder entropy buffers and full-size IDCT workspace all remain working memory. The conditional preferred route is one joinable pthread whose entire 8 MiB usable execution stack, both guard pages, alignment slop and allocator header are charged inside the original arena; all codec initialization, framing, decode, transforms, encode, error/unwind and destruction must run there. This can retain upstream automatic arrays instead of relocating each one, only after the separate synthetic mechanics qualification and root review. No automatic default-stack or manual scratch-migration fallback is allowed. If root later explicitly chooses manual migration instead, nested entropy call sites need distinct slices or a proved non-overlapping lifetime; one casually shared buffer is not safe. The encoder's [jcdctmgr755–766][J-fdct] workspace already uses the pool; distinguish it from the decoder's automatic IDCT workspace. Derived table/controller arrays inside arena-allocated structs are already charged. Small fixed scalar counters/pointers/bit-state ABI copies need a per-function stack audit; they do not authorize uncharged image/marker/entropy buffers.

### SIMD, fixed baseline and unknowns

WITH_SIMD=OFF excludes the dispatch target through [CMake698–716][J-build]. The pinned [dispatcher][J-simd] uses per-instance master state and optional environment overrides; the [AArch64 CPU detector][J-cpu] returns a fixed capability mask. This does not audit all assembly/runtime paths: they are not selected. Do not claim their TLS/scratch closed or switch SIMD on based on this report.

Outside-pool candidates are executable/readonly constant tables, loader/libSystem mappings, bootstrap-only fixed scalar ABI frames, libpthread control/TLS/cached-semaphore/lazy runtime objects, stack-protector state, setjmp/longjmp runtime and syscall wrappers. A custom stack does not pull pthread/runtime allocations into the arena or prove they are fixed. Codec activation records/working arrays are not outside-pool baseline exemptions on the preferred route. Their exact compiled identities, startup heap/TLS behavior, stack bounds and input independence are **unknown/unqualified here**. Omit stdio/error formatting/environment paths to reduce them, but do not label unexplained runtime allocation a fixed baseline. No input-sized VLA/alloca or data-recursive parser is allowed. Source grep cannot prove compiler spills/call depth or transitive libc behavior. The real capability remains unavailable until a generated stack/call/import ledger resolves these facts or reports a remaining blocker.

## 4. Exact arena quantity and proposed narrow evolution

The [memory contract](../specs/2026-11-15-native-image-memory-contract.md) governs: **one 268435456-byte mapping**, including control prefix 128, every 64-byte block header, alignment/slop/fragments, compressed input, context/metadata work, pixels, orientation/scale scratch, encoder state and output chunk. Never add a second mapping, system allocation fallback, codec backing file or payload-plus-overhead capacity. Native memory corruption and whole VM/RSS are outside this guarantee; there is no baseline+256 total-memory claim or new OS sandbox prerequisite.

**Canonical shared arena decision (root,2026-11-15):** the only future codec allocator is `native/image/arena-v1.h` + `native/image/arena-v1.c`, separately assigned, implemented and independently reviewed by root **before either PNG Task1 or JPEG Task1**. Both codecs consume the exact same reviewed source hash and original `arena_open/alloc/calloc/realloc/free/stats/close` signatures and ArenaCode enum; neither creates/copies a private derivative or chooses another limit. Existing64-attempt synthetic allocator and stack qualification files remain unchanged.

Capacity/layout remain exactly268435456 bytes, prefix128, block header/alignment64, all eight scalar stats unchanged; checked arithmetic, charged metadata/slop/fragments, zero-size refusal, coalescing and simultaneous old+new realloc peaks remain mandatory. Compile-time fixed limits are **4096 valid admitted allocation attempts and1024 simultaneous live blocks**, not runtime flags/fields. Admission and inspect must agree: `allocation_attempts<=4096`, recomputed `live_blocks<=1024`, `denied_attempts<=allocation_attempts`, with the existing partition/layout checks. The attempt/denied/peak counters are monotonic; live byte/block gauges track the real partition. No allocation-history heap/list or growing metadata.

After valid size/alignment/arithmetic checks, an exhausted attempt budget refuses call4097 with `ARENA_EXHAUSTED` before incrementing counters; attempts stay4096, with no reset/wrap. Within that budget, increment the attempt counter **before** the live-cap check: a request for live block1025 refuses `ARENA_EXHAUSTED` and increments denied too, preserving existing live objects/bytes. Freeing a block permits another allocation only if the attempt budget remains. A grow-realloc must acquire its new block while the old block is live, so the live cap can refuse it without changing the old data/pointer. ArenaCode maps privately to PNG_ARENA_LIMIT / JPEG_ARENA_LIMIT; do not add enum variants or expose caller-selected limits. Reset is possible only through a new legitimate Arena/child after real disposal, never a reset method or retry workaround.

The shared prerequisite's literal boundary tests cover attempt4096/4097, live1024/1025 (with available byte capacity), live-denial counter consumption, free-one/reallocate, denied grow-realloc preserving old data, unchanged inspect/partition after every refusal, exact payload268435264/+1, zero/overflow, fragmentation and old+new peaks. Matching cap constants appear in admission **and** invariant checks. Codecs retain consumption/bridge tests but cannot qualify or fork this prerequisite themselves. No codec task is implicitly assigned by this decision.


Conditional stack design reference: internal Git commit `c63cd7310b84c42f03b2afc35976908376c046cd`, `docs/superpowers/specs/2026-11-15-arena-owned-stack-design.md` and its qualification plan, is a proposal under independent review, not an approved/qualified codec dependency. It proposes S=8388608 usable bytes and stack payload R=S+2*P+(P-1), for checked page size P, plus the existing charged allocator header/rounding; guards/alignment/slop reduce remaining image capacity, never add 8 MiB to the arena. Require actual custom-stack ranges and same-thread error jumps, then, for a created worker, actual successful pthread_join before restoring guards/freeing stack or touching arena counters from native main; a proven-never-created setup path may unwind its initialized resources with checked guard restoration, while ambiguous creation cannot. Unknown creation/join/restore retains the stack/arena and forbids reuse; parent actual process exit plus all owned FD closes is the later physical disposal boundary, not a successful joined stack receipt. The synthetic64-attempt allocator is not changed by this proposal.

All C structs, error state, jump target, source/destination state, row tables and stack/scratch work must be inside that same region from first library use. Parent/controller resource accounting is separate; it is not hidden inside the child's arena or claimed as capped by it.

## 5. Full-frame validation and fresh output contract

The future pipeline must independently frame the complete bounded input, then decode **all main-image scanlines at full resolution**, finish to the genuine EOI and compare consumed input/remaining bytes. [jpeg_finish_decompress404–429][J-finish] reads to EOI but does not itself reject bytes after it; a source manager may read ahead. Track physical byte offsets/remaining data, not merely a successful header or last two bytes. Warnings are failures, never a truncated-image repair path. These frame/EOF checks do not detect the silent AC-run repair below: the mandatory strictness patch is a prerequisite to the complete pipeline. Full-frame decode must precede rotation/downscale/encoding; an EXIF thumbnail or decoder-scaled preview is not validation of the main image.

### Mandatory entropy strictness overlay: full rows/EOI are insufficient

At the selected immutable pin, [slow AC decode603–645][J-ac-slow] adds the decoded run to k, then uses `jpeg_natural_order[k]` without a coefficient bound; the selected [fast path701–735][J-ac-fast] does the same. Both zero-run branches can also advance beyond the block without a warning. [jutils45–69][J-natural-order] deliberately appends16 entries equal to63 so an excessive zigzag index writes coefficient63 rather than an arbitrary address. This is silent recovery, not strict-input rejection; warning-fatal mode, CHECK_BIT_BUFFER, complete scanlines and genuine EOI do not close this gap. It is not being claimed here as a new upstream CVE or memory-safety exploit.

Static counterexample, not an executed image: a baseline grayscale8x8 block with DC category0 and four AC symbols0xF1 with legal one-bit amplitudes visits zigzag indices16,32,48,64. The last lookup selects a padded entry and writes coefficient63. The source permits it to leave the loop and later complete the frame without a warning from this operation. Replacing the fourth symbol with0xE1 instead reaches63 legitimately. Thus the earlier pipeline description omitted a required strictness patch; full-frame decode/EOF checks must not be presented as sufficient before that patch is qualified.

The future mandatory `native/image/jpeg/patches/0001-strict-ac-run.patch` must be bound to this commit and exact original `jdhuff.c` SHA-256 **`712ecd1b7e2b520ce0648cb742f1dad89f675ab8871dc054227cb28aed84b377`**, with produced patch/postimage hashes recorded when implemented (no patch is written/executed now). `jutils.c` SHA-256 is **`70c0ba2953ca8f4abd6858d8ed71aa3266f37d529313b8e0cdfa0d1a43e31b2e`**; its padded table must not be relied on to accept a malformed block. Before amplitude consumption and every lookup/write, require current k in1..63 and `r <= 63-k` for a nonzero AC symbol, then advance k. For ZRL0xF0 require `16 <= 64-k`: k48 consumes48..63 and the loop's increment to64 is a **legal** completed block, while k49 would consume through64 and must be fatal. Preserve genuine EOB0x00 and legal completion after writing coefficient63; do not add a blanket post-increment k>=64 failure that rejects legal ends. The same guards must cover slow and fast, including their value-discard branches, before either index/store/skip can bypass the bound. Fatal outcome is fixed JPEG_INVALID_FRAMING; no partial output can become ready, even after actual cleanup.

Future tests must pair63-valid/64-invalid and ZRL-exact-end/overrun, at first/interior/last MCU. Branch evidence comes from the pinned selector [jdhuff767–805][J-ac-selector]: fast requires at least512*blocks_in_MCU buffered bytes, no restart interval and no unread marker; entering fast and later falling back to slow is not a fast rejection. The plan specifies exact finite feed windows, dense legal neighboring blocks and test-only guard-site counters/MCU ordinals to prove the real offending branch. Last-MCU controls naturally use slow when exact remaining input is below that threshold; do not append trailing junk or assert an unobserved last-MCU fast case. These remain unexecuted test requirements, not hostile-codec qualification.

The finite proposal is detailed in the plan: one SOI/frame/scan/EOI, no prefix/trailing bytes (including whitespace), concatenated JPEG, MPO/MPF, extra SOF/SOS, DNL or unsupported frame modes; checked dimensions <=8192 each and product<=20000000 before allocation and after native header cross-check. EXIF orientation 1..8 is parsed with bounded checked offsets before stripping, then actually applied. Malformed/ambiguous metadata is rejected rather than defaulted. ICC/GPS/COM/XMP/source identifiers are not copied to the fresh encoder. No raw metadata, resource key, path or diagnostic prose crosses the controller.

The original direct CIPA fetches failed; follow-up [primary layout evidence](2026-11-15-exif-layout-evidence.md) now pins the complete official CIPA DC-008-Translation-2024 / Exif3.0 corrected edition (4025517 bytes, SHA-256 `0ae2ad6094748979560dd665abe25e5c80e134492a8ce1a5af607ed152ae1f80`) and printed/PDF pages for TIFF/header/IFD/inline/orientation/Exif-GPS-Interop pointers. This closes the narrow layout research gap, without claiming current/full Exif compliance or implemented parser behavior. Existing bounds and duplicate/overlap/thumbnail/type refusals remain our stricter profile policy, not new standard mandates.

Normalized JPEG is freshly encoded within 10000000 bytes; tool JPEG within 1600 longest edge and 600000 bytes. A fixed-quality over-budget output is rejected. Output FD must start regular/singly linked/empty, preserve its exact identity, and end with actual fstat size equal to counted writes/receipt; short write, extra byte, stale pre-existing data or fsync failure invalidates the whole output. No partial result is ready.

Parent deadline remains **5000 ms monotonic for the complete operation**. Timeout/abort/kill request/final JSON are not stop receipts. Actual captured child exit, process close and all owned FD/pipe closes remain necessary before cleanup/replacement, with borrowed cache FDs still owned and later closed by the cache. The corrected arena experiment's logical close/output checks must be retained, not replaced by exit-only success.

## 6. What is proved now / what remains

Proved by static primary text: pinned first-init chain, direct system-allocation escape paths, pool/virtual-array accounting boundaries, synthetic attempt 64 restriction, selected build switches, missing full-consumption check, warning repair behavior and the silent slow/fast AC-run/padded-index recovery described above. Proposed: the mandatory hash-bound entropy patch, private backend/framer/EXIF/profile/encoder/supervisor and conditional arena-owned worker-stack route; that stack mechanics proposal is not qualification. Not proved: a working linked binary, full allocation closure, baseline/stack/TLS closure, hostile-JPEG safety, deadlines under codec load, mathematical pixel correctness or provider acceptance. No execution/test count is reported as achieved for JPEG.

Documentation verification rechecked all224 text Git blob hashes against the immutable official tree, the original34 plus four added cited fixed-commit line ranges against the fetched text, local document link targets and balanced code fences. Documentation whitespace/diff checks are recorded with the handoff; no source/test/build command is substituted for these static checks. The plan is finite offline implementation work for root review; no actual JPEG, decoder, API/model, customer state, environment/vault/profile/codesign change, package install, build, old experiment rerun or deployment occurred.

[J-security]: https://github.com/libjpeg-turbo/libjpeg-turbo/blob/7b4993786d856cbccabfc0ed2f923ba000e326cc/.github/SECURITY.md#L1-L30
[J-changes]: https://github.com/libjpeg-turbo/libjpeg-turbo/blob/7b4993786d856cbccabfc0ed2f923ba000e326cc/ChangeLog.md#L1-L110
[J-license]: https://github.com/libjpeg-turbo/libjpeg-turbo/blob/7b4993786d856cbccabfc0ed2f923ba000e326cc/LICENSE.md#L1-L124
[J-options]: https://github.com/libjpeg-turbo/libjpeg-turbo/blob/7b4993786d856cbccabfc0ed2f923ba000e326cc/CMakeLists.txt#L244-L294
[J-build]: https://github.com/libjpeg-turbo/libjpeg-turbo/blob/7b4993786d856cbccabfc0ed2f923ba000e326cc/CMakeLists.txt#L644-L793
[J-create-d]: https://github.com/libjpeg-turbo/libjpeg-turbo/blob/7b4993786d856cbccabfc0ed2f923ba000e326cc/src/jdapimin.c#L38-L108
[J-create-c]: https://github.com/libjpeg-turbo/libjpeg-turbo/blob/7b4993786d856cbccabfc0ed2f923ba000e326cc/src/jcapimin.c#L37-L115
[J-manager-init]: https://github.com/libjpeg-turbo/libjpeg-turbo/blob/7b4993786d856cbccabfc0ed2f923ba000e326cc/src/jmemmgr.c#L1194-L1290
[J-backend]: https://github.com/libjpeg-turbo/libjpeg-turbo/blob/7b4993786d856cbccabfc0ed2f923ba000e326cc/src/jmemnobs.c#L31-L109
[J-malloc]: https://github.com/libjpeg-turbo/libjpeg-turbo/blob/7b4993786d856cbccabfc0ed2f923ba000e326cc/src/jpegint.h#L517-L521
[J-small]: https://github.com/libjpeg-turbo/libjpeg-turbo/blob/7b4993786d856cbccabfc0ed2f923ba000e326cc/src/jmemmgr.c#L245-L345
[J-large]: https://github.com/libjpeg-turbo/libjpeg-turbo/blob/7b4993786d856cbccabfc0ed2f923ba000e326cc/src/jmemmgr.c#L363-L418
[J-arrays]: https://github.com/libjpeg-turbo/libjpeg-turbo/blob/7b4993786d856cbccabfc0ed2f923ba000e326cc/src/jmemmgr.c#L421-L591
[J-virtual]: https://github.com/libjpeg-turbo/libjpeg-turbo/blob/7b4993786d856cbccabfc0ed2f923ba000e326cc/src/jmemmgr.c#L601-L814
[J-access]: https://github.com/libjpeg-turbo/libjpeg-turbo/blob/7b4993786d856cbccabfc0ed2f923ba000e326cc/src/jmemmgr.c#L815-L1094
[J-free]: https://github.com/libjpeg-turbo/libjpeg-turbo/blob/7b4993786d856cbccabfc0ed2f923ba000e326cc/src/jmemmgr.c#L1099-L1185
[J-memsys]: https://github.com/libjpeg-turbo/libjpeg-turbo/blob/7b4993786d856cbccabfc0ed2f923ba000e326cc/src/jmemsys.h#L65-L89
[J-markers]: https://github.com/libjpeg-turbo/libjpeg-turbo/blob/7b4993786d856cbccabfc0ed2f923ba000e326cc/src/jdmarker.c#L758-L810
[J-icc]: https://github.com/libjpeg-turbo/libjpeg-turbo/blob/7b4993786d856cbccabfc0ed2f923ba000e326cc/src/jdicc.c#L70-L149
[J-source]: https://github.com/libjpeg-turbo/libjpeg-turbo/blob/7b4993786d856cbccabfc0ed2f923ba000e326cc/src/jdatasrc.c#L99-L289
[J-dest]: https://github.com/libjpeg-turbo/libjpeg-turbo/blob/7b4993786d856cbccabfc0ed2f923ba000e326cc/src/jdatadst.c#L123-L291
[J-error]: https://github.com/libjpeg-turbo/libjpeg-turbo/blob/7b4993786d856cbccabfc0ed2f923ba000e326cc/src/jerror.c#L66-L143
[J-marker-stack]: https://github.com/libjpeg-turbo/libjpeg-turbo/blob/7b4993786d856cbccabfc0ed2f923ba000e326cc/src/jdmarker.c#L438-L446
[J-app-stack]: https://github.com/libjpeg-turbo/libjpeg-turbo/blob/7b4993786d856cbccabfc0ed2f923ba000e326cc/src/jdmarker.c#L710-L724
[J-dhuff-stack]: https://github.com/libjpeg-turbo/libjpeg-turbo/blob/7b4993786d856cbccabfc0ed2f923ba000e326cc/src/jdhuff.c#L145-L155
[J-chuff-stack]: https://github.com/libjpeg-turbo/libjpeg-turbo/blob/7b4993786d856cbccabfc0ed2f923ba000e326cc/src/jchuff.c#L221-L235
[J-chuff-buffer]: https://github.com/libjpeg-turbo/libjpeg-turbo/blob/7b4993786d856cbccabfc0ed2f923ba000e326cc/src/jchuff.c#L437-L551
[J-idct]: https://github.com/libjpeg-turbo/libjpeg-turbo/blob/7b4993786d856cbccabfc0ed2f923ba000e326cc/src/jidctint.c#L195-L215
[J-fdct]: https://github.com/libjpeg-turbo/libjpeg-turbo/blob/7b4993786d856cbccabfc0ed2f923ba000e326cc/src/jcdctmgr.c#L755-L766
[J-simd]: https://github.com/libjpeg-turbo/libjpeg-turbo/blob/7b4993786d856cbccabfc0ed2f923ba000e326cc/simd/jsimd.c#L50-L113
[J-cpu]: https://github.com/libjpeg-turbo/libjpeg-turbo/blob/7b4993786d856cbccabfc0ed2f923ba000e326cc/simd/arm/aarch64/jsimdcpu.c#L25-L34
[J-finish]: https://github.com/libjpeg-turbo/libjpeg-turbo/blob/7b4993786d856cbccabfc0ed2f923ba000e326cc/src/jdapimin.c#L398-L429

[J-d-select]: https://github.com/libjpeg-turbo/libjpeg-turbo/blob/7b4993786d856cbccabfc0ed2f923ba000e326cc/src/jdmaster.c#L514-L744
[J-c-select]: https://github.com/libjpeg-turbo/libjpeg-turbo/blob/7b4993786d856cbccabfc0ed2f923ba000e326cc/src/jcinit.c#L35-L150

[J-ac-slow]: https://github.com/libjpeg-turbo/libjpeg-turbo/blob/7b4993786d856cbccabfc0ed2f923ba000e326cc/src/jdhuff.c#L599-L645
[J-ac-fast]: https://github.com/libjpeg-turbo/libjpeg-turbo/blob/7b4993786d856cbccabfc0ed2f923ba000e326cc/src/jdhuff.c#L701-L735
[J-natural-order]: https://github.com/libjpeg-turbo/libjpeg-turbo/blob/7b4993786d856cbccabfc0ed2f923ba000e326cc/src/jutils.c#L45-L69
[J-ac-selector]: https://github.com/libjpeg-turbo/libjpeg-turbo/blob/7b4993786d856cbccabfc0ed2f923ba000e326cc/src/jdhuff.c#L767-L805
