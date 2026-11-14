# Native image working-memory contract proposal

**Status: proposal pending root independent review, not approved implementation or activation.** This revises the proposed memory quantity; no helper/codec is implemented by this document. The next assignable work is the [manual synthetic arena experiment](../plans/2026-11-15-native-image-arena-experiment.md). Real decoder capability stays `CAPABILITY_UNAVAILABLE` until allocator closure, fixed baseline and hostile-byte validation are reviewed. No new user allocator choice, permission, sandbox/cloud deployment or OS-profile action is requested.

## Evidence and alternatives

The reviewed [resource-limit qualification](../reports/2026-11-15-image-resource-limit-qualification.md), source78dcdb/root14eb87b, is preserved without reruns: macOS27.0 build26A428 arm64, SDK27.2; exact268435456-byte RLIMIT_AS returned EINVAL22 in the minimal native and ImageIO-loaded cases. Ten children actually exited/closed; two exec cases were skipped, not passed. CPU5s was configured/read back, not exhausted. It established neither a capped allocation-denial boundary nor inherited AS containment. Its moving-main XNU context is not an audit of the installed kernel.

| Alternative | Boundary / tradeoff | Decision for next experiment |
| --- | --- | --- |
| Whole-process RLIMIT_AS | Cannot install the approved exact cap on the tested routes; low RSS does not repair that failure | Unavailable here; do not add startup VM to256MiB, raise the limit, infer RSS enforcement or generalize to untested OS builds |
| Capped WASM guest | Guest linear-memory limit is a different quantity; it does not by itself budget host runtime/JIT/native adapters/stacks | Not selected for this experiment; no host-total guarantee follows from a guest cap |
| Auditable native fixed arena | Every covered working allocation must be inside one exact mapping; finite fixed baseline is separately inventoried | Selected proposal: auditability/useful C allocation interfaces, with explicit closure and native-corruption limits |

The stable [W3C Core1 Recommendation (2019), memory instances](https://www.w3.org/TR/2019/REC-wasm-core-1-20191205/#memory-instances) defines guest memory contents/limits. Treating its maximum as a host-process cap would exceed that contract; this is a boundary inference, not an engine qualification.

## Quantity and non-claims

`ARENA_BYTES = 268435456` is the entire allocator-owned working-memory region, not256MiB of payload plus overhead. It includes all codec/zlib state and initialization allocations, input copies/read buffers, compressed data retained in memory, pixel planes/row tables, orientation/rotation/scale scratch, encoder state, output accumulation, allocator persistent state/block headers, alignment padding and unusable fragments. Multiple simultaneous old/new buffers are charged together. No system-malloc/realloc fallback, second mapping, implicit temporary file or codec backing-store spill may satisfy an exhausted request.

This is **not a whole-process VM/RSS cap** and **not a baseline+256 total-memory promise**. The arena mapping is fixed once; OS paging/commit behavior is not a resident-memory guarantee. An independently audited baseline outside it must be limited to input-independent executable/readonly tables/runtime mappings and fixed ABI/control stack use. Persistent allocator metadata is inside the arena. Small scalar arguments/register/stack copies are fixed ABI control, not a place for uncharged buffers, pool tables or growing metadata. Input/pixel/output copies, even fixed-size I/O buffers, cannot be relabelled baseline. Lazy initialization, TLS, logging/locale/runtime caches or library init heap allocation are not accepted as fixed merely because they happen before decoding. Unexplained growth or unknown allocation paths block real capability.

A baseline audit must name each object/dependency, build/config/hash, storage kind, fixed-size justification, init timing, stack/call-depth bound and evidence that its size/number does not depend on bytes/dimensions/errors. No input-sized VLA, alloca, recursion or dynamic scratch outside the arena. Loader/ASLR measurements are facts, not a universal fixed RSS number. No baseline size is certified by this proposal. ImageIO is not an implicit fallback route.

An arena does not prove memory-corruption containment: native code can contain OOB/UAF bugs, corrupt accounting or issue syscalls outside this API. A child and correct arithmetic are not an OS sandbox or proof of parent/network/filesystem confinement. This residual risk is documented for root review; do not invent a mandatory OS sandbox, cloud service, entitlement or user-permission prerequisite. Also do not advertise those protections. Allocator-only tests cannot establish full codec or hostile-byte safety.

## Proposed auditable allocator v1

Use one anonymous RW mapping of exactly268435456 bytes, acquired before work and never resized. Map refusal returns `ARENA_UNAVAILABLE`; no allocator fallback. Persistent control prefix128 bytes and each block header64 bytes are inside the mapping; compile-time size/alignment assertions must enforce these layout constants. Base and all spans are64-byte aligned. Free/allocated spans partition the region after the128-byte prefix.

- Alignment accepts powers of two1..64 only; unsupported/zero alignment is refused. Checked `count * size`, checked round-up to64, header addition, split/coalesce/address arithmetic happen before mutation. Zero count/size returns `ARENA_INVALID_SIZE`; no hidden normalization. Later codec adapters must review any zero-size compatibility explicitly.
- Required block span is `64 + round_up(payload,64)`. Initial maximum single payload is **268435264** bytes (`268435456-128-64`); that request fits exactly, +1 does not. Asking for268435456 payload is not the exact-fit test because it excludes metadata.
- Address-ordered first-fit, deterministic lowest-address choice; split only if leftover can hold a64-byte header plus64-byte minimum payload. Otherwise charge the unsplittable tail to that allocation. Free immediately coalesces adjacent free spans. No compaction or system growth. Fragmentation may refuse even when aggregate free bytes suffice; report exhaustion, never spill/retry with a different backend.
- `calloc` uses checked multiplication and zeroes only its newly allocated payload. `free(NULL)` is a no-op. An invalid/interior/foreign pointer or double-free fences allocator mutation with `ARENA_CORRUPT`; validate integer ranges and a bounded physical-block walk before dereferencing metadata. This is error detection, not protection against adversarial native corruption.
- `realloc(NULL,n)` delegates to alloc. Invalid/zero-size resize preserves old allocation. Shrink retains its physical span and preserves the requested prefix; no optimistic credit. Growth always allocates the new span while old remains fully charged, copies the old requested bytes in-arena, then frees old. Allocation failure leaves old pointer/data/live accounting intact. There is no hidden system realloc or out-of-arena copy buffer; old+new peak can reject a request whose final size alone would fit.
- Logical close synchronously seals new allocations and records a final snapshot. Nonzero live blocks/bytes returns `ARENA_LEAK`, never a successful validation. After recording failure it may still unmap its owned region; logical failure is preserved. Failed/unknown unmap returns `ARENA_CLEANUP_UNCONFIRMED` and retains the sealed handle. No reset/force-close API erases accounting failure. Parent resource disposal still requires actual child exit and all captured fd/pipe closes.

Proposed C-only interfaces (trusted helper code; never IPC/model-selected pointers or limits):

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
- [zlib1.3.1 zlib.h](https://github.com/madler/zlib/blob/v1.3.1/zlib.h) documents allocator hooks before initialization and default allocators when unset. Check deferred windows, both encode/decode, reset/error cleanup and count*size overflow; use arena-backed calloc/free from the first init. Do not assume libpng's presence automatically proves zlib closure.
- [libjpeg-turbo3.0.4 jmemmgr.c](https://github.com/libjpeg-turbo/libjpeg-turbo/blob/3.0.4/jmemmgr.c) and [jmemnobs.c](https://github.com/libjpeg-turbo/libjpeg-turbo/blob/3.0.4/jmemnobs.c) separate memory policy from the small/large allocation backend. The illustrated backend calls system allocation; `max_memory_to_use` by itself is insufficient. Audit manager creation before replacing public hooks, pools/virtual arrays, SIMD scratch, error cleanup, destination/input managers and backend selection. Any backing-store entry must deterministically refuse, not open temporary files. A no-backing-store backend still does not imply arena allocation.

Useful later adapters are checked calloc/free plus an opaque arena context for PNG/zlib, and an audited JPEG small/large/pool/backend replacement from initialization onward. They are not part of the synthetic assignment. Normal final encoded output may use a separately authorized bounded output fd/cache quota; that is distinct from forbidden codec-memory backing files. Any in-memory output copy still consumes the arena.

## Future complete-decoder acceptance (separate assignment)

All input-dependent init/codec/transform/encode/output allocations must close through this contract before real capability is enabled. Review the baseline and counter failure cases independently of source audit. Then test complete PNG/JPEG decode and fresh reencode, full-frame pixel limits, truncation/CRC/error recovery, trailing bytes, APNG/multiframe rejection, EXIF orientation, metadata/ICC/GPS/text stripping, scaling/rotation peaks, normalized output <=10000000 bytes,600000-byte tool rendition and1048576-byte JSON+base64 budget. Geometry bounds are upper admission limits, not a promise every valid image will fit; peak exhaustion returns a fixed failure and no ready publication.

Retain5000ms monotonic parent deadline, reject late facts/outputs, kill only the captured child, await actual exit plus every pipe/fd close before releasing work/file/owner resources. A kill ACK, rejected Promise, timeout or leak-free arena counter alone is insufficient. CPU exhaustion and other OS/runtime builds remain unqualified by the old experiment. No decoder/download/MCP/provider/main/runtime/build path is activated by this proposal or by synthetic arena success.
