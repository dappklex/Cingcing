# PNG + zlib source audit for the native arena

**Status: static source audit and proposed build profile, pending root independent review; no decoder is implemented or qualified.** Lookup date: **2026-11-15, Asia/Shanghai**. The [working-memory contract](../specs/2026-11-15-native-image-memory-contract.md) and reviewed [allocator experiment](2026-11-15-native-image-arena-experiment.md) remain governing evidence. The [implementation proposal](../plans/2026-11-15-png-native-decoder.md) is a future offline assignment, not permission to implement it now.

## Result

Select **libpng 1.6.59 + zlib 1.4** as the immutable source candidates below, rather than the old illustrative tags in the memory spec. Their normal allocation hooks can cover heap creation and deferred codec work, but the unmodified sources do **not** yet meet our contract. In particular:

1. libpng has default system allocation entry points, temporary full `png_struct` copies, and reachable stack input/output scratch. zlib also has stack Huffman construction scratch. These need explicit configuration, fail-closed fallback guards and narrowly reviewed arena-storage patches; fixed size alone does not turn working buffers into baseline.
2. libpng's sequential end-reader explicitly cannot be relied upon to consume all deflate data/Adler32. An independent framing and IDAT/zlib consumption validator is required, in addition to full libpng row decode.
3. The current allocator deliberately stops at64 allocation attempts. It is a tested synthetic fixture, not a general PNG allocator; neither changing that constant alone nor a malloc-symbol search proves closure.

No upstream source/configure/build/test was executed. No compiler, old experiment, image, dependency install, plugin build, production source or feature activation was used in this audit. Normal merge of reviewed root4b25193 preserved existing history; this task adds only this report and its plan.

## Pins, acquisition and licenses

The official [libpng release page](https://libpng.sourceforge.io/index.html) listed1.6.59; its pinned [ANNOUNCE][P-release] dates the release September28, while [PNG news](https://www.libpng.org/pub/png/pngnews.html) dates the announcement September30. The official [zlib site](https://zlib.net/) listed1.4, November4. These are lookup observations, not an assertion that mutable pages, tags or advisory databases will never change.

| Candidate | Annotated tag object, resolved through official GitHub Git API | Peeled source commit |
| --- | --- | --- |
| pnggroup/libpng `v1.6.59` | `a543b51f2de2904f3436830394b1013782f7f9e6` | `cd952f49f95bb27154ae77dbb103032d95f6e580` |
| madler/zlib `v1.4` | `dd9d5c2d62b52e8acb0e678de5768087eedce914` | `99623ef7097352da7993ba614161fd6a311e046e` |

Tag-resolution evidence: [libpng ref](https://api.github.com/repos/pnggroup/libpng/git/ref/tags/v1.6.59), [libpng tag object](https://api.github.com/repos/pnggroup/libpng/git/tags/a543b51f2de2904f3436830394b1013782f7f9e6), [zlib ref](https://api.github.com/repos/madler/zlib/git/ref/tags/v1.4), [zlib tag object](https://api.github.com/repos/madler/zlib/git/tags/dd9d5c2d62b52e8acb0e678de5768087eedce914). The exact downloaded headers say1.6.59/1.4; references below use peeled SHAs, never moving main.

| Official commit archive actually inspected | Compressed bytes | SHA-256 | Regular files / compressed + extracted bytes |
| --- | ---: | --- | ---: |
| [libpng codeload](https://codeload.github.com/pnggroup/libpng/tar.gz/cd952f49f95bb27154ae77dbb103032d95f6e580) | 1601579 | `ef1bccad2b2a58eb3c09e06ffe3b72b8604abda8b5011e4c4bb5391989040f26` | 614 /7968228 |
| [zlib codeload](https://codeload.github.com/madler/zlib/tar.gz/99623ef7097352da7993ba614161fd6a311e046e) | 1569285 | `f0d590dd90243a12f551ee13359bf6c634249c55b316fa2b7dbecabe7ae9a904` | 271 /5211196 |

Each download was bounded to12MiB and each archive plus extracted files to50MiB; only regular files/directories under a0700 private directory were accepted, no links or traversal. Neither archive approached50MiB, including the small tag/advisory JSON snapshots. Static artifacts remain under private directory identifier `cingcing-png-zlib-audit-*` (the exact location is in the local `/tmp/cingcing-png-zlib-audit-path` pointer). Upstream content was treated only as data. No release-signature/GPG validation or equivalence between a codeload archive and an upstream release tarball is claimed. The zlib site separately publishes a1.4 tar.gz digest `02dd159783677a749c04adbdd02b55b8a2bcc7e054f51b76b549199a916ad584`; that is **not** the different codeload artifact measured here.

[libpng LICENSE][P-license] is PNG Reference Library License version2, with historical license text and notices about other contrib/configure files. [zlib LICENSE][Z-license] carries the zlib license. Future vendoring must preserve the complete exact notices, mark our modifications, identify authors/origin, and ship a per-file notice inventory for the selected headers/core units; no blanket license conclusion about unused contrib/build files is needed. No license text was removed or source redistributed by this docs task.

| Inspected file | SHA-256 |
| --- | --- |
| libpng `LICENSE` | `bdb0a645ea18c60507d0368379b1ac5474b92255fcc2d115e07486a7672ba526` |
| libpng `png.h` | `5758258cb691e429bafbf16057210e2d9bfa2c33b6c4636a6db562480f39b273` |
| libpng `png.c` | `741727b68e19a187bea802c64aea509fa64c78b09fecf4f19822a6a31c324159` |
| libpng `pngmem.c` | `2dcf91e5f7d4aaa11c53cdac246223f405e5cc3e1c7ccccb7a40650c41465b56` |
| libpng `pngrutil.c` | `a1d62bc61c118b225c60549ea8de3065ae84642af56dd3776bf4692fb0f6aa5e` |
| libpng prebuilt config | `4172045bef3f4032089a697f18758e24e02a3873851108409f00dadf6deb2530` |
| zlib `LICENSE` | `e32ff4e00d9d94930537635291da39e7e612703334bf6fde8c7f1686fe8a45a2` |
| zlib `zlib.h` | `2c404dcaa08709c2a129aea18f3dad4fb5acc5cb52ef12b6223bf8e78c195801` |
| zlib `inflate.c` | `c91ab7595ba8ef11030af76a614fc3138d0ec4cf995f171a9f435e19b1e6d7bc` |
| zlib `deflate.c` | `f1d7780041bb7821cd6ddb3b95ae033b5e3b83cdb67c708973245932e42a316d` |
| zlib `zutil.c` | `c195fe0ff472545b231542ab6a633a97117710cea64f98c5d468775ed89eff55` |

## Security lookup, not vulnerability-free certification

The [official libpng advisory index](https://github.com/pnggroup/libpng/security/advisories) and its [API snapshot](https://api.github.com/repos/pnggroup/libpng/security-advisories?per_page=100) returned13 entries, snapshot SHA-256 `e3f35577e8f43b634e27263b7755b5aa3c3e1622c87c0e1e92ccea2901ea491d`. The following are the declared fixes/scope; this is not a proof that the candidate has no undiscovered vulnerabilities:

| Advisory | Declared repair / relevance to selected route |
| --- | --- |
| [CVE-2026-46675 / qvg3](https://github.com/pnggroup/libpng/security/advisories/GHSA-qvg3-h654-xq3j) |1.6.59 fixes stale zlib input after incomplete compressed ancillary handling;1.6.0–1.6.58 affected. Still read every row before read_end; strip/disable compressed metadata handlers. |
| [CVE-2026-40930 / c4v6](https://github.com/pnggroup/libpng/security/advisories/GHSA-c4v6-gxrq-6g2x) | Advisory covers1.8 trunk APNG and libpng-apng; choose unpatched-for-APNG1.6.59, no APNG additions, reject acTL/fcTL/fdAT before libpng. |
| [CVE-2026-34757 / 6fr7](https://github.com/pnggroup/libpng/security/advisories/GHSA-6fr7-g8h7-v645) | Declares1.6.57 patched; range text is broad `>=1.0.9`, so retain the explicit patched-version fact rather than treating a range comparison as a scanner verdict. PLTE/tRNS remain relevant. |
| [CVE-2026-33636 / wjr5](https://github.com/pnggroup/libpng/security/advisories/GHSA-wjr5-c57x-95m2) |1.6.56; Neon palette path. Proposed SIMD disabled independently of the fix. |
| [CVE-2026-33416 / m4pc](https://github.com/pnggroup/libpng/security/advisories/GHSA-m4pc-p4q3-4c7j) |1.6.56; palette/transparency pointer aliasing. Do not share read info with writer. |
| [CVE-2026-25646 / g8hp](https://github.com/pnggroup/libpng/security/advisories/GHSA-g8hp-mq4h-rqm3) | Index range ends1.6.54; official release news says1.6.55 repair; quantize is excluded from proposed configuration. |
| [CVE-2026-22801 / vgjq](https://github.com/pnggroup/libpng/security/advisories/GHSA-vgjq-8cw5-ggw8), [CVE-2026-22695 / mmq5](https://github.com/pnggroup/libpng/security/advisories/GHSA-mmq5-27w3-rxpp) |1.6.54; simplified APIs, excluded. |
| [CVE-2025-66293 / 9mpm](https://github.com/pnggroup/libpng/security/advisories/GHSA-9mpm-9pxh-mg4f) |1.6.52; simplified composite route, excluded. |
| [CVE-2025-65018 / 7wv6](https://github.com/pnggroup/libpng/security/advisories/GHSA-7wv6-48j4-hj3g), [CVE-2025-64720 / hfc7](https://github.com/pnggroup/libpng/security/advisories/GHSA-hfc7-ph9c-wcww), [CVE-2025-64506 / qpr4](https://github.com/pnggroup/libpng/security/advisories/GHSA-qpr4-xm66-hww6), [CVE-2025-64505 / 4952](https://github.com/pnggroup/libpng/security/advisories/GHSA-4952-h5wq-4m42) |1.6.51; simplified/quantize paths excluded; exclusion is not a reason to use an old tag. |

The [zlib maintainer site](https://zlib.net/) and pinned [1.4 ChangeLog][Z-changes] describe repairs involving dictionary/reset windows, inflateSync/Prime/Back, deflatePrime/ResetKeep and gzip/minizip, including CVE-2026-85091. The [official zlib advisory API](https://api.github.com/repos/madler/zlib/security-advisories?per_page=100) returned an empty array (SHA-256 `4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945`); empty GitHub advisories is **not** absence of security issues. We do not invoke dictionary, sync, prime, copy, gzip, minizip or contrib APIs. Recheck maintainer releases/advisories and configuration-relevant fixes before later acquisition/build/activation; no continuously current or comprehensive third-party vulnerability settlement is claimed.

## Proposed reproducible build profile

This section is a selection for review, **not a tested build**. Use fixed local clang/SDK, explicit C source/object lists, no upstream configure/CMake/shell/test execution or `-lpng`/`-lz` system resolution. Preserve the extracted originals and keep each local patch separately hashed. Proposed libpng units: `png.c pngerror.c pngget.c pngmem.c pngread.c pngrio.c pngrtran.c pngrutil.c pngset.c pngtrans.c pngwrite.c pngwio.c pngwtran.c pngwutil.c`. Exclude `pngpread.c` and all examples/contrib/architecture directories. Proposed zlib units: `adler32.c crc32.c deflate.c inflate.c inffast.c inftrees.c trees.c zutil.c`; no gz/compress/uncompr/infback/contrib units.

- zlib: `Z_SOLO`, C11, no DEBUG/BUILDFIXED/DYNAMIC_CRC_TABLE/MAKEFIXED/MAKECRCH/GEN_TREES_H, no caller build flags. [Z_SOLO init][Z-init] rejects missing callbacks instead of installing defaults; [default allocator bodies][Z-default] are conditional on not-Z_SOLO. Prebuilt [fixed inflate tables][Z-fixed] and fixed CRC tables avoid selected runtime generation; this does not audit libSystem/loader behavior.
- libpng: derive a checked-in, reviewed `pnglibconf.h` from [this exact prebuilt configuration][P-config], preserving supported sequential read/write, user memory, setjmp, user limits, integer accessors, read palette/gray expansion, filler/gray-to-RGB,16-bit strip, transparency and Adam7 read. Writer produces only noninterlaced RGBA8, fixed filter NONE, deflate level6/requested window15/memLevel8/strategy Z_DEFAULT_STRATEGY. Libpng can reduce the effective window for small data in pngwutil.c381–401;15 is an upper bound, not a measured constant. No read/write info objects or row storage are shared.
- Remove simplified/progressive/stdio/console I/O, arbitrary user transforms/chunks, unknown-chunk retention, text/time/ICC/EXIF/other metadata handlers, quantize, background/gamma/colorspace conversion and floating-point features. Retain tRNS decoding. Set all architecture OPT macros to0, including ARM_NEON/INTEL_SSE/RISCV_RVV/MIPS_MSA/MIPS_MMI/POWERPC_VSX/LOONGARCH_LSX; [automatic Neon selection][P-simd] otherwise follows host macros. No silent fallback to the broad prebuilt profile if the curated configuration fails to compile.
- The exact enabled-macro list, dependency resolution and preprocessed reachable sources must be independently reviewed before a build is called closed. Bind PNG_ZLIB_VERNUM=0x1400 to the pinned1.4 header rather than the prebuilt header's0/unknown; pngpriv.h1023–1037 otherwise permits that unknown-version bypass. All units use the same verified zlib include path and Z_SOLO definition. Set chunk/read buffers8192 and width/height limits8192; the wrapper independently caps pixels20000000, input10000000 bytes and chunks4096. No chunk malloc/cache limit0 (which means unlimited). No CRC-ignore or Adler-disable option.
- libpng still contains explicit default malloc/free entry points even with USER_MEM. Compile only its units with scoped symbol redirection to private fail-closed `cingcing_png_forbidden_malloc/free` stubs, implemented without allocation/logging and ending the owned child with a fixed failure exit; do not redirect libc globally. Inspect preprocessed calls, object imports and final link map. This guard is a proposed fail-closed backstop, not proof of runtime malloc absence or a completed source patch.

## Allocation and cleanup ledger

Rows describe **observed source facts** and the proposed closure consequence. A callback return NULL is not followed by system allocation in `png_malloc_base`; missing callback/context would reach its default branch, which must be made unreachable and guarded. Supply both callbacks during `_2` creation, not later via `png_set_mem_fn`. Install explicit bounded [read][P-read-io]/[write][P-write-io] callbacks before any I/O; the creators initially select default I/O (pngread.c72–76), which is not an allowed FILE/stdio backend in this profile.

| Stage | Inspected path | Consequence / required evidence |
| --- | --- | --- |
| First read/write object | `_2` creators call `png_create_png_struct`; [callbacks are installed before first png_struct allocation][P-create]. zstream hooks/opaque set before return. | Arena-owned Job/context must exist first. Capture creation allocation, return-NULL and version/error paths, not only row decode. Full temporary create_struct remains a storage gap below. |
| Info objects and arrays | [create_info][P-info] uses png_malloc_base with nonnull png_ptr; [array growth][P-array] checked alloc+copy retains old until caller frees. | Every read/write/end-info allocation and overlap charged. Avoid high-level read_png's per-row ownership; own one checked full RGBA plane and bounded row access. Legacy png_info_init_3 uses png_malloc_base(NULL) (png.c428–454); prohibit that API, its direct system free and guard both fallback symbols. |
| Memory primitives | [png_malloc/calloc/warn/default/free][P-memory] route through callbacks when present. | Use arena-backed checked calloc for the custom png allocator; NULL refusal stays NULL. No call to deprecated default functions. free callback records any arena error monotonically; it must not throw/longjmp during destroy. |
| Error initialization | [longjmp setup][P-jump] embeds normal ABI jmp_buf or allocates a larger one via png_malloc_warn. [destroy_png_struct][P-dummy] copies state to keep callbacks through free. | Check setup NULL; stable arena-owned handle ledger survives C longjmp. Larger buffer and destruction included in failure injection. No caller variables made indeterminate by setjmp may drive cleanup. |
| zlib adapter from libpng | [png_zalloc/zfree][P-zalloc] checked multiplication, warn-alloc and png_free; common creator installs them. | Both read and write streams use the same arena closure from first init, including deferred requests. Zero product returns NULL under our explicit policy; no one-byte substitution. |
| Read initialization/deferred IDAT | [inflate claim/reset/init][P-inflate], [row initialization][P-row] and [IDAT buffer growth][P-idat]. | Account zstream state/window, read_buffer, big_row_buf/big_prev_row and Adam7 passes. Increasing IDAT sizes and late OOM need tests. Existing old/new lifetimes stay charged exactly as source performs them. |
| Transforms | [quantize/gamma/expansion allocations][P-transform], gamma tables in png.c; Neon riffled palette cleanup in read destroy. | Quantize/gamma/SIMD paths excluded by config, not merely by intended usage. Palette/alpha copies and selected expand paths remain arena-owned. Wrapper's full frame/scale/rotation/row scratch is additional covered memory. |
| Ancillary/chunks | [text/ICC/EXIF/palette/unknown setters][P-set], read handlers in pngrutil. | Disable compressed text/ICC/EXIF and retained unknown chunks. Wrapper CRC-checks ignored ancillary bytes without decompressing/storing them; first profile explicitly rejects iCCP/eXIf. PLTE/tRNS remain checked and decoded. APNG rejected independently before library dispatch. |
| Write initialization/deferred output | [deflate claim][P-deflate], [compression buffers][P-zbuffers], [writer row/filter scratch][P-write-row]. | New writer/info, fixed settings only; no metadata setters or borrowed read info. Charge output accumulation, zbuffer list, row/filter buffers and deflate objects even if allocated on the first row rather than creation. |
| Read cleanup | [read destroy][P-read-destroy] frees rows/read/palette/alpha, inflateEnd, optional saved/unknown/transform state, then info and png object. [info cleanup][P-info-free] handles metadata/rows. | Destroy on every truncated/CRC/OOM/longjmp path, including partially created info. Free wrapper allocations after codec destroy; preserve allocator corruption/leak and failed close even when child exits. |
| Write cleanup | [write destroy][P-write-destroy] ends deflate and frees zbuffers/rows/filters/palette, then object/jmpbuf. | Failed write callback/EPIPE, output cap and allocation failure cannot publish bytes. No cleanup callback may forgive a previous failure. |
| Direct zlib preflight initialization | [inflateInit2_][Z-init] allocates state through ZALLOC and cleans failed reset; [updatewindow][Z-window] allocates window later. | z_stream itself, opaque ledger and all scratch live in arena before first init; explicit zalloc/zfree. Force deferred-window allocation with split input/output, not just single-call examples. |
| zlib decode reset/end | [reset/reset2][Z-reset] may free an incompatible window; [inflateEnd][Z-end] frees window and state. | Test retained-window/reset and changed-window/free/reallocation plus error exits. No reset extends budgets or clears a sticky arena failure. |
| zlib encoder init/end | [deflateInit2_][Z-deflate] allocates state/window/prev/head/pending via hooks; partial failure calls deflateEnd. [end][Z-deflate-end] frees all. | Default window15/memLevel8 still has multiple simultaneous allocations. Test first through last init allocation failure and encode/finalization failures. Copy/dictionary/prime/gzip/back APIs not in the helper call graph. |

### Zero-sized allocations and lifetime facts

libpng's [size gateway][P-memory] checks the platform size range but can pass zero to a user callback; its internal array helper rejects zero element counts/sizes. `png_zalloc` guards multiplication then calls warn-allocation, including a possible zero product. zlib initialization paths in this pin request positive state/window/hash sizes for the selected parameters. **Inference requiring tests:** selected normal callbacks should not need a successful zero allocation. Proposed policy is return NULL, record fixed ZERO_ALLOCATION in the arena-owned ledger and fail the job; `free(NULL)` remains a no-op. Do not map zero to1, return a fabricated nonnull sentinel, or weaken the arena's INVALID_SIZE rule. A required zero-allocation compatibility change would need a new reviewed source/callsite contract, not an implementer's automatic repair.

Use `size_t` checked multiplication for direct zalloc count*size before arena_calloc; the libpng adapter also has its own overflow guard. Each custom free verifies the exact arena pointer; no foreign pointer gets passed to system free. Libpng array growth and wrapper rotation/reallocation can require old+new at once; arena capacity includes both. No codec-memory backing file or uncharged copied input/output plane is permitted.

## Unclosed working storage and baseline inventory

This is the principal reason **allocator-pluggable is not yet allocator-closed**:

| Storage observed in pinned source | Classification and proposed action |
| --- | --- |
| `png_struct create_struct` in common creator; `png_struct dummy_struct` during destroy | Full fixed codec-control copies, not a small scalar ABI exception. Move bootstrap/destroy scratch into separately charged arena-owned context slots via narrow private-build patch; keep them alive until callbacks/jmp cleanup finish. Review creator's temporary setjmp separately. |
| pngrutil chunk header8, CRC4, skip scratch PNG_INFLATE_BUF_SIZE, IHDR13, PLTE byte array768 **and** png_color[256], tRNS scratch, IDAT discard scratch | Reachable input/pixel/codec buffers. [Examples][P-stack-read] are not baseline. Give each simultaneously live range a distinct arena-backed slot; do not blindly alias a single scratch area across nested CRC calls. |
| pngwutil signature8, chunk header8, CRC4, IHDR13; metadata compressor output[1024] | [Writer buffers][P-stack-write] must move into charged writer scratch. Metadata compressor is config-excluded. Disabled transform/metadata arrays need preprocessed absence evidence, not a text-search assertion. |
| zlib inflate_table `count[MAXBITS+1]`/`offs[MAXBITS+1]`, trees gen_codes `next_code[MAX_BITS+1]` | [Fixed working arrays][Z-stack], dependent on stream data; patch to arena-allocated inflate/deflate state scratch and update internal callsites. BUILDFIXED/GEN_TREES_H paths excluded. |
| PNG error-message arrays and metadata numeric formatting | Disable ERROR_TEXT/WARNINGS/console/time/float formatting in reviewed config; no raw strings sent to diagnostics. If a required formatting array remains reachable, move it too rather than declaring it free baseline. Fixed callback error codes replace upstream prose. |
| Readonly CRC/Huffman/transform tables; executable/header constants | Candidate input-independent baseline; record exact object/section sizes from a future built binary. Static tables' existence is source fact, complete baseline closure is not. |
| C scalar locals, fixed control jmp_bufs, stack frames/call depth; loader/libSystem/syscall wrappers/TLS/lazy init | Unqualified baseline. Review generated stack-size data plus call graph, no VLA/alloca/input recursion. No certified baseline bytes, RSS cap, arbitrary memory-corruption containment or descendant-process sandbox follows. |

A source symbol scan helped locate these paths but is not a proof about compiler-introduced calls, disabled branches, runtime libraries, call depth or hidden init. Future closure evidence must combine selected preprocessed sources, object/link imports, per-call allocation/failure transcripts and reviewed scratch lifetime maps. Do not run an unmodified library and label its stack buffers as arena accounted.

## Strict framing + complete decoding proposal

Use the dated [PNG Third Edition Recommendation, June24 2025](https://www.w3.org/TR/2025/REC-png-3-20250624/#5DataRep) for signature/chunk/ordering rules, plus explicit narrower application refusals. A read callback counts bytes **requested** by libpng, not compressed bytes actually consumed by inflate. In particular [png_read_end's comment][P-end-caveat] admits remaining IDAT data/Adler32 can be skipped. Custom allocators and CRC policy do not repair that proof gap.

The wrapper must first copy the bounded original input into arena memory and independently walk it using checked subtraction/addition: exact8-byte signature; each chunk length<=2^31-1 and within remaining input; four alphabetic type bytes with the reserved bit valid; CRC of type+payload for **every** chunk, even ignored ancillary. Require exactly one first IHDR length13, valid color/depth/method/interlace combinations, dimensions1..8192 and product<=20000000; PLTE/tRNS counts/order/color constraints; one contiguous nonempty-total IDAT run; exactly one IEND length0 at exact EOF. Reject unknown critical chunks, duplicate singleton/illegal known ordering, acTL/fcTL/fdAT anywhere, more than4096 chunks, truncation, overflow and trailing bytes/concatenated PNGs. A CRC-valid unknown ancillary chunk may be skipped without retaining key/body; no unknown name appears in receipts.

Then a separate zlib-only pass walks the already validated IDAT extents without building an unbounded extent list. Inflate with windowBits15, arena allocators and arena-owned32768-byte drain scratch. Calculate exact filtered-byte count from IHDR, including all nonempty Adam7 passes with checked ceil divisions/multiplications. Require Z_STREAM_END with Adler validated, exactly that decoded byte count and **all** IDAT payload consumed, not only libpng's file cursor reaching IEND. Reject dictionary requests, truncated trailers, extra zlib members/padding/unused compressed bytes, excessive output and no-progress loops. Count fed/remaining bytes explicitly across IDAT boundaries rather than trusting potentially narrow total_in. End this preflight stream before the full libpng pass. This is a proposed independent validation pass, not code run in this audit; its extra CPU remains under the same5000ms whole-job deadline.

Full decode then reads all rows and all Adam7 passes into one arena-owned RGBA8 plane (maximum80000000 pixel bytes), normalizing palette/gray/tRNS and16-bit input with explicit strip policy, and calls read_end only after rows. No gamma/ICC/color-management promises. Destroy reader before fresh RGBA8 writer creation where lifetimes allow; any scale/rotation planes and old/new resize peaks remain charged. Encode only freshly constructed IHDR+IDAT+IEND; independently scan the resulting PNG again and validate the encoded IDAT stream/geometry, never copy source compressed chunks or read info metadata. Fail output overflow rather than silently degrade/retry.

The first offline profile proposed here is **PNG_RGBA8_NO_PROFILE_V1**: iCCP/eXIf cause fixed METADATA_UNSUPPORTED; other non-pixel ancillary metadata is CRC-checked then discarded and is not copied to output. It does **not** pretend EXIF orientation was applied to unsupported metadata. PNGs without eXIf have identity orientation by this profile. Full image-service EXIF/ICC compatibility and tool rendition/scaling acceptance remain separate reviewed work, coordinated with the JPEG assignment through root only. This conservative profile is not a change to live routing/authorization or to the existing fixture-v1 adapter.

Retain one captured child, inclusive268435456-byte arena,5000ms monotonic parent deadline,64KiB diagnostic streams and **65536-byte fd4 qualification output cap**; no silent increase from the synthetic controller. Input admission remains<=10000000 bytes, all helper copies charged. Larger valid encoded outputs fail OUTPUT_LIMIT in this offline profile. The existing image contract's10000000 normalized-byte ceiling,600000 tool-byte ceiling and1048576 JSON budget are not promises that this smaller qualification route supports them. No fd/control path becomes a production decoder export. Parent must await actual child exit, ChildProcess close and each input/output/diagnostic pipe close even after kill/timeout/error; unknown cleanup retains the captured handle and admission references. Leak/corruption/close/output failure cannot become healthy via exit. Existing allocator controller and receipt format are not edited or reused as proof for this new codec.

## Remaining gates and evidence boundary

No compiled macro profile, patched library, allocation trace, hostile-byte result, stack/link map or end-to-end normalization measurement exists yet. The source candidates and specific closure gaps are inspectable facts; success of the proposed patches is untested. The next assignable plan starts with callback/configuration/allocator evolution and scratch closure, then framing, then the offline codec. It must stop at each review checkpoint on any unexplained allocation, zero-size requirement, lifetime alias, unbounded path or unconfirmed cleanup. New capability stays unavailable until independent source/config/baseline and hostile-byte review; source pins and a clean advisory lookup alone confer no authority.

## Immutable source references

[P-read-io]: https://github.com/pnggroup/libpng/blob/cd952f49f95bb27154ae77dbb103032d95f6e580/pngrio.c#L28-L110
[P-write-io]: https://github.com/pnggroup/libpng/blob/cd952f49f95bb27154ae77dbb103032d95f6e580/pngwio.c#L29-L162
[P-release]: https://github.com/pnggroup/libpng/blob/cd952f49f95bb27154ae77dbb103032d95f6e580/ANNOUNCE#L1-L35
[P-license]: https://github.com/pnggroup/libpng/blob/cd952f49f95bb27154ae77dbb103032d95f6e580/LICENSE#L1-L69
[P-config]: https://github.com/pnggroup/libpng/blob/cd952f49f95bb27154ae77dbb103032d95f6e580/scripts/pnglibconf.h.prebuilt#L18-L225
[P-create]: https://github.com/pnggroup/libpng/blob/cd952f49f95bb27154ae77dbb103032d95f6e580/png.c#L255-L361
[P-info]: https://github.com/pnggroup/libpng/blob/cd952f49f95bb27154ae77dbb103032d95f6e580/png.c#L364-L387
[P-array]: https://github.com/pnggroup/libpng/blob/cd952f49f95bb27154ae77dbb103032d95f6e580/pngmem.c#L108-L165
[P-memory]: https://github.com/pnggroup/libpng/blob/cd952f49f95bb27154ae77dbb103032d95f6e580/pngmem.c#L49-L255
[P-jump]: https://github.com/pnggroup/libpng/blob/cd952f49f95bb27154ae77dbb103032d95f6e580/pngerror.c#L539-L648
[P-dummy]: https://github.com/pnggroup/libpng/blob/cd952f49f95bb27154ae77dbb103032d95f6e580/pngmem.c#L24-L38
[P-zalloc]: https://github.com/pnggroup/libpng/blob/cd952f49f95bb27154ae77dbb103032d95f6e580/png.c#L101-L134
[P-inflate]: https://github.com/pnggroup/libpng/blob/cd952f49f95bb27154ae77dbb103032d95f6e580/pngrutil.c#L375-L515
[P-row]: https://github.com/pnggroup/libpng/blob/cd952f49f95bb27154ae77dbb103032d95f6e580/pngrutil.c#L4587-L4687
[P-idat]: https://github.com/pnggroup/libpng/blob/cd952f49f95bb27154ae77dbb103032d95f6e580/pngrutil.c#L4180-L4290
[P-transform]: https://github.com/pnggroup/libpng/blob/cd952f49f95bb27154ae77dbb103032d95f6e580/pngrtran.c#L481-L853
[P-set]: https://github.com/pnggroup/libpng/blob/cd952f49f95bb27154ae77dbb103032d95f6e580/pngset.c#L792-L1100
[P-deflate]: https://github.com/pnggroup/libpng/blob/cd952f49f95bb27154ae77dbb103032d95f6e580/pngwutil.c#L307-L450
[P-zbuffers]: https://github.com/pnggroup/libpng/blob/cd952f49f95bb27154ae77dbb103032d95f6e580/pngwutil.c#L454-L597
[P-write-row]: https://github.com/pnggroup/libpng/blob/cd952f49f95bb27154ae77dbb103032d95f6e580/pngwutil.c#L1930-L1995
[P-read-destroy]: https://github.com/pnggroup/libpng/blob/cd952f49f95bb27154ae77dbb103032d95f6e580/pngread.c#L760-L855
[P-info-free]: https://github.com/pnggroup/libpng/blob/cd952f49f95bb27154ae77dbb103032d95f6e580/png.c#L483-L680
[P-write-destroy]: https://github.com/pnggroup/libpng/blob/cd952f49f95bb27154ae77dbb103032d95f6e580/pngwrite.c#L985-L1053
[P-simd]: https://github.com/pnggroup/libpng/blob/cd952f49f95bb27154ae77dbb103032d95f6e580/pngpriv.h#L118-L242
[P-stack-read]: https://github.com/pnggroup/libpng/blob/cd952f49f95bb27154ae77dbb103032d95f6e580/pngrutil.c#L1033-L1064
[P-stack-write]: https://github.com/pnggroup/libpng/blob/cd952f49f95bb27154ae77dbb103032d95f6e580/pngwutil.c#L61-L106
[P-end-caveat]: https://github.com/pnggroup/libpng/blob/cd952f49f95bb27154ae77dbb103032d95f6e580/pngread.c#L739-L751
[Z-license]: https://github.com/madler/zlib/blob/99623ef7097352da7993ba614161fd6a311e046e/LICENSE#L1-L19
[Z-changes]: https://github.com/madler/zlib/blob/99623ef7097352da7993ba614161fd6a311e046e/ChangeLog#L4-L78
[Z-init]: https://github.com/madler/zlib/blob/99623ef7097352da7993ba614161fd6a311e046e/inflate.c#L181-L219
[Z-window]: https://github.com/madler/zlib/blob/99623ef7097352da7993ba614161fd6a311e046e/inflate.c#L246-L278
[Z-reset]: https://github.com/madler/zlib/blob/99623ef7097352da7993ba614161fd6a311e046e/inflate.c#L100-L178
[Z-end]: https://github.com/madler/zlib/blob/99623ef7097352da7993ba614161fd6a311e046e/inflate.c#L1164-L1173
[Z-deflate]: https://github.com/madler/zlib/blob/99623ef7097352da7993ba614161fd6a311e046e/deflate.c#L388-L531
[Z-deflate-end]: https://github.com/madler/zlib/blob/99623ef7097352da7993ba614161fd6a311e046e/deflate.c#L1312-L1329
[Z-default]: https://github.com/madler/zlib/blob/99623ef7097352da7993ba614161fd6a311e046e/zutil.c#L182-L316
[Z-fixed]: https://github.com/madler/zlib/blob/99623ef7097352da7993ba614161fd6a311e046e/inftrees.c#L313-L372
[Z-stack]: https://github.com/madler/zlib/blob/99623ef7097352da7993ba614161fd6a311e046e/inftrees.c#L59-L81

## Documentation validation for this dispatch

Private static validation log: `/tmp/cingcing-png-zlib-doc-validation.log`. Checks resolve every reference definition and local document link, compare both proposed pins/archive digests against the captured Git API/archive manifest, verify all38 immutable file/line ranges against the actual downloaded files, and check the listed file digests. `git diff --cached --check` validates the staged documents; protected C/controller/manual tests/old report remain byte-identical to reviewed root4b25193. No native test, upstream executable/build script, plugin/full repository build/test or old experiment was run. These checks validate provenance/references/document scope, not a working decoder or the success of proposed patches.
