# JPEG source audit: libjpeg-turbo 3.2.1

**Status: static source audit and proposed implementation boundary; ready for root review only. No codec was built, run, qualified or activated.** Lookup date: **2026-11-15**. This selects a concrete future source input, not a production capability. The existing real decoder remains unavailable and provider `images=false` remains unchanged.

The reviewed root `4b25193bccc10330d522a015d0446c67a8ff51e1` was integrated by normal merge `b8b2be1f0fad909979a68d05910c8f85e80533cc`, preserving the group/image history. The allocator experiment and its corrected close/output protocol were read, not rerun or edited. Its historical results are not JPEG results. This report and the [implementation plan](../plans/2026-11-15-jpeg-native-decoder.md) are the only new tracked artifacts.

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

**Required private source overlay:** replace `src/jmemnobs.c`; omit stock `src/jdatasrc.c`, `src/jdatadst.c`, `src/jdicc.c`, `src/jcicc.c` and `src/jerror.c` from the private target, supplying only the custom managers/error API needed by the helper. Patch selected working-array sites into arena scratch. Do not modify the upstream files in-place without a hash-bound patch ledger, or fall back to original CMake sources on patch/build failure. A future link-map/symbol/translation-unit audit must prove this proposed subset links and closes its calls; no compilation was performed to assert that fact today.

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

Move the selected arrays into context/pool-owned arena scratch. Distinct potentially nested entropy call sites need distinct slices or a proved non-overlapping lifetime; a single casually shared buffer is not safe. The encoder's [jcdctmgr755–766][J-fdct] workspace already uses the pool; distinguish it from the decoder's automatic IDCT workspace. Derived table/controller arrays inside arena-allocated structs are already charged. Small fixed scalar counters/pointers/bit-state ABI copies need a per-function stack audit; they do not authorize uncharged image/marker/entropy buffers.

### SIMD, fixed baseline and unknowns

WITH_SIMD=OFF excludes the dispatch target through [CMake698–716][J-build]. The pinned [dispatcher][J-simd] uses per-instance master state and optional environment overrides; the [AArch64 CPU detector][J-cpu] returns a fixed capability mask. This does not audit all assembly/runtime paths: they are not selected. Do not claim their TLS/scratch closed or switch SIMD on based on this report.

Outside-pool candidates are executable/readonly constant tables, loader/libSystem mappings, fixed ABI stack frames, stack-protector/TLS state, setjmp/longjmp runtime, syscall wrappers and lazy runtime/locale/stdio behavior. Their exact compiled identities, startup heap/TLS behavior, stack bounds and input independence are **unknown/unqualified here**. Omit stdio/error formatting/environment paths to reduce them, but do not label unexplained runtime allocation a fixed baseline. No input-sized VLA/alloca or data-recursive parser is allowed. Source grep cannot prove compiler spills/call depth or transitive libc behavior. The real capability remains unavailable until a generated stack/call/import ledger resolves these facts or reports a remaining blocker.

## 4. Exact arena quantity and proposed narrow evolution

The [memory contract](../specs/2026-11-15-native-image-memory-contract.md) governs: **one 268435456-byte mapping**, including control prefix 128, every 64-byte block header, alignment/slop/fragments, compressed input, context/metadata work, pixels, orientation/scale scratch, encoder state and output chunk. Never add a second mapping, system allocation fallback, codec backing file or payload-plus-overhead capacity. Native memory corruption and whole VM/RSS are outside this guarantee; there is no baseline+256 total-memory claim or new OS sandbox prerequisite.

The existing [synthetic arena source](../../../scripts/fixtures/native-image-arena.c) explicitly refuses attempt 65 and inspect considers attempts >64 corrupt (lines75–83,144–162). Its profile is not a production allocator. Proposed evolution goes in NEW shared `native/image/arena-v1.{h,c}`, leaving the experiment unchanged: retain exact byte/layout/free/coalesce/realloc semantics and scalar-only counters; use a fixed **4096-attempt** ceiling with matching validation, no per-attempt heap/log list. The finite work ceiling is a proposed JPEG qualification policy, not evidence every admitted geometry will fit. Lower memory/fragmentation/attempt exhaustion stays a fixed failure; no automatic ceiling increase. Root reconciles this shared interface with the separately authored PNG/zlib plan before assigning implementation.

All C structs, error state, jump target, source/destination state, row tables and selected scratch are allocated within that same region before first library use. Parent/controller resource accounting is separate; it is not hidden inside the child's arena or claimed as capped by it.

## 5. Full-frame validation and fresh output contract

The future pipeline must independently frame the complete bounded input, then decode **all main-image scanlines at full resolution**, finish to the genuine EOI and compare consumed input/remaining bytes. [jpeg_finish_decompress404–429][J-finish] reads to EOI but does not itself reject bytes after it; a source manager may read ahead. Track physical byte offsets/remaining data, not merely a successful header or last two bytes. Warnings are failures, never a truncated-image repair path. Full-frame decode must precede rotation/downscale/encoding; an EXIF thumbnail or decoder-scaled preview is not validation of the main image.

The finite proposal is detailed in the plan: one SOI/frame/scan/EOI, no prefix/trailing bytes (including whitespace), concatenated JPEG, MPO/MPF, extra SOF/SOS, DNL or unsupported frame modes; checked dimensions <=8192 each and product<=20000000 before allocation and after native header cross-check. EXIF orientation 1..8 is parsed with bounded checked offsets before stripping, then actually applied. Malformed/ambiguous metadata is rejected rather than defaulted. ICC/GPS/COM/XMP/source identifiers are not copied to the fresh encoder. No raw metadata, resource key, path or diagnostic prose crosses the controller.

CIPA's official [standards history](https://www.cipa.jp/e/std/history_sec.html) was found, but direct standard/PDF fetches timed out in this lookup. Therefore the exact EXIF parser policy below is a proposed bounded subset, not a claim of complete conformance to the newest CIPA edition. A pinned primary edition and tag/layout cross-check remain an implementation prerequisite, not another user/account permission gate.

Normalized JPEG is freshly encoded within 10000000 bytes; tool JPEG within 1600 longest edge and 600000 bytes. A fixed-quality over-budget output is rejected. Output FD must start regular/singly linked/empty, preserve its exact identity, and end with actual fstat size equal to counted writes/receipt; short write, extra byte, stale pre-existing data or fsync failure invalidates the whole output. No partial result is ready.

Parent deadline remains **5000 ms monotonic for the complete operation**. Timeout/abort/kill request/final JSON are not stop receipts. Actual captured child exit, process close and all owned FD/pipe closes remain necessary before cleanup/replacement, with borrowed cache FDs still owned and later closed by the cache. The corrected arena experiment's logical close/output checks must be retained, not replaced by exit-only success.

## 6. What is proved now / what remains

Proved by static primary text: pinned first-init chain, direct system-allocation escape paths, pool/virtual-array accounting boundaries, synthetic attempt 64 restriction, selected build switches, missing full-consumption check and warning repair behavior. Proposed: the private backend/patches/framer/EXIF/profile/encoder/supervisor. Not proved: a working linked binary, full allocation closure, baseline/stack/TLS closure, hostile-JPEG safety, deadlines under codec load, mathematical pixel correctness or provider acceptance. No execution/test count is reported as achieved for JPEG.

Documentation verification rechecked all224 text Git blob hashes against the immutable official tree, all34 cited fixed-commit line ranges against the fetched text, local document link targets and balanced code fences. Documentation whitespace/diff checks are recorded with the handoff; no source/test/build command is substituted for these static checks. The plan is finite offline implementation work for root review; no actual JPEG, decoder, API/model, customer state, environment/vault/profile/codesign change, package install, build, old experiment rerun or deployment occurred.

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
