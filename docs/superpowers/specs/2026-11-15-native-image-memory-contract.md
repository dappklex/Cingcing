# Native image working-memory contract proposal

**Status: root-directed trust-boundary revision PROPOSED for independent review; no codec task is assigned.** The canonical shared allocator has allocator-only source acceptance below; the old requirement to quantify/close all platform internals has NOT passed and is explicitly revised, not relabelled as satisfied. Decoder capability stays `CAPABILITY_UNAVAILABLE` until this revision is reviewed, an actual root-assigned Task1 project inventory is complete before first codec/helper native execution, and later compiled/functional/fault/physical-disposal gates pass. No new user choice, permission or alternative architecture is requested.

## Evidence and alternatives

The reviewed [resource-limit qualification](../reports/2026-11-15-image-resource-limit-qualification.md), source78dcdb/root14eb87b, is preserved without reruns: macOS27.0 build26A428 arm64, SDK27.2; exact268435456-byte RLIMIT_AS returned EINVAL22 in the minimal native and ImageIO-loaded cases. Ten children actually exited/closed; two exec cases were skipped, not passed. CPU5s was configured/read back, not exhausted. It established neither a capped allocation-denial boundary nor inherited AS containment. Its moving-main XNU context is not an audit of the installed kernel.

| Alternative                  | Boundary / tradeoff                                                                                                                              | Decision for next experiment                                                                                                 |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| Whole-process RLIMIT_AS      | Cannot install the approved exact cap on the tested routes; low RSS does not repair that failure                                                 | Unavailable here; do not add startup VM to256MiB, raise the limit, infer RSS enforcement or generalize to untested OS builds |
| Capped WASM guest            | Guest linear-memory limit is a different quantity; it does not by itself budget host runtime/JIT/native adapters/stacks                          | Not selected for this experiment; no host-total guarantee follows from a guest cap                                           |
| Auditable native fixed arena | All covered project/codec work uses one exact region; project-controlled outside control is audited, platform internals are trusted/unquantified | Selected working-memory boundary; this revision explicitly narrows the proof requirement, never enlarges the work budget     |

The stable [W3C Core1 Recommendation (2019), memory instances](https://www.w3.org/TR/2019/REC-wasm-core-1-20191205/#memory-instances) defines guest memory contents/limits. Treating its maximum as a host-process cap would exceed that contract; this is a boundary inference, not an engine qualification.

## Quantity and non-claims

`ARENA_BYTES = 268435456` is the entire allocator-owned native working-memory region, not256MiB payload plus overhead. It includes ALL project/codec input-dependent work: codec/zlib init/state, input copies and I/O buffers, compressed data, frames/row tables, transform scratch, encoding/output, the one worker's8388608-byte usable stack, both guards/alignment/slop, allocator metadata/fragments and simultaneous old+new buffers. No platform heap/TLS/cache/outside buffer may deliberately hold that work or an input-dependent cache. No malloc/realloc fallback, second mapping, backing-store file, growth/reset or uncharged array allowance.

This is **not a whole-process VM/RSS cap** or **baseline+256 total-memory promise**. Two outside categories are deliberately different. **Project-controlled outside storage** is limited to finite fixed scalar/ABI/main control and readonly tables with known sizes/counts and bounded callgraph/stack use; native main does no input/codec work and the project creates no extra user threads beyond its one joinable worker. Project wrappers AND selected vendor codec code are in this auditable scope. Mutable codec buffers, logging/format conversion of input, TLS context registries and caches cannot be disguised as baseline. All remaining native input work stays inside the arena.

**Trusted platform dependency, explicitly unquantified:** system pthread control/TLS/cached semaphore, dyld/libSystem and hidden lazy runtime internals are outside the arena's quantitative bound. Installed-OS size, count, input/error-path behavior and total memory guarantee are NOT proved fixed/bounded/input-independent/fully closed or qualified. The project may call reviewed platform primitives but must not purposefully delegate its input storage/work to their heap/TLS/cache. Unknown platform-internal quantities are an acknowledged residual trust dependency, not an old gate now marked passed; unknown PROJECT/codec work paths still block execution/qualification. Finite RSS/VM measurements cannot establish universal hidden allocation closure. ImageIO or another backend is not a fallback.

## Proposed evidence order — no prior-final-binary cycle

| Phase                                                                          | Required evidence / stop                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Actual root-assigned Task1 capsule, BEFORE first codec/helper native execution | Selected source/config/patch hashes plus project-controlled storage inventory: object/symbol/unit, storage owner/location, byte/count bound, lifetime/error cleanup, main-versus-worker callsite, bounded static callmap and stack usage. Work arrays belong in the charged worker/arena. Missing actual units or unknown project storage keep execution blocked; no imaginary future code is counted closed. |
| Authorized build and static reconciliation                                     | Build may obtain compiler stack-usage/import/link evidence; reconcile project main/control/readonly objects with the capsule before first native execution. No final complete-codec binary is required merely to create/audit the capsule. Missing later units can leave Task1 pin-only and explicitly execution-blocked.                                                                                     |
| Final offline capability qualification, AFTER authorized build                 | Bind the final binary/linkmap/compiler/config to the project ledger; prove actual project/codec allocation closure, fatal policy, full pixels, all selected bounded fault paths and actual thread/process/fd disposal. Final-binary evidence is mandatory here, not an impossible prerequisite to beginning source-capsule work.                                                                              |

Trusted platform internals remain unquantified at every phase; passing project evidence never certifies their aggregate size. No source/build/codec execution is authorized by this proposal; root must review this revision then assign the next bounded task. See the [decision and limitation report](../reports/2026-11-15-native-image-platform-trust-boundary.md).

An arena does not prove memory-corruption containment: native code can contain OOB/UAF bugs, corrupt accounting or issue syscalls outside this API. A child and correct arithmetic are not an OS sandbox or proof of parent/network/filesystem confinement. This residual risk is documented for root review; do not invent a mandatory OS sandbox, cloud service, entitlement or user-permission prerequisite. Also do not advertise those protections. Allocator-only tests cannot establish full codec or hostile-byte safety.

## Accepted canonical allocator — allocator-only scope

The canonical `native/image/arena-v1.h/.c` is accepted for **allocator-only source consumption**, root3739da6+c446d93 / acceptance d64af66, recorded in the [shared arena report](../reports/2026-11-15-shared-native-image-arena-v1.md#root-source-acceptance). Exact SHA256: h `6acc8ef5d38f3d31dedb33c4db52b3c1c601bdc2768d8a47b46dc22a6622cb3d`; c `29ef20c0036a34afbddead4eb60102e62dff87c4d7255ad2efedd755e2f71d36`. Both codecs consume that same pair/API, fixed4096 valid attempts/1024 live blocks and unchanged268435456 capacity; no private derivative, limit choice, reset or fallback. This acceptance is neither stack/codec/baseline closure nor codec assignment. Old64-attempt and stack/AS experiments remain unchanged.

Use one anonymous RW mapping of exactly268435456 bytes, acquired before work and never resized. Map refusal returns `ARENA_UNAVAILABLE`; no allocator fallback. Persistent control prefix128 bytes and each block header64 bytes are inside the mapping; compile-time size/alignment assertions must enforce these layout constants. Base and all spans are64-byte aligned. Free/allocated spans partition the region after the128-byte prefix.

- Alignment accepts powers of two1..64 only; unsupported/zero alignment is refused. Checked `count * size`, checked round-up to64, header addition, split/coalesce/address arithmetic happen before mutation. Zero count/size returns `ARENA_INVALID_SIZE`; no hidden normalization. Later codec adapters must review any zero-size compatibility explicitly.
- Required block span is `64 + round_up(payload,64)`. Initial maximum single payload is **268435264** bytes (`268435456-128-64`); that request fits exactly, +1 does not. Asking for268435456 payload is not the exact-fit test because it excludes metadata.
- Address-ordered first-fit, deterministic lowest-address choice; split only if leftover can hold a64-byte header plus64-byte minimum payload. Otherwise charge the unsplittable tail to that allocation. Free immediately coalesces adjacent free spans. No compaction or system growth. Fragmentation may refuse even when aggregate free bytes suffice; report exhaustion, never spill/retry with a different backend.
- `calloc` uses checked multiplication and zeroes only its newly allocated payload. `free(NULL)` is a no-op. An invalid/interior/foreign pointer or double-free fences allocator mutation with `ARENA_CORRUPT`; validate integer ranges and a bounded physical-block walk before dereferencing metadata. This is error detection, not protection against adversarial native corruption.
- `realloc(NULL,n)` delegates to alloc. Invalid/zero-size resize preserves old allocation. Shrink retains its physical span and preserves the requested prefix; no optimistic credit. Growth always allocates the new span while old remains fully charged, copies the old requested bytes in-arena, then frees old. Allocation failure leaves old pointer/data/live accounting intact. There is no hidden system realloc or out-of-arena copy buffer; old+new peak can reject a request whose final size alone would fit.
- Logical close synchronously seals new allocations and records a final snapshot. Nonzero live blocks/bytes returns `ARENA_LEAK`, never a successful validation. After recording failure it may still unmap its owned region; logical failure is preserved. Failed/unknown unmap returns `ARENA_CLEANUP_UNCONFIRMED` and retains the sealed handle. No reset/force-close API erases accounting failure. Parent resource disposal still requires actual child exit and all captured fd/pipe closes.

Accepted shared C-only interfaces (trusted helper code; never IPC/model-selected pointers or limits):

```c
typedef struct Arena Arena; /* state lives in arena prefix */
typedef enum {
  ARENA_OK, ARENA_UNAVAILABLE, ARENA_INVALID_SIZE, ARENA_BAD_ALIGNMENT,
  ARENA_SIZE_OVERFLOW, ARENA_EXHAUSTED, ARENA_SEALED, ARENA_CORRUPT,
  ARENA_LEAK, ARENA_CLEANUP_UNCONFIRMED, ARENA_INJECTED_FAILURE
} ArenaCode;
typedef struct {
  uint64_t mapped_bytes, live_blocks, live_requested_bytes;
  uint64_t live_span_bytes, free_span_bytes, peak_live_span_bytes;
  uint64_t allocation_attempts, denied_attempts;
} ArenaStats; /* fixed snapshot copy; no dynamic storage */
ArenaCode arena_open(Arena **out); /* fixed capacity, no caller budget/path */
ArenaCode arena_alloc(Arena *, size_t count, size_t size, size_t align, void **out);
ArenaCode arena_calloc(Arena *, size_t count, size_t size, size_t align, void **out);
ArenaCode arena_realloc(Arena *, void *old, size_t count, size_t size,
                        size_t align, void **out);
ArenaCode arena_free(Arena *, void *ptr);
ArenaCode arena_stats(const Arena *, ArenaStats *out);
ArenaCode arena_close(Arena **inout, ArenaStats *final);
```

On alloc/calloc failure `*out=NULL`; realloc failure does not free/overwrite old data and leaves old usable (output NULL). `arena_stats` validates `128+live_span_bytes+free_span_bytes ==268435456`, requested<=live-span and valid block partition. Stats expose no pointer/contents. Peak is live charged spans, not a claim about RSS. Persistent stats/header cost is already inside the128-byte prefix. Arena close snapshots are copied before unmap; successful unmap nulls the handle even on logical leak failure. Scalar return/snapshot copies do not authorize further work.

## Codec closure gates, not achieved by allocator tests

These are preliminary **tagged source references**, not completed audits, vulnerability reviews or selected production versions. Before a codec implementation assignment, pin exact immutable commits, source/archive hashes and build options, review current advisories, and enumerate every reachable allocation/init/error/cleanup path. A tag/header hook alone is not closure proof; moving main must not be used as such proof.

- [libpng1.6.44 png.h](https://github.com/pnggroup/libpng/blob/v1.6.44/png.h) exposes create-read/write `_2` memory callbacks and later `png_set_mem_fn`. Future audit must start with creation, including png/info/row/transform/chunk/text/ICC/error paths and zlib adapters; installing a later callback is not proof about prior init allocations.
- [zlib1.3.1 zlib.h](https://github.com/madler/zlib/blob/v1.3.1/zlib.h) documents allocator hooks before initialization and default allocators when unset. Check deferred windows, both encode/decode, reset/error cleanup and count\*size overflow; use arena-backed calloc/free from the first init. Do not assume libpng's presence automatically proves zlib closure.
- [libjpeg-turbo3.0.4 jmemmgr.c](https://github.com/libjpeg-turbo/libjpeg-turbo/blob/3.0.4/jmemmgr.c) and [jmemnobs.c](https://github.com/libjpeg-turbo/libjpeg-turbo/blob/3.0.4/jmemnobs.c) separate memory policy from the small/large allocation backend. The illustrated backend calls system allocation; `max_memory_to_use` by itself is insufficient. Audit manager creation before replacing public hooks, pools/virtual arrays, SIMD scratch, error cleanup, destination/input managers and backend selection. Any backing-store entry must deterministically refuse, not open temporary files. A no-backing-store backend still does not imply arena allocation.

Useful later adapters are checked calloc/free plus an opaque arena context for PNG/zlib, and an audited JPEG small/large/pool/backend replacement from initialization onward. They are not part of the synthetic assignment. Normal final encoded output may use a separately authorized bounded output fd/cache quota; that is distinct from forbidden codec-memory backing files. Any in-memory output copy still consumes the arena.

## Future complete-decoder acceptance (separate assignment)

All project/codec input-dependent init/transform/encode/output work must close through this unchanged arena contract before real capability. Task1's project static inventory precedes first native execution; final binary/compiler/link evidence follows its authorized build and precedes qualification. Platform trust remains explicit/unquantified, not a test result. Then require complete full-frame PNG/JPEG decode/fresh reencode, full-frame limits, truncation/CRC/fatal recovery, exact consumption/APNG/multiframe, orientation/metadata policy, peak scaling/rotation, output budgets10000000/600000 and JSON+base64<=1048576. Admission ceilings do not promise completion; exhaustion returns fixed failure without ready publication.

Retain5000ms monotonic parent deadline, reject late facts/outputs, kill only the captured child, await actual exit plus every pipe/fd close before releasing work/file/owner resources. A kill ACK, rejected Promise, timeout or leak-free arena counter alone is insufficient. CPU exhaustion and other OS/runtime builds remain unqualified by the old experiment. No decoder/download/MCP/provider/main/runtime/build path is activated by this proposal or by synthetic arena success.
