# Installed Orca secrets completion and namespace contract review

Date: 2026-11-14. Read-only prerequisite report for the credential journal and
bootstrap design. No implementation, deployment, host call, process/socket probe,
plugin lifecycle operation, configuration change or real secret/state/log read.
Default production bootstrap/settlement verifiers remain **unavailable**.

## Result

Installed Orca 1.4.255 stores each effective plugin's secrets in a **host-owned
plugin-private encrypted JSON file**, with this format:

```text
join(hostUserDataPath, "plugins-data", qualifiedPluginKey, "secrets.json.enc")
qualifiedPluginKey = effectiveManifest.publisher + "." + effectiveManifest.id
file.ciphertexts[callerSuppliedKey] = base64(Electron.safeStorage.encryptString(value))
```

These are symbolic formats, not actual profile paths, keys or values. The key is
an object property, not a path segment; the host adds no per-project/worktree/state
root prefix to it. Reusing a qualified plugin identity and key within the same
host profile addresses the same vault entry, regardless of actual Cingcing state
root or plugin generation. `plugin:<key>/<panel>` is a UI identifier format, not
the secrets backend namespace. Host-assigned caller identity, rather than a
plugin-supplied pluginId parameter, selects the vault. The reviewed path helpers
use join, not realpath canonicalization; the owner namespace mapping must still
match the actual host profile and treat canonical aliases consistently.

A successfully fulfilled worker `secrets.set` Promise is stronger than admission:
for this inspected path it follows synchronous encryption, temporary-file write
and rename completion, result validation and a correlated success response. It
is **not power-loss durability**: the vault calls the secure-file helper without
its durable option, so that path does not fsync the file or parent directory.
It is also not a namespace lease, exclusive writer proof or assertion that no
concurrent operation has since changed the value.

A plugin exit can cancel response delivery without cancelling a pending host
secrets effect. The reviewed handler does not check its AbortSignal, and current
approval/root/manifest checks do not bind it to the originating worker process
incarnation. There is no exposed namespace-wide host-write settlement barrier or
fresh-namespace certificate in this API. The safe initial-bootstrap gap therefore
remains open; cold restart, an empty directory, null get, equal readback and new
owner bind must not create production bootstrap evidence.

## Version, hashes and primary-source locations

Installation identity was reread: Info.plist reports 1.4.255;
`/Applications/Orca.app/Contents/Resources/orca-local-build.json` reports buildId
`1.4.255-ccd4592634f5aeca03c58b80a36c619432211fa7-arm64`, commit
`ccd4592634f5aeca03c58b80a36c619432211fa7`, darwin/arm64. This identifies the
installed artifact, not the currently running host process. No checkout was
assumed to match it.

Use `R = /Applications/Orca.app/Contents/Resources`. Main bundle I is the logical
`R/app.asar/out/main/index.js`; W is
`R/app.asar.unpacked/out/main/plugin-host-entry.js`; D is unpacked
`out/main/chunks/orcad-retained-source-xcMLm5K6.js`. Their identities and the ASAR
read procedure are also recorded in the
[installed-loader review](2026-11-14-installed-orca-loader-review.md).

| Artifact | SHA-256 |
| --- | --- |
| R/app.asar | `775a14d8ea00402283834e80d028a366c7bcebc0726669e867e875c50d46e6b7` |
| I | `80de76bf5931776a4cc6412e5ef3223ffc02621f4acdaeebe1ddf95cf3786e79` |
| W | `73b46ec4c4918285296d469e359730b74c2af470544769b751a7e1ceeb8723b8` |
| D | `bba249d334632f1b876bdebde6c41ab27c13e5186190568020c903b384341996` |
| unpacked out/main/chunks/secure-file-BDZOXUkj.js (S) | `ad097e622f8af11457ef6b2fb1ae77187bfe998d9c088a893cc9c8fb32461ed5` |
| unpacked out/main/chunks/plugin-host-api-BwP6uUZ0.js (H) | `09483deb6ade376fb27955711ab6878c6daeebad3ba86a0d43199a1fd488172e` |
| unpacked out/main/chunks/plugin-module-candidate-paths-B55pZE8L.js (P) | `d5438921886af5e424b26604c68ae2edeef182c4acd7fbbfe78b88c249d5874e` |
| unpacked out/main/chunks/plugin-tab-key-C1oCEvHf.js (K) | `f6a60dad270d4ddf0db006ef378e2c890291f59c4ed9dd99c2e69f0167bb6f5e` |
| unpacked out/main/chunks/plugin-manifest-C641XzJc.js (M) | `d3fc036009905df646afa59ff4f2a3c833152ba95af3e012b2dadcc5c45c4e65` |
| unpacked out/main/chunks/plugin-status-bar-item-contribution-CNnV27aV.js (C) | `14263fdff9832dd15118a354ba8b55aec9315bd687aa21de574d4ea10ceefae2` |

Locations below are zero-based **decoded string character offsets**, not byte
offsets; the bundles are minified. Named anchors permit exact reinspection.
No code from these resources was executed. No secret vault was opened.

## Actual call chain

| Stage | Installed source and contract |
| --- | --- |
| Worker API | W **2661**, `secrets:Object.freeze`: get calls host with `{key}`, unwraps a string or null; set calls the private async helper `a`, awaits `hostCall('secrets.set',{key,value})`, then returns void. No caller pluginId/scope/namespace field is accepted. |
| Request correlation | W **3525**, `w`: allocate child-local request ID, retain response continuation, send IPC request; optional generic host-call signal rejects/sends cancel, but the convenience secrets methods take no signal parameter. W **6704** resolves/rejects only the matching continuation. |
| Host transport | I **6268607**, Jni request branch: create AbortController in `Uni`, call executeHostCall with its signal, then `g.finish(id)` decides whether to send the response to that exact child. Child exit calls cancelAll, aborting/removing controllers. P **1440**, `v`, maps host `{ok,value}` to protocol result or error. |
| Bound authority | I **6358870** worker-controller construction binds pluginKey and worker surface into executeHostCall. I **6248795**, `sni`, then `$ti`/`ani` resolve current policy and services. I **6247794**, `ini`, captures manifest/root plus signal; its assertActive checks current approved plugin, same root and serialized manifest. It does not check signal.aborted or originating worker generation. |
| API validation | H **4439** defines key as string length 1–256 excluding `__proto__`, `prototype`, `constructor`; value is a string max 65536 (schema string length, not a UTF-8 byte guarantee). H **12758–13539** declares get/set/delete plugin-private with secrets:own capability, available to worker/panel/editor; set/delete are mutations. No namespace epoch or operation receipt is in these params/results. |
| Effect dispatch | I **6244706**, Xti: validate capability/surface/params/services; mutation requires successful awaited audit attempt; then scope.assertActive; await prepared execute. `$5` at **6235225** validates the result. No second signal/generation barrier surrounds secrets execution. |
| Backend adapter | I **6242924**, Kti get/set/delete, calls service secrets with bound pluginId; `l7` at **6243951** throws on backend ok:false and otherwise returns `{ok:true}`. I **6233620**, Dti, creates a fresh Q5 wrapper for each call, using fixed pluginsDataDir plus bound pluginId. |
| Namespace | I **3089011**, dV, validates qualified plugin key then joins it beneath pluginsDataDir. D **2033781**, AZ, joins host userDataPath with `plugins-data`; D **2595462** exports AZ as go, used by I's policy construction. M **73660**, Wr, makes publisher.id. K validates exactly two portable ID components; C **3835**, L, enforces component shape/length and reserved-name exclusions. |
| Vault | I **6231214**, Q5, reads/updates `ciphertexts[key]` in `secrets.json.enc`; encryption uses Mx's synchronous safeStorage calls. I **1365554**, Mx, delegates to Electron safeStorage unless withheld; set also refuses unavailable encryption / Linux basic_text. No real availability was queried. |
| Atomic replacement | I Q5.set calls `x.o(filePath, json)`; I **8795** binds x to S; S export o is T. S **2570**, T, prepares parent/temp file, writes, renames, and only fsyncs if `options.durable` is true. Q5 supplies no such option. |
| Reply | Xti awaits an `ok` audit record but swallows its failure, then returns success; P creates the matching IPC response; W resolves the Promise. The set convenience method discards `{ok:true}`. No persistent exact-operation acknowledgment is exposed. |

The namespace guarantee here is a supported host API access boundary, not a
sandbox against arbitrary filesystem access by trusted code or an administrator.
No host-global lease is available or inferred. All participating legitimate
interfaces still need to honor the proposed same-namespace owner and journal.

## What normal completion proves, and what it does not

On this installed darwin path, S's temporary write uses synchronous writeFileSync
and chmodSync, then renameSync; parent permissions are hardened along the way.
Q5's success return follows that synchronous section. There is no await inside
the vault read/encrypt/replace region and no background vault-write queue there.
Within this single main JS event loop the region does not interleave with another
JS handler, but there is no per-vault OS lock/CAS, cross-host fence or immutable
key revision. Other host processes are outside this serialization fact.

The API audit has its own Promise writeChain (I **6229758**, yti): append attempt
before effect, append ok/error afterward, rotating at 10MiB by default. It is
not a transaction around the vault. Calls can await policy/audit independently;
get has no mutation audit wait, and an unawaited concurrent get need not observe
a previously issued set. Another set can take effect while the first call waits
for its post-effect audit. Fulfilled set therefore proves completion of its own
normal synchronous replacement, not that its bytes remain current at response.

Audit records contain timestamp, actor, method, key summary and outcome, not the
secret, writeId/epoch or an exact request/result receipt. Attempt is not completion;
post-effect audit failure is swallowed, rotation bounds history, and ordinary
append is not fsync. Even hypothetical audit inspection could not certify a
complete durable settlement ledger. No actual audit content was read.

S has fsync helpers but Q5 does **not** opt into them; completion does not promise
file/directory persistence across power loss. The proposed journal's durable ack
can attest that the wrapper observed this exact fulfilled set; it cannot upgrade
the host vault's persistence contract or promise the same value after reboot.
Unknown response, rejection, exit or timeout must not be treated as no effect:
an error after replacement or a lost response may leave changed visible state.
Readback establishes only a momentary value, with neither causality nor absence
of an older delayed write.

This fulfilled-set conclusion must not be generalized to delete. Q5.delete can
return without removing an entry when read() returns null, while the adapter
still reports success. A fulfilled delete therefore does not by itself prove
that the physical entry was removed. No deletion or deletion probe was performed.

Q5.get returns a decrypted present string or null; this is not key history or a
lease. In particular Q5.read starts with an empty vault object and also returns
that object for oversized files, malformed JSON/schema and some read failures;
selected I/O errors instead produce a refusing error. Thus a null result is not
even an API certificate that the physical vault never existed. This behavior was
read statically; no malformed store was created or actual store inspected.

## Exit, abort and a concrete late-effect path

This is a source-derived possible ordering, **not an executed reproduction**:

1. Old worker's set reaches Jni and starts Xti; mutation audit attempt is pending.
2. Old plugin process exits. Host Uni.cancelAll aborts/removes its controller,
   so the eventual reply is suppressed. The old process and its listener are gone.
3. Audit attempt finishes. Plugin identity remains enabled/approved with the same
   root/manifest (for example a restart); ini.assertActive succeeds despite the
   aborted signal because it never examines that signal or process generation.
4. The secrets binding ignores the signal, runs synchronous Q5.set and replaces
   the vault. This can occur after a successor has acquired a local owner bind.
5. Host completion does not reach the old worker. No new process may mint its
   ack from bind, equal value, caller assertion or a restart receipt.

Revoking approval before assertActive may reject this particular request, but
relying on that is not a settlement mechanism; same-identity restart is enough
for the possible path, and reapproval is not an incarnation fence. Once the
synchronous effect starts, cancellation has no rollback contract. There is no
reviewed host registry join for all per-worker host-call effects in dispose:
Jni waits for child exit and cancels controllers, not for those executeHostCall
Promises to settle. Service audit.flush alone waits its current audit chain,
not an exact namespace pending-effect barrier with write outcomes.

Whole **host** process termination would stop that host's pending JS, unlike
only plugin-child termination, but alone says neither which old effects completed
nor what survived a crash or whether other writers existed. No restart action is
requested or authorized by this report.

## Bootstrap evidence and remaining gate

| Candidate evidence | Assessment under the inspected contract |
| --- | --- |
| New state root, missing local journal, new owner bind | Does not establish unused host namespace; vault path excludes that root and bind says nothing about already dispatched host effects. |
| Empty vault/directory, get null, equal secret readback | Does not prove fresh history, no pending effects, or exact operation completion; no safe bootstrap certificate. No such reads were performed. |
| Plugin deactivate/actual exit, callback silence, cold restart alone | Child exit leaves possible host work; even host termination does not itself reconstruct complete prior outcomes or establish freshness/durability. |
| API audit attempt/ok, current approval | Not complete exact-intent history, not durable completion proof, not no-outstanding-writes evidence. |
| Trusted genuinely fresh namespace evidence | Could support the approved fresh branch only if an independently trusted issuer proves the exact host namespace has never been used, controls every participating writer before first use, and binds evidence to the canonical namespace/owner. Current APIs supply no such issuer or exclusive namespace-creation receipt. Random names/empty files are not this evidence. |
| Complete verified pre-journal settlement | Requires trustworthy coverage of all prior writer incarnations and admitted operations for that namespace, definitive outcomes, no outstanding/future old effects, and the required storage evidence. Current API lacks an operation list, exact completion receipts and namespace barrier; no such proof was established. |

The approved bootstrap issuer API can remain implemented against fake trusted
verifiers for offline tests, but the **production verifier must remain
unavailable** until independently reviewable evidence actually satisfies one of
those two branches. This is the exact activation gap; no reset, adopt-current,
readback-equals, general clearing API or new architecture is proposed. Trusted
observed completion of an already-journaled exact invocation is a different,
narrower fact and does not retroactively certify legacy namespace history.

Only this report was added for the secrets task. Its evidence is static, tied to
the installed hashes, and does not qualify the actual running loader, filesystem
power-loss semantics, encryption backend availability, fresh namespace or old
host-write settlement. Dynamic/real-data cases executed: **zero**.
