# Image resource limit qualification — synthetic experiment

## Written experiment plan (before helper implementation)

Scope: one owned native child at a time, fixed local C source/compiler, generated private temporary binaries only; no real images or bytes supplied to a decoder, no production adapter/wiring/package/build changes. This is qualification of a proposed boundary on this exact host, not a codec implementation or platform guarantee. The approved budget remains **268435456 bytes (256 MiB), 5 seconds wall time**. Never add baseline usage, raise the cap, or replace whole-native proof with V8/Worker/cache limits.

1. Read official Apple XNU `RLIMIT_AS` setter/VM enforcement and installed SDK man/header contracts; record exact OS/build, compiler and SDK/header/source/binary hashes. Source inspection suggests a low limit may be rejected if startup mappings already exceed it; do not assume this installed build behaves identically.
2. Implement fixed-mode C fixture and manual Node controller under scripts, outside automatic npm tests. Controller uses shell:false, fixed command/source paths, private temporary outputs and sanitized numeric-only child frames. Parent never forwards environment/argv/private paths or raw stderr into the report. Both streams are independently capped at65536 retained bytes; frames/count are bounded.
3. Native positive control: only a tiny fixed allocation/mapping without AS qualification. Qualified cases must first set BOTH AS limits to exactly256MiB, verify getrlimit, then try small malloc/mmap and bounded12x32MiB ladders (at most384MiB requested/touched per case), stopping at first refusal. Cap failure means immediate numeric receipt and exit, ZERO allocation attempts; no compensation budget. Record VM/RSS separately.
4. Only after a successful cap, test inheritance across exec into a same-PID native sibling and then the ImageIO-linked sibling. Also test ImageIO-linked startup before applying the same cap. No image source/destination is created from bytes; type-registry counts/startup are sufficient for this experiment. Any cap/startup failure leaves that route capability unavailable.
5. Configure/read back CPU seconds separately from wall time. Parent monotonic deadline is5s, independently rejects late facts, kills only its captured ChildProcess handle on deadline/overload/invalid protocol, and waits for actual exit AND stdout/stderr/ChildProcess close before cleanup/another spawn. A kill acknowledgment or timeout is never physical-stop proof. No child grandchildren in native cases (exec preserves PID).
6. TDD the controller's exit/close latch and fixed numeric schema before implementation; then positive/negative native controls for cap refusal, allocations (conditional on cap), malformed/oversized output and a deliberate late sleeper. Keep timeout/unknown cleanup failure visible and retain resources; no finally-based release before physical events. Compiler failures also do not qualify a route.
7. Report observed receipts, skipped dependent cases, limits, hashes and exact commands. Unsupported is a valid experimental conclusion. Recommend only the next bounded synthetic investigation; real image decoding, metadata handling, CPU enforcement, other OS builds and production wiring remain unqualified.

## Primary references read

- [Apple XNU resource setter](https://github.com/apple-oss-distributions/xnu/blob/main/bsd/kern/kern_resource.c): RLIMIT_AS forwards validation to Mach VM; failure of that validation returns EINVAL. This is source context, not installed-kernel provenance.
- [Apple XNU VM map](https://github.com/apple-oss-distributions/xnu/blob/main/osfmk/vm/vm_map.c): source rejects a new size limit below current map size and checks new mappings against the configured limit. Again, do not infer this exact installed implementation without measurement.
- Installed macOS SDK `getrlimit.2` documents CPU seconds and per-process resource limits; its RSS-oriented wording and `sys/resource.h` RLIMIT_RSS alias do not alone prove whole-native AS enforcement.
- Installed ImageIO `CGImageSource.h` / `CGImageDestination.h` declare CopyTypeIdentifiers; this experiment only counts returned type identifiers if its fixed cap succeeds. It never feeds image content.

## Observed outcome — capability unavailable on the tested routes

On **macOS 27.0 build 26A428 arm64**, both the minimal dynamically linked native child and the ImageIO-loaded child refused the exact AS soft/hard limit of **268435456 bytes**: setrlimit returned **-1 / EINVAL(22)** and getrlimit succeeded but still reported RLIM_INFINITY for both limits. Helper exit42 is the intentional cap-unavailable exit, not an allocation-denial or a failed experiment workflow. The manual controller itself exited0.

Every capped case stopped immediately at this failure: **zero controlled allocations, zero helper calls to pixel/type-registry operations and zero exec attempts under a claimed cap**. Thus there is NO observed allocator/mapping denial boundary under an established256MiB cap; the limit could not be installed. Neither the native nor ImageIO route qualifies. No baseline+budget, higher budget or V8/cache substitute was used.

Build tools: Apple clang version 21.0.0 (clang-2100.4.1.1); installed SDK **27.2** (distinct from the host27.0). The controller invokes the fixed Xcode clang binary directly with fixed source/options and shell:false; child environment is empty. Native cases have no fork/grandchildren; conditional exec uses a fixed same-directory sibling resolved from the actual executable, never an argv-selected path. Artifacts are generated in an atomic0700 directory under the fixed system temporary root; no caller path/command/compiler/budget option exists.

| Case | startup VM bytes | startup RSS bytes | ImageIO observed loaded | AS set rc / errno | get rc / soft / hard | allocation facts | actual exit / elapsed including close |
| --- | ---: | ---: | --- | --- | --- | ---: | --- |
| native-malloc | 500512505856 | 1605632 | 0 (81 scanned) | -1 / 22 | 0 / unlimited / unlimited | 0 | 42; 3ms |
| native-mmap | 500511850496 | 1605632 | 0 (81 scanned) | -1 / 22 | 0 / unlimited / unlimited | 0 | 42; 2ms |
| native-malloc-ladder | 500512063488 | 1605632 | 0 (81 scanned) | -1 / 22 | 0 / unlimited / unlimited | 0 | 42; 2ms |
| native-mmap-ladder | 500511490048 | 1605632 | 0 (81 scanned) | -1 / 22 | 0 / unlimited / unlimited | 0 | 42; 2ms |
| imageio-after-load | 500512522240 | 5881856 | 1 (389 scanned) | -1 / 22 | 0 / unlimited / unlimited | 0 | 42; 589ms |

VM/RSS are MACH_TASK_BASIC_INFO byte fields, not a resident-memory cap or a map-size attestation. Native startup VM is roughly466GiB despite about1.5MiB RSS; the ImageIO route also has a large VM footprint. Public dyld enumeration found the ImageIO image before the cap attempt, emitting ONLY a loaded bit and bounded scan count, never library paths. This is consistent with the public XNU rejection for limits below map size, but these measurements do not prove which internal branch/build implementation produced EINVAL. Public main-branch XNU is not proof of this installed kernel. ASLR/startup figures vary per run.

### Exec / ImageIO semantics

- exec-native and exec-imageio were explicitly **not_attempted_cap_unavailable**: the native precondition failed. Exact cap inheritance, same-PID before/after evidence and pre-exec ImageIO startup under the cap remain unmeasured. The prepared fixed exec path is not a passed qualification.
- ImageIO-after-load reached main with ImageIO present, then failed AS setup. No CopyTypeIdentifiers call ran after the failure. No CGImageSource/CGImageDestination was created from bytes; no image decode/encode, dimensions, metadata, multiframe or hostile-image behavior was exercised.
- Successful type-registry/startup observations on a future run would still not qualify a real decoder or all its native allocations.

### CPU / wall / physical cleanup facts

- Both CPU soft/hard limits were set/read back as5 seconds on launched helpers; child core-file limit was set/read back as0. These are per-child settings, not OS/profile changes. The positive control recorded user/system CPU microseconds; a CPU-limit exhaustion signal was **not** tested. A sleeping wall-time control is not evidence of RLIMIT_CPU enforcement.
- The positive uncapped control performed one8MiB malloc/touch/free and one8MiB mmap/touch/unmap, sequentially, and exited0 in 627ms. It validates fixture/receipt mechanics only; it is not a qualified memory boundary. Each prepared ladder is bounded to12x32MiB requested, at most384MiB per case, with first-denial stop, but the ladders never executed after cap refusal.
- The late sleeper was fenced at the fixed monotonic5000ms deadline, SIGKILL requested only through its captured ChildProcess handle, and physical exit **SIGKILL** plus stdout close, stderr close and ChildProcess close were all observed before returning at **5003ms**. No late done frame was accepted. This is a5s acceptance/watchdog deadline, not an instantaneous OS hard-real-time termination claim; resources are retained until actual events arrive even after deadline.
- killRequested records an attempt, not successful signal delivery or cleanup proof. Flood/malformed controls sometimes exited0 before the signal race, yet were correctly rejected. Both output streams were independently limited to65536 retained bytes; byte counters saturate at65537 (meaning at least that many bytes), not an exact total beyond the cap. Overflow/raw stderr is never reflected in public receipts.
- Cleanup/second-case admission was refused while a real child was pending. The pure latch tests separately show that exit without all pipe closes, or a kill acknowledgment plus pipe closes without exit, is insufficient. No Promise.race/finally release, PID scan, process-group kill, unrelated kill, TTL or timeout receipt substitutes for actual owned exit/close events.

### Bounds and privacy

The controller admits only one captured direct child at a time and has no wait queue. Two preallocated64KiB capture buffers, at most64 numeric frames of at most512 bytes, fixed numeric schemas/field counts and a1MiB normalized receipt cap bound retained logs. Raw compiler/tool streams remain only in0600 private artifacts and are not printed/committed; final compilation stdout/stderr were empty. Native startup facts carry only numeric PID/VM/RSS/return-code data; PID is never authority or a kill target lookup. Parent/compiler memory is outside the native-helper limit experiment. Standard compiler-driver internals are build tooling, not decoder containment evidence; captured driver/pipe cleanup is not a universal descendant-process attestation.

Artifacts for the final measured run: **cingcing-image-resource-limit-Ndinny** (directory identifier only). The fixed temporary root contains native-probe, imageio-probe, bounded per-case streams and receipt.json; no binary/raw logs/private absolute paths are committed. SHA-256 values identify this measured build, not every future rebuild or the entire loaded dyld shared cache:

| Artifact | SHA-256 |
| --- | --- |
| C source | a918258e587db6ab3d13b1c3a9a9ea53d3abe7516bcdaee5d5d0990fc59c0c60 |
| Node controller | d6be1c584148131e9e1285f1c2243fe40b5ccd43b31106773d1544dae1bc12e5 |
| actual fixed Xcode clang binary | fc5e3cbba6ad54059295cad716aacb05ace8235f5f7a6031f1d8c15d24bd6d66 |
| native-probe | effffbb778928fe9a6d98896325ed81043a480715c7ed10e70cc6b5f31cffdce |
| imageio-probe | 80bb274c12428eea8debbc00d9580bb412b0475ebcac6f3cebba594ac1fdac82 |
| SDK resource | 1067178025c5fd88c9a1b8206a07c2695ef94dd471fe2783f06c512995382961 |
| SDK dyld | 063806f7bf9787ac1a9290eb3211e1c1e51571a3bc0f30cbb58a69647bd21d2b |
| SDK getrlimit | 8f796b5a816d946dfa8a3e737eeb221033bd10e9411cfb70878cc598b2b7cf6a |
| SDK source | 532fb5d92259966fadbdc4c81fa807982b1dd09cae380cefc069b1c8d0675079 |
| SDK destination | 901be5beb7de9e289644ec63686ba86d45e24b3ad6f533a70e88675f70c14f34 |

### Manual verification / TDD

Not imported by production; not added to package.json, build lists or automatic npm tests.

```sh
node --test --test-concurrency=1 scripts/fixtures/image-resource-limit.test.mjs
node scripts/qualify-image-resource-limit.mjs
node --check scripts/qualify-image-resource-limit.mjs
```

Fresh RED: /tmp/cingcing-image-resource-limit-red.log —3 expected failures before controller implementation. Additional focused red probes established missing SDK-version evidence and missing physical ImageIO-load evidence before those fields were implemented. Final GREEN: /tmp/cingcing-image-resource-limit-green.log —3/3 tests,0 fail/cancel/skip, covering latch/schema plus real positive/cap/loaded-framework/late/flood/malformed controls and pending-child admission/cleanup rejection. The separate final manual matrix produced10 actual native runs plus2 explicitly skipped exec routes, all serial; every launched case returned only after actual exit and all captured stream/process close events. /tmp/cingcing-image-resource-limit-run.json is the sanitized normalized final receipt; no fullsuite/plugin build/deployment was run.

### Recommended next step / remaining qualification

Keep the real-image decoder capability **unavailable**. The observed minimal native startup already fails this exact AS route before any codec is added, so a small pinned codec alone is not evidence that256MiB whole-native containment will become available. The next useful synthetic step is a root-reviewed resource-boundary design revision/experiment: identify a supported whole-process enforcement mechanism for the intended platform and define exactly which memory quantity the unchanged budget constrains. A pinned native codec with an explicitly accounted allocator could then be tested as one component, but allocator/arena limits alone would not cover every framework/OS allocation. Do not install it or adopt a different budget/mechanism as production-ready based on this report.

Unqualified: enforced256MiB allocation deny boundary on this build, inherited AS before exec,5s CPU exhaustion, full decode/reencode and hostile-image tests, other macOS builds/architectures/Windows, durable publication/cancellation integration, and production packaging/ownership/authorization. This completed experiment supplies an unsupported result, not permission to relax the approved256MiB/5s contract or a claim that an alternative is ready.
