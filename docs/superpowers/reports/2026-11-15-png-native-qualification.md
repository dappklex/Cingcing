# PNG Task1A source/static capsule — not PNG qualification

**Status: delivered for independent root STATIC review only. Native execution and decoder capability remain `CAPABILITY_UNAVAILABLE`.** This is the separately assigned source/config/bridge/static subphase after root951f322; it does not finish Task1's native callback probes or authorize Task2/3. Normal merge5c9d33e preserves history; its five documentation conflicts took root's accepted status text. No old evidence was rewritten.

## Source acquisition and official security recheck

Lookup date2026-11-15 Asia/Shanghai. Reused the private archives recorded by the [source audit](2026-11-15-png-zlib-source-audit.md), rehashed BEFORE opening, rejected nonregular/nondirectory members, absolute/traversal/foreign-root paths and duplicate selected names, bounded archive+regular contents to50MiB per upstream, and extracted only a literal core/header/license allowlist. Nothing from upstream was executed, configured, generated, patched or installed. No release-signature/GPG authenticity or equivalence to another release-tarball digest is claimed.

| Source       | Exact commit                               | Codeload bytes / SHA256                                                      | Selected originals       |
| ------------ | ------------------------------------------ | ---------------------------------------------------------------------------- | ------------------------ |
| libpng1.6.59 | `cd952f49f95bb27154ae77dbb103032d95f6e580` | 1601579 / `ef1bccad2b2a58eb3c09e06ffe3b72b8604abda8b5011e4c4bb5391989040f26` | 14 C +6 headers +LICENSE |
| zlib1.4      | `99623ef7097352da7993ba614161fd6a311e046e` | 1569285 / `f0d590dd90243a12f551ee13359bf6c634249c55b316fa2b7dbecabe7ae9a904` | 8 C +10 headers +LICENSE |

[UPSTREAM.json](../../../native/png/UPSTREAM.json) lists every selected original's exact byte length, SHA256, immutable origin and license file; all40 compare byte-for-byte to their verified archive members. [Notices](../../../native/png/THIRD_PARTY_NOTICES.md) preserve full original PNG Reference Library License v2/historical notices and zlib license. New local wrappers/config/manual tooling are marked Cingcing MIT, not upstream output. No APNG/palette/storage overlay was applied. The mandatory pre-expansion palette validator remains absent/unqualified.

Official recheck: [libpng release page](https://libpng.sourceforge.io/) still listed1.6.59 and [zlib home](https://zlib.net/) listed1.4. The official [libpng advisory API](https://api.github.com/repos/pnggroup/libpng/security-advisories?per_page=100) returned13, SHA256 `e3f35577e8f43b634e27263b7755b5aa3c3e1622c87c0e1e92ccea2901ea491d`; [zlib API](https://api.github.com/repos/madler/zlib/security-advisories?per_page=100) returned0, SHA256 `4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945`. These equal the prior snapshot, not a vulnerability-free guarantee. Libpng's qvg3 fix explicitly names1.6.59; its c4v6 all-versions entry is the APNG fork/trunk scope, excluded here; broad6fr7 text retains its explicit1.6.57 patched-version fact. Zlib's official1.4 security-fix notes are unchanged. No observed new advisory required silently changing a pin. Web-tool GitHub API fetches failed; bounded HTTPS reads of the same official APIs succeeded and their raw JSON is private. Moving release/advisory pages are lookup facts, never immutable source proof.

Immutable source facts: [PNG creator](https://github.com/pnggroup/libpng/blob/cd952f49f95bb27154ae77dbb103032d95f6e580/png.c#L255-L361), [memory/fallback](https://github.com/pnggroup/libpng/blob/cd952f49f95bb27154ae77dbb103032d95f6e580/pngmem.c#L24-L255), [jmp setup/free](https://github.com/pnggroup/libpng/blob/cd952f49f95bb27154ae77dbb103032d95f6e580/pngerror.c#L539-L648), [zlib Z_SOLO init](https://github.com/madler/zlib/blob/99623ef7097352da7993ba614161fd6a311e046e/inflate.c#L178-L229), [Z_SOLO utility exclusion](https://github.com/madler/zlib/blob/99623ef7097352da7993ba614161fd6a311e046e/zutil.c#L182-L316). The existing audit supplies the remaining immutable allocation-site references; mutable upstream main is not an audit pin.

## Actual interfaces and execution fence

`createPngQualification()` accepts no arguments. The fixed manual module exports `PNG_CASES` (six future callback controls) and returns frozen `{inspectCapsule(), buildStatic(), runCase(name), saveReport(), cleanup()}`. Factory verifies all49 literal source/profile/notice/allocator pins and the complete native/png file allowlist BEFORE tools. Missing capsule is fixed CAPABILITY_UNAVAILABLE; changed bytes/extra files/symlinks SOURCE_MISMATCH. Public compiler/path/flags/limit/execute options do not exist. Every runCase, including known cases, refuses CAPABILITY_UNAVAILABLE; there is no environment/CLI/test boolean enabling native execution. Imports do no compilation. The fixed no-argument CLI only performs a static build. No production module imports this manual module.

C exports are trusted local-only: `png_job_open(Arena*,PngJob**)`, `png_job_init_callbacks(PngJob*)`, `png_job_destroy(PngJob**)`; libpng `png_job_malloc/free/fatal/warning` and direct `png_job_zalloc/zfree`; fixed forbidden malloc/free stubs. They implement a callback candidate, not a qualified service decoder. No frame/decode/encode API is stubbed as successful. PngCode/PngStage use the plan's exact closed enum order. New C header's version checks require10659/0x1400 and Z_SOLO/user-memory/setjmp.

Job, its1024-entry pointer/byte ledger, sticky first error, png/info handle fields, direct z_stream and counters are allocated INSIDE the canonical arena via a real void* receiver. Positive checked calloc only, align64. Zero callback returnsNULL/latches PNG_ZERO_ALLOCATION; checked count*size precedes allocator calls; exhaustion maps PNG_ARENA_LIMIT; no sentinel/system fallback. Free(NULL) is a no-op before context lookup. Nonnull frees compare exact live ledger entries before touching the allocator; foreign/interior/double frees latch corruption and do not call libc. Allocator free failure retains the entry; unknown live entries prevent Job release. The context is an actual trusted C constructor pointer, not a wire/model pointer, magic-field authentication or arbitrary-pointer memory-safety boundary.

Both read/write `_2` creators receive Job/error/malloc/free from the FIRST creator entry, info/jump buffers remain in Job/codec storage, and mutable handles needed across longjmp are not newly modified C automatic cleanup variables. Destruction releases only known actual handles, records inflate/deflate End failures, refuses to discard a nonempty ledger/unknown stream and preserves the first failure even if Job free succeeds. Free callbacks never longjmp. Unexpected fatal during destruction and forbidden upstream fallback stop with fixed exit70 without formatting/heap/log prose; those native paths have NOT been executed/tested. Upstream warnings/error strings are never examined/emitted by the bridge.

`png-helper.c` is deliberately a non-executing scaffold: main only `_exit(70)`, no option can launch its dormant callback worker. The dormant worker checks public pthread HIGH/size and its local marker, then open→init→destroy on that one worker. **There is no arena-stack allocation/mprotect/attr/create/join/unwind bootstrap in this subphase.** This missing actual project route keeps execution blocked; the marker check alone is not stack-origin/guard/join proof. No main input/codec processing, fd parser, image bytes, row decode, encode, output publication or extra user thread exists. Future bootstrap fields are trusted arena-owned arguments, never IPC evidence.

## Fixed profile and build identities

Curated [pnglibconf.h](../../../native/png/config/pnglibconf.h) is a new local allowlist, not a copied generated broad config. Sequential read/write, user callbacks/setjmp/user limits, integer APIs, tRNS, palette/gray expansion, filler, gray→RGB,16→8 strip and Adam7 read remain selected. Simplified/progressive/stdio/console/text/time/ICC/EXIF/gamma/colorspace/floating/arbitrary user transform/unknown retention are absent. All seven architecture OPT macros are0; no architecture units. PNG_ZLIB_VERNUM equals0x1400; zlib1.4 uses Z_SOLO and NO_GZIP, fixed tables and no default allocator/generator/debug paths. No CRC-ignore/Adler-disable option. This is a STATIC profile check, not functional pixel/palette/metadata proof.

[build-profile.json](../../../native/png/config/build-profile.json) fixes25 source units,19 headers, five include directories, compiler path/hash, SDK headers/identity files, target and exact argument arrays. C11/O1/Wall/Wextra/Werror/Wvla/Werror=vla/fno-common/fstack-usage/arm64/macOS27.0; no inherited flags/environment, shell, pkg-config, upstream scripts or -lpng/-lz. Only14 libpng units receive scoped malloc/free redirection; canonical allocator and our wrappers do not. Explicit macro/preprocessed/object/LLVM artifacts, link map, nm/otool/size facts are collected privately. Hash checks always compare to the SAME literal trusted manifest before discovery, every compile and after link; they are not an atomic snapshot against malicious concurrent ABA edits.

| Identity                         | Recorded fact                                                                                                  |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| OS / build / arch / Node         | `27.0 / 26A428 / arm64 / v25.2.1`                                                                              |
| Compiler                         | `Apple clang21.0.0 clang-2100.4.1.1 / SHA256 fc5e3cbba6ad54059295cad716aacb05ace8235f5f7a6031f1d8c15d24bd6d66` |
| SDK                              | `macosx27.2 / SDKSettings.json 82165b15ee21419d4cffaba8895797391b908ac9499ba70f561f3e1bd16758d6`               |
| SDK libSystem.tbd                | `530128010020e5d9a9f76baddabf8a93dc0607632ba3787b7e43ced0152f5df5`                                             |
| Canonical h                      | `6acc8ef5d38f3d31dedb33c4db52b3c1c601bdc2768d8a47b46dc22a6622cb3d`                                             |
| Canonical c                      | `29ef20c0036a34afbddead4eb60102e62dff87c4d7255ad2efedd755e2f71d36`                                             |
| Curated config                   | `cfe320b2f09e952eb3a1da7de13fea69372b2bb9bcfb0f047b322e9c63534cb9`                                             |
| Build profile                    | `aac2d7c3c23ddb601a3bee1b621d972a9d57c9d1eb402f79ef0dcff5ec85a55e`                                             |
| png-job.h                        | `f7bb486e5872114c2c3d38758007692d59aaf20210247996e5b6688d2b3e8105`                                             |
| png-memory.c                     | `9d4023b3357388e5df3cf0a2f018d66c1e235084371de659528e29f5dd8f2b93`                                             |
| png-helper.c                     | `e88f454748edc9478c2f6329e98ff36dc96e1dc6fed6aa4843b53324b796d74d`                                             |
| UPSTREAM.json                    | `a9d343841e6718c9e15bd143c82fd00f5a4a7838f3d66caa4f5c2a886c4576df`                                             |
| Current candidate NEVER EXECUTED | `a9396c40b7967c4b33a52613b018ee35a93dfa8d3662400972a706533bdffa7e`                                             |
| Macro table                      | `6ec62af32d8186a62f6667bf99c4a5a35aa4e487429437b1cda149e9b0fa2537`                                             |
| Static inventory                 | `2ec019d5113887bc0f7e36fcdc22a48d2ac921c201dfc8bf346a65e903eda944`                                             |
| Link map                         | `1657119dbf8a18c5e3b0658a525e77ae6cdf396023b4e7d926f9738207fcbbae`                                             |

The final candidate is linked only to `/usr/lib/libSystem.B.dylib`; nm imports: memcpy/memmove/memcmp/bzero, compiler memcpy_chk/stack guard/fail, mmap/munmap, setjmp/longjmp, pthread_self/get_stackaddr_np/get_stacksize_np, \_exit and abort. No malloc/free/realloc/calloc/stdio/system-zlib/libpng imports observed. This is NOT closure proof from an absent symbol. Actual binary sections: text65808, readonly text const7824+cstrings1015, data-const912+GOT128, unwind744+eh-frame72 bytes; platform/link/page/loader quantities are not an arena or total bound. Link paths/UUID can vary across builds; no bit-reproducibility claim beyond this exact recorded artifact.

## Storage, lifetimes and callmap reconciliation

The private `current-static-evidence.json` contains the exhaustive compiler-emitted per-unit function/direct-call/indirect-site list, all stack records, all89 global declarations with IR hashes and per-unit object/preprocessed/LLVM hashes.89 includes3 extern constant references (86 definitions); no emitted mutable global definition was found. Input-independent readonly table/string lifetime is process-long; the Appendix identifies their types/counts and inferred target sizes. The source originals plus profile remain independently inspectable; optimized IR can inline/remove source objects. Neither this extraction nor a symbol scan claims every source/error route is proven closed.

| Actual unit               | Emitted functions | Global declarations (incl externs) | Largest single compiled static frame bytes |
| ------------------------- | ----------------: | ---------------------------------: | -----------------------------------------: |
| `libpng/png.c`            |                23 |                                 15 |                                       1040 |
| `libpng/pngerror.c`       |                 9 |                                  1 |                                        256 |
| `libpng/pngget.c`         |                12 |                                  0 |                                         16 |
| `libpng/pngmem.c`         |                10 |                                  0 |                                        784 |
| `libpng/pngread.c`        |                11 |                                  0 |                                         80 |
| `libpng/pngrio.c`         |                 2 |                                  0 |                                         16 |
| `libpng/pngrtran.c`       |                12 |                                  0 |                                         48 |
| `libpng/pngrutil.c`       |                28 |                                 10 |                                       1616 |
| `libpng/pngset.c`         |                 8 |                                  0 |                                        848 |
| `libpng/pngtrans.c`       |                 3 |                                  0 |                                         16 |
| `libpng/pngwrite.c`       |                16 |                                  0 |                                         64 |
| `libpng/pngwio.c`         |                 2 |                                  0 |                                         16 |
| `libpng/pngwtran.c`       |                 0 |                                  0 |                                          0 |
| `libpng/pngwutil.c`       |                16 |                                  2 |                                         96 |
| `zlib/adler32.c`          |                 4 |                                  0 |                                          0 |
| `zlib/crc32.c`            |                 8 |                                  2 |                                          0 |
| `zlib/deflate.c`          |                26 |                                  5 |                                        112 |
| `zlib/inflate.c`          |                19 |                                 16 |                                        128 |
| `zlib/inffast.c`          |                 1 |                                  3 |                                         96 |
| `zlib/inftrees.c`         |                 2 |                                 10 |                                        176 |
| `zlib/trees.c`            |                 9 |                                 13 |                                         64 |
| `zlib/zutil.c`            |                 6 |                                 11 |                                          0 |
| `native/image/arena-v1.c` |                 8 |                                  0 |                                         80 |
| `native/png/png-memory.c` |                12 |                                  1 |                                         80 |
| `native/png/png-helper.c` |                 2 |                                  0 |                                         48 |

All reported stack entries are static for this compiler/profile. Function-free pngwtran has no .su; accepted only because its actual IR has ZERO definitions, not by ignoring a missing nonempty stack report. Maximum single frame is pngrutil1616, not a cumulative bound or arbitrary codec-depth proof. VLA diagnostics are fatal; source-level alloca/recursion/indirect target review remains distinct. No stack range/guard test was run here.

| Project/vendor storage              | Bound / count / lifetime / current ownership                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Native main                         | main compiled16-byte frame, scalar `_exit(70)` control only; no input, format arrays, stdio, decoder or worker launch. No mutable global/TLS registry/cache.                                                                                                                                                                                                                                                                                                       |
| Job + pointer ledger                | One calloc'd Job,1024\*(pointer+size_t) ledger entries included. Target ABI source calculation16584 bytes (span16704); NOT a runtime sizeof measurement. Contains112-byte z_stream, handles, sticky enum/counters and no payload outside. From open to known destroy; source-size assertions/range/fault proof remain future native work.                                                                                                                          |
| Dormant bootstrap record            | Arena*,LOW/HIGH,Job*,fixed result; target source calculation40 bytes/count1; not instantiated/allocated by current main. A future actual bootstrap must charge this and pthread_attr/control,8MiB stack+guards/slop inside the same arena BEFORE launch. This route is missing, not a granted baseline exception.                                                                                                                                                  |
| Callback allocations                | At most shared1024 live INCLUDING Job/stack/control; every valid request checked and charged, attempt budget4096 unchanged. Ledger storage is in Job, no bookkeeping heap/list/TLS. Object bytes bounded by same arena, not an extra per-codec allowance. Failed allocation cannot drop old objects.                                                                                                                                                               |
| png_struct/read+write/info/jump     | Two creator handles +two info handles in Job, actual `_2` initialization and destroy code selected. Full `create_struct` +creator jmpbuf in png.c compiled1040-byte creator frame; pngmem dummy copy compiled784-byte destructor frame; pngerror free-jmp scratch compiled256-byte frame. These are WORK, required charged worker stack throughout first init/error/destroy, not outside ABI baseline. Actual callback/allocation/larger-jmp fault cases deferred. |
| PLTE temporary arrays               | pngrutil1044 `buf[768]`,1045 `png_color palette[256]` (768) and nested pngset753 `safe_palette[256]` (768) are THREE distinct simultaneously live arrays. PLTE frame1616 +nested setter848 are compiler facts, not merged scratch. Setter snapshot-before-free alias safety remains original. Heap palette/alpha copies are additional callbacks.                                                                                                                  |
| Other PNG automatic work            | Chunk header8/CRC4/IHDR13, inflate/IDAT scratch1024, writer signature/header/CRC/IHDR, rows/transforms and codec control automatics all WORK on the future same stack. Per-function .su and actual source distinguish retained code from config-excluded metadata arrays. Main cannot call these; no manual scratch patch.                                                                                                                                         |
| PNG deferred heap                   | Row/read/previous-row/IDAT buffers, palette/tRNS copies, writer/filter/zbuffer and internal zlib objects remain selected arena callback routes. Job currently initializes only creator/info handles; row/IDAT/decode/fresh-write paths, bounded read/write callbacks and late fault coverage are NOT implemented/executed. Config excludes text/ICC/EXIF/unknown retention.                                                                                        |
| Direct z_stream/zlib state          | z_stream belongs to Job before first init. zalloc/zfree assigned together. inflate state/window (deferred updatewindow/reset2), deflate state/window/prev/head/pending buffer use positive checked hooks. Init/reset/errors/end and partial-allocation accounting require future native probes; unused copy/dictionary/sync/prime APIs are not wrapper-authorized.                                                                                                 |
| zlib automatic work                 | inftrees count[16]/offs[16] each32 bytes; trees next_code[16]32 bytes. Static frames176/64 include compiler effects; deferred decoder work must stay on charged worker stack. Fixed builtin Huffman/CRC tables are readonly; runtime generation macros absent.                                                                                                                                                                                                     |
| Input/frame/encoded/I/O/diagnostics | NONE implemented/instantiated. No image supplied. Future header/input/row/plane/output/work buffers must be in arena/charged worker, no default-stack arrays, platform cache, backing file or strings from input/errors. Missing units keep execution blocked.                                                                                                                                                                                                     |
| Platform                            | pthread control/TLS/semaphore/dyld/libSystem/lazy internals TRUSTED_UNQUANTIFIED, not declared fixed, input-independent, bounded, closed or qualified. Reviewed platform calls above do not authorize purposely allocating project work in their heap/TLS/cache.                                                                                                                                                                                                   |

The initial call path is main→_exit only; the dormant worker's explicit prospective path is public stack getters→Job open→read `_2`/jmp/info→write `_2`/jmp/info→destroy→worker return. Allocations route PNG `_2` temporary context→custom malloc→Job ledger→canonical calloc; nested png_zalloc→png_malloc_warn→same; direct zalloc→same. Free→exact ledger→canonical free; destruction cannot longjmp. Fixed backstops→_exit70. No source-controlled callback/method/import is read from wire bytes.

Compiler-recorded indirect sites (number in parentheses):

- `pngerror.c: png_err(1), png_longjmp(1)`
- `pngmem.c: png_destroy_png_struct(1), png_free(1), png_calloc(1), png_malloc(1), png_malloc_base(1), png_malloc_warn(1)`
- `pngread.c: png_read_row(1)`
- `pngrio.c: png_read_data(1)`
- `pngrutil.c: png_handle_chunk(1), png_read_filter_row(1)`
- `pngwrite.c: png_write_row(1)`
- `pngwio.c: png_write_data(1)`
- `deflate.c: deflateInit2_(5), deflateEnd(5), deflate(1), deflateCopy(10)`
- `inflate.c: inflateReset(1), inflateReset2(1), inflateInit2_(2), updatewindow(1), inflateEnd(2), inflateSync(1), inflateCopy(3)`

Target sets requiring independent reconciliation include PNG error/longjmp callbacks, memory/free callbacks, fixed read-chunk table and row-filter dispatch, future bounded read/write callbacks, z_stream alloc/free and fixed deflate strategy. `deflateCopy/inflateCopy/sync` remain linked vendor symbols but are NOT caller-authorized; their existence is not evidence of wrapper reachability or tested closure. No user callback/unknown import request is exposed. A cumulative worker call-depth/stack proof and allocation-site occurrence/failure enumeration remain incomplete. **Unknown PROJECT route still blocks native execution; trusted unquantified platform state does not excuse it.**

## Red/green, tool failures and exact current evidence

Meaningful permanent red: `node --test --test-concurrency=1 scripts/fixtures/native-png.test.mjs`, log `/tmp/cingcing-png-task1a-red.log`,1 failed/0 passed at “missing static capsule factory”, no fetch/compiler/native child. This red predates the module. Current Node command: same, log `/tmp/cingcing-png-task1a-node-accepted-current.log`, **12 passed/0 failed/0 skipped**. Ten are Node capsule/provenance/lease/config/execution-refusal checks; two are bounded actual NODE tool-supervisor controls (normal and65537 stdout overflow). Neither is a C callback/helper/image test. They use an export-only private copy of the exact capture body and fixed Node scripts, never a public arbitrary-command API. Overflow remains OUTPUT_LIMIT despite actual exit/process/both pipe close. Discarded refusal yields0 unhandledRejection.

Capsule tests mutate only owned private copies: changed/missing vendor/config/canonical files, extra unit, symlink, post-admission precompile drift, unexpected options/cases, single lease, old idempotent cleanup not releasing a newer lease. Drift refuses before compiler0 children, known-empty cleanup releases correctly. Real foreign pointers, callback zero/OOM/deferred-window/fallback/destructor failures remain DEFERRED, not passed by regex/source assertions.

Current static build used **83 serial tool children**:3 identity,1 macro,25 explicit preprocessing,25 object,25 LLVM,1 link, nm,otool,size. Each has exitObserved=true,processClosed=true,both captured pipe closes=true,status=null and exit0. No candidate/native execution. Tools use captured handles, empty env,shell:false,5s monotonic fence,<=64KiB stdout/stderr,<=128 tool admissions and no queue. Macro tables and preprocessed output go to explicit bounded private files, not larger streams. A late event cannot turn timeout into success. Missing physical closure retains module-owned handle/record/lease, no second factory; kill ACK is not exit. Known-disposed failures delete known private artifacts BEFORE lease release. Deletion failure remains sticky/unconfirmed on subsequent cleanup, no finally release. Unknown branches are source-reviewed but not all physically fault-injected in Task1A.

Development failures are preserved, not rewritten as successful PNG:

- First static attempt: macro stdout exceeded65536 and correctly refused/physically disposed; first launcher saved only fixed STATIC_BUILD_FAILED, not its per-tool journal. A separate bounded macro diagnostic has1 actual OUTPUT_LIMIT/SIGKILL tool with all closes. Changed macro output to a private file; no stream/cap relaxation.
- Next attempt compiled/linked but failed collecting guessed `unit-0.i`; launcher saved only CAPABILITY_UNAVAILABLE, not per-tool journal. Export-only private diagnostic recorded58 actually closed tools and the ENOENT. Do not claim the two early unjournalled launchers have complete independently retained child-by-child evidence/counts. Their control flow cleaned known-disposed artifacts; no native execution.
- Explicit-preprocess attempt recorded83 successfully closed tools but collector refused missing .su for excluded function-free pngwtran. Two bounded one-unit naming diagnostics recorded3+3 actually closed tools. Corrected collector permits no .su ONLY for actual zero-definition IR. No source/macro fallback.
- Prior successful static reconciliation recorded83 tools/binary `419743d477e3a0d558834b52248e96b072b69165b1b159dfe4a1665b4d5eeb48`; self-review then made free(NULL) context-independent and strengthened SDK/profile/macro/link-map evidence, justifying the ONE current83-tool rebuild above. This historical success is not the current binary/hash and not a callback qualification.

Retained journals total314 static-tool receipts (1+58+83+3+3+83+83), plus the current2 Node supervisor-control children. No exact total is invented for the two early unjournalled launcher runs. Current83 receipts and both Node controls have actual physical close evidence; the limitation on historical journals does not become a whole-PNG/all-path claim. One diagnostic launcher had a Node import-URL typo and spawned0 tools; it is disclosed separately, not attributed to C.

Private evidence root is `/private/tmp/cingcing-png-task1a-6c47eimi` (0700); JSON/logs are0600. `current-static-evidence.json` includes all49 source/config pins, SDK/compiler identity, current binary hash, link map, inventory and83 receipts. `final-static-evidence.json` is the earlier build and kept separately. Current build artifacts/binary were removed only after all tools closed; candidate was NEVER EXECUTED. The final controller additionally checks deadline at the all-close barrier; all current recorded tool durations are far below5s, so no new compiler run was needed for that stricter admission check. Node supervisor controls cover the final capture body. Logs under `/tmp/cingcing-png-task1a-*.log` separate red, each diagnosed failure, earlier green and current green; no raw image/SDK/event/secret/credential data was collected.

## Remaining root gates / explicit limits

Root must independently review originals/licenses/profile/bridge and the actual project inventory. Then separately assign any missing bootstrap/project-static completion and Task1B native callback/fault/stack/physical probes; no execution by this report. The new canonical allocator/stack/codec composition has not run. No row/IDAT/parser/palette functional patch, full pixels, CRC/Adler/exact consumption/APNG/metadata/output proof, source-site fault closure, actual native join/exit/fd proof or complete capability exists. No PNG/JPEG follow-on, service decoder, model-facing schema, download-on-demand or production import/wiring.

The platform policy is the [accepted trust split](2026-11-15-native-image-platform-trust-boundary.md): ALL project/vendor input work stays in one268435456 arena including8388608 worker stack/guards/slop/header/old+new; finite project main/control/readonly inventory is mandatory. Platform internal quantities remain UNQUANTIFIED. No whole VM/RSS/baseline+256, corruption sandbox, all-OS-baseline, concurrency or descendant confinement proof. An absent malloc import and a linked candidate do not change that.

Only assigned capsule/bridge/manual files and this new report changed. Canonical h/c, all old arena/stack/AS sources/controllers/tests/reports, existing src/package/build/main/runtime/SDK/credentials/current data remain byte-identical to reviewed root. No helper/candidate/codec, image, upstream script/build/test, install, old experiment, full repository suite, plugin build, live SDK/API/model/secret/customer data/Electron/profile/deployment was executed or changed. Official bounded advisory reads were the only network work.

## Appendix: emitted readonly object declarations

These are exact selected/compiler-emitted declaration counts, NOT an OS baseline. Sizes below are static arm64 LLVM type-layout calculations from the stored declaration/type/source definitions, not native measurements. Alignment/padding/relocations/link merging mean summing them is not a process-memory bound. Three extern entries reference definitions in other units. All are input-independent readonly/process-lifetime candidates; no dynamic payload or metadata is granted this storage class. The private inventory binds each declaration's full IR-line SHA, with a bounded prefix for long initializers. Inlined/eliminated source automatics still require source/worker review.

| Unit           | Symbol                           | Type-derived bytes / status |
| -------------- | -------------------------------- | --------------------------: |
| `png.c`        | `png_sig_cmp.png_signature`      |                           8 |
| `png.c`        | `.str`                           |                           7 |
| `png.c`        | `.str.1`                         |                         219 |
| `png.c`        | `.str.2`                         |                          25 |
| `png.c`        | `.str.3`                         |                          28 |
| `png.c`        | `.str.4`                         |                          28 |
| `png.c`        | `.str.5`                         |                          22 |
| `png.c`        | `.str.6`                         |                          14 |
| `png.c`        | `.str.7`                         |                          23 |
| `png.c`        | `.str.8`                         |                          18 |
| `png.c`        | `.str.9`                         |                          20 |
| `png.c`        | `.str.10`                        |                          10 |
| `png.c`        | `.str.11`                        |                          25 |
| `png.c`        | `.str.12`                        |                          23 |
| `png.c`        | `switch.table.png_zstream_error` |                          80 |
| `pngerror.c`   | `.str`                           |                           1 |
| `pngrutil.c`   | `.str`                           |                          29 |
| `pngrutil.c`   | `png_combine_row.row_mask`       |                         144 |
| `pngrutil.c`   | `png_combine_row.display_mask`   |                          72 |
| `pngrutil.c`   | `png_pass_inc`                   |                           7 |
| `pngrutil.c`   | `png_pass_start`                 |                           7 |
| `pngrutil.c`   | `png_pass_yinc`                  |                           7 |
| `pngrutil.c`   | `png_pass_ystart`                |                           7 |
| `pngrutil.c`   | `read_chunks`                    |                         448 |
| `pngrutil.c`   | `.str.9`                         |                          15 |
| `pngrutil.c`   | `.str.10`                        |                           4 |
| `pngwutil.c`   | `.str`                           |                          15 |
| `pngwutil.c`   | `.str.1`                         |                           4 |
| `crc32.c`      | `crc_table`                      |                        2048 |
| `crc32.c`      | `x2n_table`                      |                         256 |
| `deflate.c`    | `deflate_copyright`              |                          66 |
| `deflate.c`    | `z_errmsg`                       |            extern reference |
| `deflate.c`    | `configuration_table`            |                         160 |
| `deflate.c`    | `_length_code`                   |            extern reference |
| `deflate.c`    | `_dist_code`                     |            extern reference |
| `inflate.c`    | `inflate.order`                  |                          38 |
| `inflate.c`    | `.str.1`                         |                          23 |
| `inflate.c`    | `.str.2`                         |                          27 |
| `inflate.c`    | `.str.3`                         |                          20 |
| `inflate.c`    | `.str.4`                         |                          19 |
| `inflate.c`    | `.str.5`                         |                          29 |
| `inflate.c`    | `.str.6`                         |                          36 |
| `inflate.c`    | `.str.7`                         |                          25 |
| `inflate.c`    | `.str.8`                         |                          26 |
| `inflate.c`    | `.str.9`                         |                          37 |
| `inflate.c`    | `.str.10`                        |                          28 |
| `inflate.c`    | `.str.11`                        |                          22 |
| `inflate.c`    | `.str.12`                        |                          28 |
| `inflate.c`    | `.str.13`                        |                          22 |
| `inflate.c`    | `.str.14`                        |                          30 |
| `inflate.c`    | `.str.15`                        |                          21 |
| `inffast.c`    | `.str`                           |                          30 |
| `inffast.c`    | `.str.1`                         |                          22 |
| `inffast.c`    | `.str.2`                         |                          28 |
| `inftrees.c`   | `inflate_copyright`              |                          45 |
| `inftrees.c`   | `inflate_table.lbase`            |                          62 |
| `inftrees.c`   | `inflate_table.lext`             |                          62 |
| `inftrees.c`   | `inflate_table.dbase`            |                          64 |
| `inftrees.c`   | `inflate_table.dext`             |                          64 |
| `inftrees.c`   | `lenfix`                         |                        2048 |
| `inftrees.c`   | `distfix`                        |                         128 |
| `inftrees.c`   | `switch.table.inflate_table`     |                          24 |
| `inftrees.c`   | `switch.table.inflate_table.1`   |                          24 |
| `inftrees.c`   | `switch.table.inflate_table.2`   |                          12 |
| `trees.c`      | `_dist_code`                     |                         512 |
| `trees.c`      | `_length_code`                   |                         256 |
| `trees.c`      | `static_ltree`                   |                        1152 |
| `trees.c`      | `static_dtree`                   |                         120 |
| `trees.c`      | `extra_lbits`                    |                         116 |
| `trees.c`      | `static_l_desc`                  |                          32 |
| `trees.c`      | `extra_dbits`                    |                         120 |
| `trees.c`      | `static_d_desc`                  |                          32 |
| `trees.c`      | `extra_blbits`                   |                          76 |
| `trees.c`      | `static_bl_desc`                 |                          32 |
| `trees.c`      | `bl_order`                       |                          19 |
| `trees.c`      | `base_length`                    |                         116 |
| `trees.c`      | `base_dist`                      |                         120 |
| `zutil.c`      | `.str`                           |                          16 |
| `zutil.c`      | `.str.1`                         |                          11 |
| `zutil.c`      | `.str.2`                         |                           1 |
| `zutil.c`      | `.str.3`                         |                          11 |
| `zutil.c`      | `.str.4`                         |                          13 |
| `zutil.c`      | `.str.5`                         |                          11 |
| `zutil.c`      | `.str.6`                         |                          20 |
| `zutil.c`      | `.str.7`                         |                          13 |
| `zutil.c`      | `.str.8`                         |                          21 |
| `zutil.c`      | `z_errmsg`                       |                          80 |
| `zutil.c`      | `.str.9`                         |                           4 |
| `png-memory.c` | `.str`                           |                           7 |

## Final source-only checks

Current controller SHA256 `17a96c5b34ba4b804739e17edef0b0ee8f484d86789cc93c194b171229d4fc27`; private current JSON SHA256 `9b91165ce239be5bdeac943bfdefacdce604bd7fcba40fae8112e50f356ff149`. The controller's final deadline-barrier refinement and its two actual Node controls are distinct from the unchanged current compiled C/config49-input manifest.

Fresh checks: all49 current compiled input hashes match the saved receipt; all40 vendor files equal exact verified archive members; local report links resolve; all three new Node files pass `node --check`; staged scope is exactly51 new allowed files, no modification to existing production/canonical/old experiment files. The12-test serial Node log above is the latest test run; no redundant native/tool/matrix rerun was done for these document-only checks.

Default `git diff --cached --check` reports one upstream-original whitespace finding: `native/png/vendor/zlib/trees.h:128: new blank line at EOF`. It is deliberately NOT edited because vendor byte identity takes priority. The same trailing blank line exists in the pinned verified archive member. The owned non-vendor diff is whitespace-clean; the default check is disclosed as this known finding, not reported all-green or silently suppressed.
