# Arena-owned stack synthetic qualification — 2026-11-15

Status: implementation evidence for root independent review; **synthetic mechanics available on this tested route only**. `codecQualified=false` and `baselineQualified=false` remain unconditional. No codec/image, production integration or feature activation was exercised. The approved [plan](../plans/2026-11-15-arena-owned-stack-qualification.md) and [design](../specs/2026-11-15-arena-owned-stack-design.md) remain the scope boundary.

The original sections below preserve the initial `f622d20` evidence and hashes; the final **Review corrections and current-source verification** section records the subsequent three P2 fixes and superseding source verification without rewriting the earlier observed matrix.

## Result and measured boundary

On macOS27.0 build26A428, arm64, Apple clang21.0.0 (clang-2100.4.1.1), SDK27.2, both positive children used one explicit joinable pthread with an arena-owned usable8388608-byte stack. Actual `sysconf(_SC_PAGESIZE)` was16384. Installed `limits.h:114–118` selects `PTHREAD_STACK_MIN=16384` for arm64; this is a header/build fact, not an assertion about other OS versions. Installed `pthread/pthread.h:285,546,549` declares the setstack/NP range APIs used. Their hashes below identify the actual headers inspected and compiled.

The two independent guard children each touched one owned protected byte and exited with **SIGBUS**, after core-limit0 readback, both guards armed, all eight prepared/range/data checks and the correct side-ready frame. No guard child reported a successful join, restored page or arena close. All24 native receipts observed actual process exit, ChildProcess close and close of stdout/stderr/input-fd3/output-fd4 before retirement. These observations qualify tested mechanics, not receipt/delivery semantics or native memory-corruption containment.

B=268435456 is the single original arena acquisition. S=8388608; P=16384; checked R=S+2P+(P−1)=8437759. The measured allocator span for that payload was8437824, including allocator header/alignment. G is rounded upward **within** R, L=G+P, H=L+S, E=H+P; both protected pages and unused alignment slop stay inside the charged allocation. Pure64-bit geometry tests separately enumerated all320 aligned residues for P4096 and P16384, including literal R/span8400895/8400960 and8437759/8437824; those model cases are not actual4096-page qualification.

The fixed-array/setjmp positive peak live span was8438464; its final live blocks/requested/span were all0, free span268435328, allocation attempts3. The I/O positive peak was8438784, attempts4; all final live counts were0. Its worker consumed exactly256 controlled bytes, xor0x5a, and returned256 bytes with checksum32640. Complete local16384-byte buffer, jmp_buf and three simultaneously live distinct768-byte palette-like arrays were inside the actual NP HIGH/size interval. The same-thread setjmp/longjmp control succeeded. Successful actual join0 preceded both actual RW restores, single-byte write/read checks, stack free and arena close.

## Ownership and implementation

Only four new files comprise this change:

- `scripts/fixtures/native-image-stack-probe.c`: compile-time24-case fixture, no runtime arguments or request selector.
- `scripts/qualify-arena-owned-stack.mjs`: manual fixed-source compiler/controller, numeric receipt validation and retained captured-child ownership.
- `scripts/fixtures/arena-owned-stack.test.mjs`: manual-only model, actual native matrix and controlled Node protocol/artifact tests. It is outside the repository automatic test glob.
- This report.

Existing arena.h/c are byte-identical to the reviewed pins, verified before and after compilation; the64-allocation-attempt cap is unchanged. No second helper arena/map, malloc fallback, default pthread stack, backing file, VLA, alloca, recursion, detach/cancel or cross-thread jump is used. This is one **arena acquisition**, not a count of every mapping created by libSystem/pthread/dyld.

Control (including pthread attrs, core-limit storage, geometry, worker results) and synthetic input/output buffers are charged to the arena. Main uses fixed scalar/API-control snapshots and readonly literals for preparation, numeric diagnostics and joining; no formatting arrays or stdio cache. Before pthread_create, bootstrap fields are frozen by program order; from creation through actual join0 only the worker accesses/mutates arena state. pthread_t and join result stay main-local. Failure/unknown join never reads attrs/results/stats concurrently, unprotects, frees or closes the arena. Its main emits only a fixed literal fault frame and waits for the parent fence.

Module exports are `STACK_CASES`, `createArenaStackQualification()`, and three explicitly model-only helpers `stackGeometry(pageBigInt, rawBigInt)`, `createStackExitLatch()`, `parseStackFrame(line, caseId)`. Factory returns frozen `{runCase(name),saveReport(),cleanup()}`; saveReport writes a private bounded JSON receipt **and returns the frozen report** for inspection. Names come only from the closed catalog; no arbitrary source/path/command/flags/import/environment port exists. `runCase` admission is synchronous before its first await; concurrent work refuses CHILD_BUSY; closed calls refuse EXPERIMENT_CLOSED; max128 completed cases per factory, no queue. A module lease prevents a second factory while the first owns resources. There is no production capability issuer or routing surface.

Every spawn uses fixed local programs/args, shell:false and an empty environment. Each captured child has a5000ms monotonic work fence. The parent accepts no late facts even when a natural exit occurs before a delayed timer callback. Only its captured child is signalled; kill acknowledgment/PID/time/native done flags do not satisfy cleanup. A separate1000ms settlement timer can reject CLEANUP_UNCONFIRMED after the work fence if actual exit/close evidence is still absent: it grants no extra work time and never releases retained child/stream/owner references. Such uncertainty prevents another spawn or cleanup even after the rejected promise. Actual unknown-kernel-stop is not induced in this experiment; the pure latch checks missing-event refusal, not a real hung kernel.

Captured stdout, stderr and fd4 retain at most65536 bytes each; limit checks precede retention/JSON parsing. Numeric wire has<=64 frames,<=512 bytes/frame, fixed fields/lengths/enums/safe integers; no pointers/error prose/environment/unknown keys. fd3 accepts only the fixed input transcript. Protocol validation rejects foreign/duplicate/final-after-final, incoherent join/restore/free/close, undeclared bytes and every final checksum/length mismatch, including negative/early-failure routes. A controlled child can forge numeric facts for protocol testing; only the fixed native fixture supplies actual pthread/guard evidence.

Private build/log directory is0700, artifacts0600, executable probes0700. Physical barriers precede artifact cleanup or reuse. Cleanup seals synchronously before rm; failed directory deletion remains CLEANUP_UNCONFIRMED on repeat, retains the module record/lease and cannot later resolve merely because the record was sealed. Unexpected errors expose a fixed CAPABILITY_UNAVAILABLE diagnostic; discarded rejections are internally observed without changing rejection for awaiters. Artifact error tests are filesystem/error units, not physical-worker proof.

## Fixed catalog results

All24 expected results matched, no skipped or substituted route. Negative controls stay negative even after physical exit/unmap. `injectedOperation` identifies wrapper skips, not a naturally returned OS error;0 means no wrapper operation label (not necessarily a noninjected case).

|   # | Case                           | Effective result            | Signal  | Measured wall ms |
| --: | ------------------------------ | --------------------------- | ------- | ---------------: |
|   1 | `stack-fixed-array-setjmp`     | `STACK_OK`                  | none    |             1859 |
|   2 | `stack-thread-io`              | `STACK_OK`                  | none    |              500 |
|   3 | `stack-lower-guard`            | `GUARD_FAULT`               | SIGBUS  |              522 |
|   4 | `stack-upper-guard`            | `GUARD_FAULT`               | SIGBUS  |              526 |
|   5 | `stack-late`                   | `WALL_TIMEOUT`              | SIGKILL |             5003 |
|   6 | `attr-init-failed`             | `ATTR_FAILED`               | none    |              539 |
|   7 | `attr-joinable-failed`         | `ATTR_FAILED`               | none    |              503 |
|   8 | `attr-guardsize-failed`        | `ATTR_FAILED`               | none    |              534 |
|   9 | `attr-setstack-failed`         | `ATTR_FAILED`               | none    |              533 |
|  10 | `attr-destroy-failed`          | `ATTR_FAILED`               | none    |              502 |
|  11 | `thread-create-failed`         | `CREATE_FAILED`             | none    |              535 |
|  12 | `protect-lower-failed`         | `PROTECT_FAILED`            | none    |              506 |
|  13 | `protect-upper-failed`         | `PROTECT_FAILED`            | none    |              504 |
|  14 | `restore-lower-failed`         | `RESTORE_FAILED`            | none    |              497 |
|  15 | `restore-upper-failed`         | `RESTORE_FAILED`            | none    |              501 |
|  16 | `join-failed`                  | `WALL_TIMEOUT`              | SIGKILL |             5001 |
|  17 | `join-unknown`                 | `WALL_TIMEOUT`              | SIGKILL |             5005 |
|  18 | `sysconf-invalid`              | `PAGE_UNSUPPORTED`          | none    |              508 |
|  19 | `arena-payload-refused`        | `ARENA_LIMIT`               | none    |              544 |
|  20 | `attr-range-mismatch`          | `RANGE_MISMATCH`            | none    |              503 |
|  21 | `worker-range-mismatch`        | `RANGE_MISMATCH`            | none    |              499 |
|  22 | `arena-unmap-refused`          | `ARENA_CLEANUP_UNCONFIRMED` | none    |              500 |
|  23 | `protocol-final-contradiction` | `INVALID_FRAME`             | none    |              498 |
|  24 | `output-overflow`              | `OUTPUT_LIMIT`              | SIGKILL |              533 |

Cases14/15 retained one live stack block and logical/returned ARENA_LEAK after joined cleanup; physical whole-arena unmap/exit did not heal RESTORE_FAILED. Case10 retained the initialized attr/control when destroy was injected to fail, likewise ARENA_LEAK. Cases16/17 skipped the real join, reported join_unconfirmed (both real join-called/returned false), emitted no concurrent stats and waited for parent SIGKILL: WALL_TIMEOUT, never a verified join or free. Case22 uses unchanged allocator ARENA_FAIL_UNMAP=1, returns ARENA_CLEANUP_UNCONFIRMED despite zero live blocks; injectedOperation0 here does not label that allocator macro. Cases20/21 are explicit false range-check controls after actual queries, not real OS range failures. Case18 supplies controlled page3; it is not the OS page size. Case19 fails the second allocator attempt; no fallback occurs.

Cases5/16/17 hit the5000ms fence and were actually observed SIGKILL; their measured close times exceed5000 only while physical events settle. Case24 retained65536 bytes, detected byte65537 and was observed SIGKILL; its OUTPUT_LIMIT result is not healthy and its retained checksum is not a successful transcript checksum. Case23 contradicts a real reported restore failure with final STACK_OK; controller keeps INVALID_FRAME.

## Red, green and evidence commands

No old AS/arena experiment, old controller/test, full suite, plugin build or upstream codec build was run. Commands used only new manual files:

```sh
node --test --test-concurrency=1 scripts/fixtures/arena-owned-stack.test.mjs
node scripts/qualify-arena-owned-stack.mjs
node --test --test-concurrency=1 --test-name-pattern='geometry model|model exit|exact capture|artifact ' scripts/fixtures/arena-owned-stack.test.mjs
node --check scripts/qualify-arena-owned-stack.mjs
node --check scripts/fixtures/arena-owned-stack.test.mjs
./node_modules/.bin/prettier --check scripts/qualify-arena-owned-stack.mjs scripts/fixtures/arena-owned-stack.test.mjs
git diff --check
```

- Initial permanent RED `/tmp/cingcing-stack-red.log`: exit1,0/4 passed; missing-export behavior assertions failed before implementation, not fixture syntax/dependency errors.
- Full manual GREEN `/tmp/cingcing-stack-green.log`: exit0,4/4,0 failed/skipped/cancelled,39277.55ms;24 actual native children plus8 actual controlled Node protocol children. This was the one full matrix manual run before the later artifact-cleanup correction.
- Separate CLI catalog `/tmp/cingcing-stack-matrix.json`: complete24 receipts, `checksMatched=true`, `mechanicsAvailable=true`; retained private raw logs/artifacts under the report's artifactId. The session completion status was unavailable after context recovery; JSON completion and all physical fields were inspected directly, not inferred from an absent process. This CLI ran the24 catalog once.
- Additional artifact RED `/tmp/cingcing-stack-artifact-red.log`:0/2, exit1; raw unexpected error lacked the fixed code and repeated failed deletion produced “Missing expected rejection.” After fixing those two boundaries, final focused GREEN `/tmp/cingcing-stack-final-focused.log`: exit0,5/5,0 failed/skipped/cancelled,5790.17ms. This reruns the exact capture/receipt8-Node-child probes and two pure models plus two artifact units, without repeating the24 native matrix.
- Final controller smoke `/tmp/cingcing-stack-final-smoke.log` and `.json`: exit0, one actual positive native child, actual join/exit/all-fd close; saveReport, normal cleanup, idempotent repeat cleanup and closed-admission rejection passed after the artifact correction. Fixed native/capture/receipt bodies were unchanged by that correction; only error observation and artifact-cleanup wrapper changed. The final source hash and final smoke controller hash agree below.
- Earlier directed development checks: one positive native smoke and one8-Node protocol run; model2/2. Across all recorded development/acceptance runs:50 actual native children (two24-case runs plus two single-positive smokes),24 controlled Node protocol children; no simultaneous captured children. Each of four factory builds also ran24 local compiler children and4 fixed tool-metadata children; none decoded images. Models/artifact units do not count as native qualification.

The8 protocol programs are fixed inline test literals, through a0700 export-only copy of the unchanged capture/receipt bodies: contradictory restore/final, impossible close, undeclared fd4 byte, declared checksum mismatch, foreign case, repeated final, oversized frame and facts delayed5200ms. All actual captured-child/pipe-close barriers are asserted; the late receipt remains WALL_TIMEOUT. Native tests discard concurrent run/cleanup rejections and observe zero unhandledRejection events. No external arbitrary-spawn API is added.

## Reproduction/configuration and hashes

Fixed compilation: `-std=c11 -O1 -Wall -Wextra -Werror -isysroot <installed SDK> -DARENA_TEST=1 -DSTACK_PROBE_TEST=1 -DSTACK_PROBE_CASE=1..24`, ARENA_FAIL_ALLOCATION2 only case19 otherwise0, ARENA_FAIL_UNMAP1 only case22 otherwise0; inputs are unchanged arena.c and new stack-probe.c. Fixed compiler is the installed Xcode toolchain clang. No source/build scripts from upstream are executed. B/S and the fixed cases are source constants, not user options.

The full matrix was measured with controller SHA256 `9e95112d38357df20fe964f44693dc334111d0b5103f34c3a9a8467ad8ef2f3f`; final artifact/error-wrapper correction controller SHA256 is `2254c79bbdcc366ba389c633bfe50bec4895e3a691a6af9e11177849f776228c`. Native source/config are unchanged; the final smoke is not claimed to repeat all24 after that correction. All24 native binary hashes below belong to the full matrix build, not to future builds (linked artifacts need not hash identically across private build directories).

| Artifact                     | SHA256                                                             |
| ---------------------------- | ------------------------------------------------------------------ |
| `native-image-arena.h`       | `a51c4debd0df06365d69c5c2178df320e78a5eb1c90202083e317d5d4a8213a0` |
| `native-image-arena.c`       | `28335b2dfb7761a16929febae6cb51549f2bc6e76898ebaf721ca0789e3fa112` |
| `native-image-stack-probe.c` | `f447946beb5b5ca37f6473d853883947818ec64aeecdff07c0c3187a27555382` |
| `pthread/pthread.h`          | `9d621c730d1d96b600893b0e3e4c45822a24d565e7b6b166973c41a6a2eb02e7` |
| `limits.h`                   | `4e09d7a2307887fe787c65e31d63747720c4d462b7ba3bf8f45e401d74f0b246` |
| `setjmp.h`                   | `189552c7f51dddec4e66603e21068df460e369178a9c1edafe46aeba14ee5615` |
| `compiler`                   | `fc5e3cbba6ad54059295cad716aacb05ace8235f5f7a6031f1d8c15d24bd6d66` |
| `native source-set manifest` | `ac1762deb557f702670288e5e1047622de354bde75f746d5eac57075f203842c` |
| `final controller`           | `2254c79bbdcc366ba389c633bfe50bec4895e3a691a6af9e11177849f776228c` |
| `final manual tests`         | `c0df88b0f5fd3460f864bb389418cef9f1537584b83c2ef0d1e3e713f61f402d` |

| Matrix case | Native executable SHA256                                           |
| ----------: | ------------------------------------------------------------------ |
|           1 | `fd1f76a2fed891eefe478c60802a5ab5438ab37529fda5f3af802fc0ba71cd6f` |
|           2 | `790d12e3b3739b1650c504161ec707df050c46d2dbc7687773c239dc61f487a0` |
|           3 | `4b02e16cbe8a2c0fff1f37edaf62eab48c154bcb13acc5f511574bc341fd712c` |
|           4 | `3b0b6aa88aaf2f33e0970acd8e87eec64618dfe31ca8fbfc8244e1d81bbe630e` |
|           5 | `65f61128f202dbc2a0044c54c52974b5e16f6ab1c8f90146fb3372ffa4000e20` |
|           6 | `bcc0ea4e0b9e22be70429d229e23b71bbf6e5230bb04865d44e1b6d16c46c8ff` |
|           7 | `1dc1ceb7e4cd3a9d6b78208e988e1e8cfe2c17bec2f5a8abe8a949cbb74c250a` |
|           8 | `a0a3e541e4908e066ceb44c88e93c9ec4c15da7f79947aa0e6c009099e5d5f96` |
|           9 | `5c7aab156c89141ea0ffd003ce52c7f93d36475b680465ec97e69595bc6f6f01` |
|          10 | `5c0b47ee81dd5ce5fefe9a1d9426cc663ce36cc72dbe8c5bb7916cc4ee2e97e0` |
|          11 | `61c1b07ca8154178755df003f4707f0ef97bdf9d8f473471c3fbd014be6be910` |
|          12 | `abae242162dc91612020b03c19c211397ee60a1fbf2311b5e7559255619a1a76` |
|          13 | `d6372ee7cad37fef4be3a62ffd76661ed317a803b42f2d166ddf991f668232ac` |
|          14 | `5d5ee21e6dd1fbd7f2ae44f4f4f3e1f7702da7c9b0009e89a818a1e5c1ee4720` |
|          15 | `2204ab5526da014dd8142e96dc63aaf8e84f6d236e3c3a4fb8530e33e4a5e4e0` |
|          16 | `d97de6a19a167434c5d6a1087d8bb76e6f5902032dbd0bb6e0478e08999d001e` |
|          17 | `1e6bac2af3689638cf76166b1406f17d8915f6ca7d5ad255df954102790105af` |
|          18 | `57343d82451abccc37e850962df329228f3ab45502593f6f213198285e8ddf9b` |
|          19 | `188c749b83b86c4e5c134491e53a577a3db2a6e3cbb58628c36b5ed57388269a` |
|          20 | `53c9728677cf80714106eefa1e7d847868cb758dc839bb18574867cbe3d5b189` |
|          21 | `813a9748c56514d125a3ae40d5a9bc658694e25ddcf8bd449f2a62ebd731bf21` |
|          22 | `0edb5e556f51ebab440390a99edfdda9a3ca053f457ed962d60666c481631012` |
|          23 | `79edd4f2dcbd463a58798327a2a879493f948dce8b4583aa355457eb2cef1e1c` |
|          24 | `a6357ddd8b63ceff88f24482b0ac16974a8e72d267b57e517e63a351b0b9149c` |

Full matrix artifactId: `cingcing-arena-stack-v8FtSW` (private temporary build/log folder; not a caller-selected path). The standalone controller bounds its saved JSON to1MiB; this parent-side report is separate from each child stream's64KiB cap. These public source/tool/header hashes contain no credentials or customer bytes. The report does not include raw private path/error output or inherited environment.

## Remaining limits and review stop

pthread control/TLS, lazy libSystem/dyld/OS allocations, fixed main/API-control snapshots and controller runtime are outside the charged arena and remain **baseline unaudited**. Their size/input independence has not been established. No count of all process maps, VM/RSS cap, OS sandbox, full OOB/UAF/syscall containment, CPU-time limit or hostile-byte safety follows from guards and a wall fence. The stack is a charged8MiB reservation; only fixed controlled regions were touched, not proof of full residency, codec depth sufficiency or every future error path. Actual unsupported mechanics on another host must fail/skip honestly with no default stack, raised limit or alternate backend.

Current arena remains the reviewed64-attempt synthetic allocator, not a generic production codec allocator. No codec allocation closure, png/zlib/JPEG stack/baseline audit, malformed image handling, output framing or production resource-domain capability is established. PNG pre-expansion palette validation and JPEG entropy fixes remain separate work. Root independent review of these four files and exact-host evidence is required before any subsequent source/codec assignment; there is no automatic follow-on.

## Review corrections and current-source verification

This correction is limited to the same four assigned files, unchanged64-attempt arena pins and synthetic route. No PNG/codec or common-arena task was executed. The earlier observed mechanics stay historical measurements; the C aliasing issue is a static language-correctness defect, **not an observed O1 miscompilation**, and no sanitizer red/run is claimed.

1. The two worker allocator calls and main control calloc formerly passed cast `unsigned char **`/`Control **` as `void **`. Each now receives into a real `void *` local and assigns the typed pointer only after a checked successful return. Arena API, Control layout, fixed capacities, mapping count, lifecycle and build flags are unchanged. Fresh compilation/execution below, rather than an invented dynamic failure, verifies this small source correction.
2. Guard acceptance now requires exactly10 records: geometry first; checks1 through8 exactly once, in order, all true; matching side-ready last. Check9, duplicated/reordered checks, early ready and any lifecycle/fault/stats/close/final/extra record cannot qualify as GUARD_FAULT. Actual captured SIGBUS/SIGSEGV, process exit, ChildProcess close and every fd close are still independently required. JSON never creates physical evidence. The aggregation therefore only counts a guard with this exact transcript.
3. Build acquisition now creates a retained record only after obtaining its private directory. A failure before that acquisition releases the lease without a fake/orphan record. A later known-physically-disposed failure awaits actual artifact removal and record retirement **before** releasing the lease. Any owned physical uncertainty or directory-delete rejection retains record and lease and refuses the next factory; a sealed/closed flag cannot stand in for removal. Existing fixed diagnostics/observed rejection behavior is preserved; no public injection/path/reset option was added.

Permanent review tests use export-only copies of the unchanged capture/receipt/build code. For guard protocol mutation, one real fixed native lower-guard child (core0) supplies the actual signal/exit/pipe facts and valid10-record positive control; only frames are mutated for the four parser cases. The recorded physical evidence is not replaced by test booleans or a fabricated Node signal. Test hash labels are not production authority. Separate build fixtures copy the pinned arena sources and supply the fixed tiny `#error FIXED_BOUNDED_COMPILE_FAILURE` source: the installed compiler really exits, all captured descriptors close, the original build path must be absent and the next factory must reach another COMPILE_FAILED instead of CHILD_BUSY. A missing-source fixture checks pre-directory failure without spawning a child. The deletion-negative test privately changes only its export-only record's path to a NUL path to induce a real fs.rm rejection; this is a deterministic fixture boundary fault, not OS exhaustion or a production selector. It verifies retained references/lease and refusal of a discarded and awaited next factory with zero unhandled rejections. Fixture-only teardown removes known artifacts only after asserting no captured child remains, without resetting the retained module lease.

### Fresh red/green commands and exact counts

```sh
node --test --test-concurrency=1 --test-name-pattern='guard transcript|build fail|build-artifact' scripts/fixtures/arena-owned-stack.test.mjs
node --test --test-concurrency=1 scripts/fixtures/arena-owned-stack.test.mjs
node scripts/qualify-arena-owned-stack.mjs
node --check scripts/qualify-arena-owned-stack.mjs
node --check scripts/fixtures/arena-owned-stack.test.mjs
./node_modules/.bin/prettier --check scripts/qualify-arena-owned-stack.mjs scripts/fixtures/arena-owned-stack.test.mjs docs/superpowers/reports/2026-11-15-arena-owned-stack-qualification.md
git diff --check
```

- Review RED `/tmp/cingcing-stack-review-red.log`: exit1,8 tests (including4 guard subtests),1 pass/7 fail. Extra check9=false, early ready and reordered checks wrongly returned GUARD_FAULT; duplicate-check refusal already passed. Directory absence, pre-acquisition empty retention and delete-failure lease tests failed at their expected behavior assertions. One actual native guard child supplied the existing-source transcript; two controlled real compiler failures ran. These are meaningful observed reds for receipt/build behavior, not a sanitizer or alias-miscompile red.
- Targeted review GREEN `/tmp/cingcing-stack-review-green.log`: exit0,8/8,0 failures/skips/cancellations,7162.86ms. One current-source actual guard child plus three controlled real compiler failures; no extra protocol signal/stop truth was invented.
- Current-source full manual GREEN `/tmp/cingcing-stack-review-full-green.log`: exit0,**14/14**,0 failures/skips/cancellations,46278.80ms. Includes the24-case native matrix, one additional native guard positive/derived-frame negatives,8 actual bounded Node protocol children and three controlled compiler-failure runs. No unknown child was force-cleaned by fixture teardown.
- Current-source standalone CLI `/tmp/cingcing-stack-review-matrix.json`: **exit0,24/24 expected results**, checksMatched=true and mechanicsAvailable=true, codecQualified=false/baselineQualified=false. This is one fresh catalog run after the C source correction. It is separate from the preserved historical catalog and from the full manual test's24-case run, as authorized for this source change.

There was one targeted review red/green pair, one current-source full manual run and one fresh CLI catalog; no rerun-until-green, old AS/arena experiment, full repository suite, production build or codec build. The current-source verification phase's native children are1 targeted-green guard +25 full-manual +24 CLI=50 (the red's1 guard used the old C). All native cases remain serial and below128 per invocation; ordinary metadata/compiler children are separately supervised fixed tools, not image/codec work.

### Current catalog facts and source identity

Host/SDK/compiler/header hashes and fixed flags match the original report. Actual P remains16384, R8437759, measured stack span8437824. Both positives again have actual join0, all range/setjmp checks, both actual guard restores with read/write checks, final0 live blocks and ARENA_OK; peak spans remain8438464 and8438784, I/O256 bytes/checksum32640. Both guard cases again produced SIGBUS with the exact10-frame transcript. All24 CLI receipts again have actual exit/process close/all four fd closes. Restore14/15 remain RESTORE_FAILED+ARENA_LEAK; join16/17 remain WALL_TIMEOUT+join_unconfirmed without stats/join/free claims. Negative receipts do not become healthy via physical exit/unmap.

|   # | Current result              | Signal  | Wall ms |
| --: | --------------------------- | ------- | ------: |
|   1 | `STACK_OK`                  | none    |     473 |
|   2 | `STACK_OK`                  | none    |     395 |
|   3 | `GUARD_FAULT`               | SIGBUS  |     423 |
|   4 | `GUARD_FAULT`               | SIGBUS  |     495 |
|   5 | `WALL_TIMEOUT`              | SIGKILL |    5003 |
|   6 | `ATTR_FAILED`               | none    |     397 |
|   7 | `ATTR_FAILED`               | none    |     471 |
|   8 | `ATTR_FAILED`               | none    |     393 |
|   9 | `ATTR_FAILED`               | none    |     396 |
|  10 | `ATTR_FAILED`               | none    |     399 |
|  11 | `CREATE_FAILED`             | none    |     401 |
|  12 | `PROTECT_FAILED`            | none    |     395 |
|  13 | `PROTECT_FAILED`            | none    |     398 |
|  14 | `RESTORE_FAILED`            | none    |     397 |
|  15 | `RESTORE_FAILED`            | none    |     473 |
|  16 | `WALL_TIMEOUT`              | SIGKILL |    5002 |
|  17 | `WALL_TIMEOUT`              | SIGKILL |    5003 |
|  18 | `PAGE_UNSUPPORTED`          | none    |     411 |
|  19 | `ARENA_LIMIT`               | none    |     475 |
|  20 | `RANGE_MISMATCH`            | none    |     442 |
|  21 | `RANGE_MISMATCH`            | none    |     397 |
|  22 | `ARENA_CLEANUP_UNCONFIRMED` | none    |     396 |
|  23 | `INVALID_FRAME`             | none    |     468 |
|  24 | `OUTPUT_LIMIT`              | SIGKILL |     397 |

Current artifactId: `cingcing-arena-stack-ZaphFg` (private bounded raw artifacts). The source-set manifest includes unchanged arena.h/c and the corrected C probe; binary hashes below are from this fresh standalone catalog, not the earlier table.

| Current artifact             | SHA256                                                             |
| ---------------------------- | ------------------------------------------------------------------ |
| `native-image-arena.h`       | `a51c4debd0df06365d69c5c2178df320e78a5eb1c90202083e317d5d4a8213a0` |
| `native-image-arena.c`       | `28335b2dfb7761a16929febae6cb51549f2bc6e76898ebaf721ca0789e3fa112` |
| `native-image-stack-probe.c` | `ace182cfb90ff59a44e9cec8eb7d06ba8964bbbb589a91febcff45531b394974` |
| `source-set manifest`        | `bf29ac11b667eba9fcc68760b31d32b0188bfd27afbca48bd32feb9b66d2a93b` |
| `controller`                 | `aa3622553a4d6bfc8efe09b596e75a684f69517c71bc642b9ec7d445e995838a` |
| `manual tests`               | `0f9576fe65ce15f7320ba9ed062289e8bba5a2d5c7a0c34026ee2401073a8177` |

| Current catalog case | Executable SHA256                                                  |
| -------------------: | ------------------------------------------------------------------ |
|                    1 | `39d6c37f1c42df8af2d2643fe77758ac8806dfb9b725778498e86f735aea8ad8` |
|                    2 | `8d3fe2c509ccb6d80124f88ba868d676812ee93d633eaaa4ab68db970499ae7a` |
|                    3 | `44254e2fbd90f551071d324f3a3083208d4ffebf71415bf61217f75099ccaf25` |
|                    4 | `987aa7545ae71c9eb073f47eae23cb4473622566b24decd6549831a6dc81e4f6` |
|                    5 | `6c999c22adf19c09bcfb7c433313ab04ee9bbc3a87880e8ee3e3c9bb11ca2d12` |
|                    6 | `9e82014b58961384fbfbe1a61d28edb581f12140720d247cdcc8f926f270d176` |
|                    7 | `98a50661666cb29c67e6135d418fd1046ec03e88ff422e39568ab709d6a621eb` |
|                    8 | `b08e4c4a4546f4529fc90585a44d2a4be9431238710af022799a8c08151b876b` |
|                    9 | `52222bffda9c14d4ba588e7b48759f2fd93319084c32538da20ae074e6cd4502` |
|                   10 | `ebb590338886558010dbd4aa379d44f91f8f260c2e1b4eda7129fcb88bf3575a` |
|                   11 | `9dfa1d18142210e29c18c5b13006925ebb293ef614e7bb4a4e651ffe0a6850e4` |
|                   12 | `2e2386965ec621d70fd83ace944345c6f72d47fffafc08afcfaad5fb99f34328` |
|                   13 | `4e483e33bcc13f8231bf6da4761dc144b28bddcc545f8087f3b9a5a2f8d04198` |
|                   14 | `519ff457fceb5ed435325b908b24d1bab83c682e39128b257dd9ca3394e02f2e` |
|                   15 | `81a5aa8f492ea88d382d18340ea33b13734579414044cfbaa432fa8af52a69ec` |
|                   16 | `90a0fa5635a1d4eee3357c55dcb1eb5506ab178d6555bd2eae9f52196ab0a1fe` |
|                   17 | `cfaaf5d4795fea165b67efba4ac6f28c6c927dee4739dd1d6f757ded92617492` |
|                   18 | `57343d82451abccc37e850962df329228f3ab45502593f6f213198285e8ddf9b` |
|                   19 | `eb19402ea6f01f9a8d7356b7faac9e5c50df4801ac945deb2e29a32469d152bb` |
|                   20 | `9ab03f467a6b20e51a51486b49c92b79119a77439296a50f284f11595f9cb6d6` |
|                   21 | `79c1376341cc99aad18f2de2203381d170cdf18e88d192ede9ca32ce761ee4f8` |
|                   22 | `3f558a35b5e2b71e104b07eb71504369cf4bafb107613784d3e0f0b89f2cba50` |
|                   23 | `8729380071f7b99c70841f0849ee361fbd53b8e963474ada4b4e2e9271685bb3` |
|                   24 | `2f5ad5859190399fda5878a1159b77a9d5ce99740cf87f1ebcba32ffb065bdf3` |

Review stop and all earlier limitations are unchanged: synthetic exact-host mechanics only, unaudited pthread/TLS/runtime/fixed-main baseline outside the arena, no codec closure/whole-VM/RSS cap/native-corruption isolation. Actual unknown physical cleanup remains a refusal/retention branch, not an experimentally induced stuck-kernel success. Root must re-review the correction before merge or any separate common-arena/codec assignment.
