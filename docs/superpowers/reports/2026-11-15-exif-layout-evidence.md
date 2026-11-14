# EXIF layout evidence for the narrow JPEG orientation profile

**Status: primary layout research only, ready for root review.** Lookup2026-11-15. The earlier JPEG audit's missing-primary-layout gap is closed **for the fields and structures below**, not for complete Exif conformance, a parser implementation or a qualified decoder. The JPEG source pin, strict AC patch requirement, arena/thread qualification and all image/output/time limits remain unchanged. No codec, test, build, image extraction or runtime experiment was run.

## Pinned primary artifact and retrieval

| Item | Evidence |
| --- | --- |
| Publisher/title | Camera & Imaging Products Association, **CIPA DC-008-Translation-2024**, *Exchangeable image file format for digital still cameras: Exif Version3.0*; cover also identifies the original CIPA DC-008-2024 as final authority in translation disputes |
| Edition/publication | Cover and printed p250: published May2023, corrected December2024; official [standards history](https://www.cipa.jp/e/std/history_sec.html) dates the corrected2024 release to **2024-12-12** |
| Official stable entry | [CIPA2024 download entry](https://www.cipa.jp/std/documents/download_e.html?CIPA_DC-008-2024-E), linked as the previous edition by the [official standards list](https://www.cipa.jp/e/std/std-sec.html) |
| Actual public delivery | `https://www.cipa.jp/std/documents/dll.cgi`, HTTP POST form field **`dlltarget=CIPA_DC-008-2024-E`**; this is the official document form, no account/credential/provider API. The fixed form field was read from the official form/`std/js/dll.js` as data; no upstream JavaScript was executed |
| Complete PDF | **4025517 bytes**,261 pages, PDF1.7, genuine final EOF, strict PDF-reader parse completed |
| Computed SHA-256 | **`0ae2ad6094748979560dd665abe25e5c80e134492a8ce1a5af607ed152ae1f80`**; locally computed acquisition digest, not an asserted vendor signature/checksum |
| Text-only inspection | Existing pypdf extracted407157 UTF-8 text bytes, no figures/images rendered or extracted. The public no-password PDF has encryption metadata but permits text extraction; no password recovery or permission bypass was used |
| Scope/version | An explicit older edition. The official list also advertises2026/Exif3.1; its text was not audited here. No latest-Exif/comprehensive compliance claim |

Private artifact identifier: `cingcing-exif-layout-_psml39c/cipa-exif-2024-complete.pdf`. The PDF and derived full text stay in that private temporary audit directory; neither is committed or redistributed. This report paraphrases structural facts and records section/page references, not substantial standard text. CIPA retains its standard's rights; this is not a codec-source license or permission to redistribute the PDF.

A complete artifact was obtained with system curl using certificate validation, `-q` (no user curl profile), HTTPS-only redirects, a15MiB per-artifact bound and a finite timeout. Earlier Python TLS failures, guessed direct-path404s, three Adobe TIFF6/old official Adobe URL404s and one incomplete CIPA transfer are **not** layout evidence; the partial PDF is excluded from the pin. The successful source is the official form delivery above, not a mirror/draft/search snippet. No Adobe TIFF standard was obtained or is relied upon. Hash-check the complete pinned bytes on later use: the public URL is not an immutable version-control object.

## Primary field/structure evidence

Page numbers distinguish **printed page / PDF page (one-based)**; they are not interchangeable. Every row refers to the same pinned CIPA artifact and [official entry](https://www.cipa.jp/std/documents/download_e.html?CIPA_DC-008-2024-E).

| Claim actually supported | Section/table; printed / PDF page | Consequence for the future reader |
| --- | --- | --- |
| TIFF header is8 bytes: II or MM byte order, 16-bit42, 32-bit first-IFD offset | Table1, p20 / PDF31; compressed APP1 §4.7.2.5, p101 / PDF112 | Interpret all TIFF multibyte values in the declared order. The offset field is at header byte4; first IFD is not required to start there. An immediately following IFD uses offset8 |
| JPEG Exif APP1 carries the identifier Exif followed by two zero bytes, then TIFF-structured attributes | §4.7.2.2–.5, pp100–101 / PDF111–112 | TIFF offset base is the first II/MM byte, after the six-byte identifier; it is neither JPEG start nor APP1 marker/length start |
| IFD has a16-bit entry count,12-byte entries and32-bit next-IFD offset; entry offsets are tag0..1/type2..3/count4..7/value-or-offset8..11 | §4.6.2, p27 / PDF38 | Check `2 + 12*N + 4` against remaining APP1 data before reading fields or following links |
| Count is value count, not byte count; values fitting4 bytes are inline, beginning at the first/lower-address byte of the4-byte area | §4.6.2, pp27–28 / PDF38–39 | Checked count×type-size determines storage. SHORT/count1 takes2 inline bytes; do not treat it as an out-of-line pointer or read the wrong half of a big-endian word |
| BYTE/ASCII/SHORT/LONG/RATIONAL/UNDEFINED/SLONG/SRATIONAL have widths1/1/2/4/8/1/4/8; edition also defines UTF-8 type129 | §4.6.2, pp27–28 / PDF38–39 | Our admitted types1,2,3,4,5,7,9,10 use those sizes. Type129 is a real standard feature that our current narrow profile **refuses**, not malformed solely for existing |
| Orientation is tag274/0x0112, SHORT/count1, default1; values1..8 define stored-row/column placement, others reserved | Table6 p31 / PDF42; §4.6.5.1.6 p33 / PDF44; explanatory text p36 / PDF47 | Decode one inline SHORT in IFD0, range-check before use, then physically transform pixels. Missing orientation in otherwise admitted structure uses1, not a default for malformed input |
| Exif IFD pointer0x8769 and GPS Info IFD pointer0x8825 are LONG/count1, relative to TIFF header | §§4.6.3.1.1–.2.1, pp28–29 / PDF39–40 | Their4-byte inline values are typed offsets to IFDs, not ordinary LONG image values and not pointers based on the entry address |
| Interoperability IFD pointer0xA005 is LONG/count1 in Exif IFD | §4.6.3.3.1, p29 / PDF40 | Follow only this known edge in its expected directory context, with the same checked TIFF-relative bounds |
| IFD1 may carry a thumbnail; a missing IFD1 has zero next offset; thumbnail offset/length tags0x0201/0x0202 are LONG/count1 | p19 / PDF30; thumbnail structure p26 / PDF37; Table6 p31 / PDF42; §4.7.2.4 p101 / PDF112 | The standard permits thumbnails. Our first profile refuses their references rather than decoding or treating one as the main image |

The primary text supports the existing endian/magic/entry/count/inline/typed-pointer/orientation layout decision. It does not certify our parser, validate an arbitrary MakerNote, establish ICC semantics, or make our JPEG reader a complete Exif-file validator. The standard describes additional tags, recording orders and mandatory information outside this narrow layout profile.

## Interpretation and stricter product policy

The JPEG plan's **32 IFDs, depth4,256 total entries,64 APP/COM segments,262144 aggregate metadata bytes and65533 per-segment payload** are product limits, not CIPA requirements. They are unchanged. Its admitted JPEG geometry20MP/8192, original/normalized10000000 bytes,1600-edge/600000-byte tool output,1048576 transport envelope,5000ms deadline and inclusive268435456-byte arena are also unchanged.

Duplicate orientation/tag ambiguity, conflicting placement/value, values overlapping directory/header storage, cycles/aliased directory graphs, unsupported storage types and thumbnail-reference rejection are explicit fail-closed **profile policy**. Do not label every rejected but standard-permitted feature a malformed Exif file. In particular, the standard permits IFD1 and adds UTF-8 type129; this profile does not support them. No silent repair, thumbnail fallback, latest-version claim or partial-message execution follows from this evidence.

Follow only schema-known IFD edges: IFD0→Exif/GPS and Exif→Interoperability; inspect the IFD0 next-IFD reference and reject a nonzero thumbnail route in this profile. An ordinary LONG/count1 is an inline scalar unless its known tag gives pointer semantics. Never recursively interpret MakerNote/vendor blobs or every4-byte value as an IFD. Even discarded metadata must have its entry/storage span validated before skip; no raw GPS/text/profile content reaches output, receipts or logs. A valid missing orientation uses identity; invalid type/count/value/offset fails before pixel use.

For SHORT/count1 inline values, byte offsets8–9 of the entry hold the value in the declared order. Layout-only orientation6 vectors are `II: tag 12 01, type 03 00, count 01 00 00 00, value 06 00 00 00` and `MM: tag 01 12, type 00 03, count 00 00 00 01, value 00 06 00 00`. These textual field vectors are not generated images or a claim of a complete Exif file with all mandatory metadata.

## Finite future fixture/evidence mapping — not executed

The JPEG plan's `framing.c`, `transform.c`, closed `jpeg-native-cases.mjs` and serial manual tests own the following later RED/GREEN evidence. No new fixture/test/source exists in this documentation commit.

| Future fixed fixture | Expected check/result |
| --- | --- |
| Both II/MM × orientation1..8 in an asymmetric40x24 main-frame landmark image | Exactly the16 endian/orientation combinations; match expected corner/edge colors after full decode/transform/fresh encode with fixed lossy tolerance, dimensions24x40 for5..8 and40x24 otherwise. Do not infer pixel success from a tag or boolean |
| Identity, horizontal mirror,180°,vertical mirror,transpose,90°CW,transverse,270°CW | Derive independent raw-pixel goldens from CIPA p33/PDF44 row/column semantics and p36/PDF47 explanation; do not use the transform-under-test as its oracle |
| Both endian headers; first-IFD offset8 and a valid later in-bounds offset; APP1 placed at different JPEG byte offsets | Same interpretation relative to TIFF byte-order base; reject swapped magic, unknown byte order, short header and offsets into/beyond header or segment |
| Orientation wrong type/count, value0/9, duplicate or conflicting tag, truncated entry/next offset | Fixed metadata failure, no image/publication; valid absent orientation remains identity only when the rest is admitted |
| Inline size2/4 versus out-of-line size>4; long counts/offset end beyond32-bit or APP1 limit | Read the correct endian half; check wide arithmetic/range before cast, pointer formation, allocation or skip. Large count×8 and offset0xfffffff0+length do not wrap into a valid header region |
| Correct Exif/GPS/Interop LONG/count1 pointers; wrong type/count/base/context, self/cycle/aliased directory graph | Validate every known edge; refuse unsafe graph; do not follow unknown scalar/MakerNote data as a pointer |
| IFD1 or thumbnail0x0201/0x0202 reference; UTF-8 type129 | Explicit unsupported-profile refusal, not main-image success based on a thumbnail or guessed type width |
|32/33 IFDs, depth4/5,256/257 entries and existing metadata exact/+1 limits | Parser-accounting unit-driver boundaries, separate from primary standard claims. The restricted known-edge graph may reject before these ceilings are reachable: report those ceilings as defensive/unit-tested or unreachable, never fabricate a32-IFD valid Exif success. Actual stop/FD cleanup and no partial output remain mandatory |

Coordinate-map oracle from stored(x,y), widthW,heightH:1→(x,y),2→(W-1-x,y),3→(W-1-x,H-1-y),4→(x,H-1-y),5→(y,x),6→(H-1-y,x),7→(H-1-y,W-1-x),8→(y,W-1-x). These are implementation/test deductions from the cited row/column semantics, not quoted standard algorithms or measurements. All old/new pixel buffers and oracle/native work remain under their own explicitly accounted owners; no memory-cap relaxation.

## Resolution and remaining boundaries

Resolved: a complete official primary artifact now supports the exact narrow layout claims, including both endian orders, relative offsets, entry/count/inline mechanics, orientation1..8 and typed Exif/GPS/Interop edges. No separate Adobe TIFF6 copy or secondary blog is needed to support those specific facts. The original224 libjpeg textual blobs, manifest hash, version pin, security lookup and license evidence were not replaced or downloaded again.

Unresolved/unqualified: full/current Exif compliance, semantic validation of every optional tag/vendor format, real parser/pixel behavior, mandatory JPEG entropy-patch execution, allocation/stack/runtime closure, native-corruption safety, physical cleanup/deadline behavior and provider image acceptance. Shared arena code still requires root's separate assignment/review. This evidence closes a research gap only; it introduces no new user gate, codec assignment, activation, build, model/API call or deployment.
