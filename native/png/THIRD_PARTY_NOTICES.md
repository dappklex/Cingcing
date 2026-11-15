# PNG Task1A source capsule notices

The files under vendor/ are byte-identical selected originals; no configure,
CMake, generator, upstream script or test was executed. The complete notices are
retained in [libpng LICENSE](vendor/libpng/LICENSE) and [zlib LICENSE](vendor/zlib/LICENSE).
Each original file retains its copyright header and exact origin/hash/size/license
mapping in [UPSTREAM.json](UPSTREAM.json). The selected zconf.h is the pinned
repository original, not a locally generated header. No APNG or scratch patches.

libpng 1.6.59, pnggroup/libpng commit cd952f49f95bb27154ae77dbb103032d95f6e580,
is under PNG Reference Library License version 2 with historical notices included.
zlib 1.4, madler/zlib commit 99623ef7097352da7993ba614161fd6a311e046e, uses the
zlib license; origin must not be misrepresented and notices must not be removed.
Codeload integrity is checked, not release-signature/GPG authentication.

New local config, Job, bridge, helper and manual Node artifacts are Cingcing MIT
work, not upstream generated output or an upstream endorsed implementation.
The only allocator is the separately accepted canonical native/image/arena-v1.h/.c,
whose MIT notices and provenance are unchanged. No private allocator copy exists.
Native execution and PNG decoding remain unavailable pending independent review.
