# Arena-owned execution stack: conditional resource-domain design

**Status: proposal pending root independent review and an explicit synthetic experiment assignment. No thread was created or joined, no guards installed, and no current-OS qualification was performed for this document.** This is a maintainability investigation before any PNG implementation; the [corrected PNG audit](../reports/2026-11-15-png-zlib-source-audit.md) and [PNG plan](../plans/2026-11-15-png-native-decoder.md) remain blocked. The [qualification plan](../plans/2026-11-15-arena-owned-stack-qualification.md) proposes one no-codec/no-image experiment, not implementation authorization.

## Decision and boundary

Conditional preferred route: one joinable pthread executes all future codec/input/state work on an8MiB usable stack allocated **inside** the original268435456-byte arena. Both guard pages, alignment slop, allocator headers and every other work allocation are charged to that same region. This could naturally cover upstream fixed activation-record buffers, including libpng's simultaneously live PLTE byte buffer, caller palette and nested safe_palette, without relocating every array in a long-lived upstream fork.

It is an alternative to manual upstream scratch migration, not a second implementation to maintain silently. Do not enable either automatically or fall back to a default stack, another arena, malloc, backing file, larger capacity or a different host when qualification fails. The fatal de-filtered original palette-index check remains an independent functional patch: moving a bad algorithm's stack does not repair it.

The target is **covered working-memory storage**, not whole-process VM/RSS or baseline+256 total. One arena mmap acquisition remains one owned region (not a claim about VM-region entry counts after protection changes); libpthread/libSystem may create separate control/TLS/runtime mappings, whose size/count/input independence must be audited separately. Do not advertise one mapping for the entire process. Guards demonstrate only the tested accesses; they do not contain arbitrary OOB/UAF, a jump over a guard, native code execution, syscalls, filesystem/network behavior or parent compromise.

## Primary evidence checked on 2026-11-15

Read-only SDK inspection: installed public SDK metadata says macOS27.2 (`CanonicalName=macosx27.2`). The prior experiment's OS27.0/build26A428 is historical context, not freshly measured or matched to an implementation by this docs task. Headers/API availability do not establish custom-stack mechanics on that installed OS.

| Installed SDK-relative public file | SHA-256 | Inspected facts |
| --- | --- | --- |
| `usr/include/pthread/pthread.h` | `9d621c730d1d96b600893b0e3e4c45822a24d565e7b6b166973c41a6a2eb02e7` | lines135 JOINABLE;236–291 attr get/set stack/guard/detach;338–372 create/join;546–549 public stack-size/address np getters |
| `usr/include/limits.h` | `4e09d7a2307887fe787c65e31d63747720c4d462b7ba3bf8f45e401d74f0b246` |114–118: PTHREAD_STACK_MIN16384 for arm/arm64,8192 on the other branch; do not generalize16384 to every architecture |
| `usr/include/setjmp.h` | `189552c7f51dddec4e66603e21068df460e369178a9c1edafe46aeba14ee5615` |84–91: setjmp/longjmp and variants declared; no cross-thread longjmp is proposed |

SDK root inspected: `/Applications/Xcode.app/Contents/Developer/Platforms/MacOSX.platform/Developer/SDKs/MacOSX.sdk`; no headers or OS settings modified. These file hashes distinguish this inspection from other SDK builds.

Official Apple OSS [tag listing](https://api.github.com/repos/apple-oss-distributions/libpthread/tags?per_page=5) resolved `libpthread-539.100.4` to immutable commit **1f4f5265b319111142f1bf3a27d4484ef5a98314**. This source is implementation context, **not proved to be the installed macOS27 implementation**:

- [setstack/getstack/guard setters][A-attr]: setstack receives the lowest address, requires page-aligned base/size and at least PTHREAD_STACK_MIN, internally stores HIGH; guardsize0 disables the default guard choice.
- [custom-stack allocation][A-allocate]: supplied stack uses a separate PTHREAD_SIZE control allocation and guardsize0; default-stack allocation is a different branch. This is a concrete outside-arena baseline concern, not evidence it disappeared.
- [public np getters][A-get]: the worker-self getters return HIGH and HIGH−LOW size in this implementation. The experiment must compare actual return values/ranges exactly, rather than read private pthread fields.
- [custom-stack join path][A-join-impl] uses a cached semaphore and waits for custom-stack termination; that cache/port/control lifetime is an additional baseline audit item. The [pinned pthread_join manual][A-join-man] describes successful return0 as thread termination. A done flag, pthread_create success, thread ID or nonzero join error is not that evidence.

| Downloaded official source data only | Bytes | SHA-256 |
| --- | ---: | --- |
| `src/pthread.c` |85414|`20dbfe99ea37add77c34da12d3590d267aacb4e92c862d649db4d43bc3274669`|
| `src/pthread_cancelable.c` |12079|`982676f930ec0d7a3feb6279d653c8dd431ddd6b35be52b242169140bb214fda`|
| `include/pthread/pthread.h` |28135|`c14ac88c6c17f6eaea94ecd5a6fed5bb2a509cc154be43bfea44e6a4430468ca`|
| `man/pthread_join.3` |3372|`bdb73025a3d6c82284c9460b67f0a96e3654ca35cd3cb7a970916bfe934d1eb4`|

Apple's [archived public pthread_join man page](https://developer.apple.com/library/archive/documentation/System/Conceptual/ManPages_iPhoneOS/man3/pthread_join.3.html) independently documents the same success contract, but is old documentation. The direct `man/pthread_attr_setstack.3` URL was unavailable; no content is inferred from it. Relevant pinned source plus installed declarations are cited instead. Nothing from moving main is used as installed-proof or immutable implementation evidence. Sources were read as data, never built/executed; private snapshots are referenced by `/tmp/cingcing-arena-stack-doc-path`.

## Exact storage geometry

Constants: `B=268435456`, `S=8388608` usable bytes, existing arena alignment64/prefix128/block header64. Future child reads `long page=sysconf(_SC_PAGESIZE)` once. Require positive representable P, power-of-two P, S%P==0 and S>=the compiled PTHREAD_STACK_MIN; all additions/round-ups below checked in size_t/uintptr_t before use. Unsupported/error/overflow is a fixed refusal, never a raised limit. No page size was measured by this docs task;4096/16384 examples below are arithmetic controls.

Allocate **payload R=S+2*P+(P−1)** through the existing actual `arena_alloc(arena,1,R,64,&raw)` after checked arithmetic. Do not request a second mmap, carve from raw OS addresses or count only S. For that exact owned allocation:

```text
rawEnd = checked(raw + R)
G      = checked_round_up(raw, P)       // lower guard LOW
L      = checked(G + P)                // usable LOW passed to setstack
H      = checked(L + S)                // usable HIGH, exclusive
E      = checked(H + P)                // upper guard end
require raw <= G < L < H < E <= rawEnd
lower guard [G,L), usable [L,H), upper guard [H,E)
```

Round-up uses checked raw+(P−1) then a power-of-two mask, never wrap. `G−raw<=P−1` proves `E−raw<=S+2P+P−1=R`; any unused front/tail slop remains charged, not returned as spare work memory. The allocator separately charges header64+round_up(R,64), including an unsplittable tail if one occurs. Before protections/creation, obtain the actual stack charge from the delta of two successful arena_stats snapshots around its allocation, not by reading private block headers or treating requested R as the charged span. Guard alignment must not cover the allocator header, another block or arena control prefix. Existing allocator traversal reads headers outside the protected payload, not guard bytes; actual qualification must still check this path before relying on it.

| Arithmetic-only page example | R payload bytes |64-rounded payload | Block span including header | Prefix + stack block, before other controls |
| --- | ---: | ---: | ---: | ---: |
|P4096|8400895|8400896|8400960|8401088|
|P16384|8437759|8437760|8437824|8437952|

All persistent geometry/phase/attribute/result bookkeeping and synthetic input/output/state buffers are separate arena allocations and included in stats, so the last column is **not** the complete job total. Keep current allocator64-attempt policy unchanged; the bounded experiment fits it. No generic allocator evolution, PNG8192-attempt proposal or whole-array migration is part of this experiment.

## Ownership and execution protocol

One native process creates at most one explicit joinable worker. Parent Node owns that process and all pipes. In native main:

1. Open the existing arena once; allocate a fixed control record (including pthread_attr_t) and R stack payload. Main keeps only scalar handles/phase control and never reads/transforms synthetic input or calls codec APIs on the default stack.
2. `mprotect(G,P,PROT_NONE)` and `mprotect(H,P,PROT_NONE)` with exact checked bounds; track each actual successful protection separately. No thread creation after an unconfirmed preparation step.
3. `pthread_attr_init`, explicitly JOINABLE, `pthread_attr_setguardsize(...,0)`, `pthread_attr_setstack(...,(void*)L,S)`; validate attr getstack LOW/S, getguardsize0 and detachstate. Each API return checked. Do not use attr_setstackaddr's different HIGH convention or silently fall back to default attrs.
4. Create exactly one worker using that attr and actual control-record address. Freeze bootstrap fields before create; pass a main-local scalar pthread_t output handle, not a field the worker may read/write. From worker entry until actual join success, only the worker may access/mutate arena state; main records create/join results solely in scalar control locals and does not update shared phase/done fields, destroy attrs or scan counters. No input-derived callback/method, additional thread, concurrent cancel/detach/join or retry.
5. Worker uses public getters on pthread_self: reported HIGH==H, size==S and checked HIGH−size==L. Address ranges of an actually touched fixed local buffer and live jmp_buf must fit wholly in [L,H); nested fixed arrays also fit and do not overlap each other's simultaneously live ranges. A fixed noinline use/volatile access prevents an optimized-away address demonstration. No raw pointers are emitted.
6. All synthetic init, arena alloc/free, fixed input read/processing/output write and same-thread setjmp/longjmp run in that worker. No VLA/alloca/input recursion, cross-thread longjmp, logging/locale path, dynamic heap fallback or new pthread key/cache is intentionally introduced. Successful mechanics do not prove libc/TLS hidden allocations absent.
7. Worker ends its actual fd3/fd4 use and returns normally after owned work cleanup. Main requires actual pthread_join==0 before restoring either guard, freeing stack/control or calling arena_close. Thread-written done flags/return values are diagnostic facts only; no main stats scan while an unjoined worker may mutate the arena.

Numeric control diagnostics must use fixed readonly literals/scalar formatting, or worker-stack/charged storage while live; no uncharged main-stack byte array, stdio logging/printf cache or input body processing is introduced. Copy only bounded scalar lifecycle/stat facts before freeing their control record or unmapping; never inspect that record afterward. Emit one final stats snapshot after all known frees, not an earlier live-stack snapshot relabelled as final.

After actual join: restore both actually protected pages to PROT_READ|PROT_WRITE and verify syscall returns plus one bounded scalar byte write/read in each restored page; only then may that stack allocation be arena_free'd. Destroy live attributes according to actual initialization state; record failure rather than hide it. Final allocator stats/close happen after these barriers; body failure stays sticky even if free/unmap/exit succeeds.

If thread was **provably never created**, partial setup can restore each actually protected page and unwind initialized attributes/allocations without a join. An injected create failure skips the real call and records that fact; a real failed API result is recorded as an actual error, not called OS exhaustion. Ambiguous creation with no trustworthy outcome uses the same retain-until-process-exit path as unknown join.

### Unknown/failure behavior

- Failed or unknown join: **do not restore guards, free stack/control, scan concurrently mutating arena stats, unmap or reuse the arena**. Keep the actual thread/process/arena references. Native main reports only its known fixed failure/phase then waits without processing work; parent5s fence terminates only its captured process and awaits actual exit+all pipes. No cancellation, pthread_detach, TTL release or extra cleanup thread substitutes for join.
- Restore failure after known join/no-thread: no stack-block free or reuse. Latch STACK_RESTORE_FAILED; preserve the live allocation. It is permissible to seal and attempt whole-arena close only now that no worker can execute; record ARENA_LEAK or CLEANUP_UNCONFIRMED even if actual whole-arena unmap succeeds. Successful child exit later cannot relabel that as healthy/reusable stack.
- Guard fault: a separate child makes exactly one intentional volatile byte access into its chosen armed guard, core limit0. Expect actual SIGBUS/SIGSEGV plus prepared/range facts and parent physical closes. It is a **negative guard-mechanics control**, not successful work, join proof or a claim the arena logically closed. Any other signal/timeout or a successful access does not satisfy that control.
- Deadline: a fixed6s sleeper remains unjoined when the parent5000ms deadline fences outputs and requests SIGKILL only if the captured process is still live. A returned kill ACK does not count as exit; actual exit+process/stdout/stderr/fd3/fd4 close are still required. Late child facts never reverse the deadline/failure. If scheduling delays let the child exit naturally before a kill request, preserve WALL_TIMEOUT and report that actual exit instead of inventing a SIGKILL; passing the time boundary is not hard-real-time stop proof.
- Unknown parent cleanup keeps the captured handle/streams/admission references, reports CLEANUP_UNCONFIRMED, and refuses another child/artifact cleanup. After actual whole-process exit/all closes, physical resources may be retired while the failed join/restore/arena facts remain failed permanently in the receipt/report.

## Synthetic qualification boundary and later codec gate

Future fixed positive controls touch fixed arrays/setjmp (not every page of the8MiB reservation and not arbitrary future call depth) and use actual arena allocations plus fixed256-byte input/output on the worker; query range/address facts, not RSS. Separate children exercise each guard once, the6s late case and controlled attr/create/mprotect/restore/join failures. Injection is explicitly compile-time test scaffolding and does not claim an OS error was naturally reproduced. No hostile/unbounded allocation, actual image, codec/source build, dependency install or upstream scratch patch is needed.

A positive result can qualify **only the tested stack placement/guard/join mechanics for the exact host/build/SDK/binary**. A negative/unsupported result is a valid experiment conclusion. Neither result completes pthread-control/TLS/runtime/baseline closure, arbitrary stack-capacity sufficiency or future codec callgraph/thread confinement. The final report must separate `mechanicsAvailable` from `codecQualified` (always false) and `baselineQualified` (false until independent audit). No automatic production import, helper adapter, PNG assignment or fallback follows.

Before future codec work, root must independently review this evidence and every first-init/deferred/error/destroy/I/O path running on this exact stack, ensure no input-dependent heap outside arena callbacks, and bound fixed baseline/call depth separately. Existing PNG framing/CRC/Adler/original-index validation, fresh encoding, metadata policy, time/output budgets and authority gates remain necessary. A guarded stack is not a repair for any of those functional requirements.

[A-attr]: https://github.com/apple-oss-distributions/libpthread/blob/1f4f5265b319111142f1bf3a27d4484ef5a98314/src/pthread.c#L490-L535
[A-allocate]: https://github.com/apple-oss-distributions/libpthread/blob/1f4f5265b319111142f1bf3a27d4484ef5a98314/src/pthread.c#L599-L690
[A-get]: https://github.com/apple-oss-distributions/libpthread/blob/1f4f5265b319111142f1bf3a27d4484ef5a98314/src/pthread.c#L999-L1074
[A-join-impl]: https://github.com/apple-oss-distributions/libpthread/blob/1f4f5265b319111142f1bf3a27d4484ef5a98314/src/pthread_cancelable.c#L341-L400
[A-join-man]: https://github.com/apple-oss-distributions/libpthread/blob/1f4f5265b319111142f1bf3a27d4484ef5a98314/man/pthread_join.3#L44-L93


## Checks performed for these documents

Private log `/tmp/cingcing-arena-owned-stack-doc-validation.log` records local-link/reference checks, five pinned Apple source/man line ranges and four downloaded file hashes, three installed public SDK header hashes, literal page4096/16384 arithmetic and all320 permitted64-aligned residues in those two example pages, plus finite invalid/overflow arithmetic controls. These are static/document and integer-model checks, not pthread/mprotect/stack/codec experiments. Existing code/test/old experiment files remain unchanged; actual qualification and implementation await root review/assignment.
