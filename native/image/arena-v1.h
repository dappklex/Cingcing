/* Derived from Cingcing commit454d55ecd6ead2de273775980cf044eca0e363fa.
 * Canonical shared arena v1; not codec closure or a corruption sandbox.
 * Original source SHA256: a51c4debd0df06365d69c5c2178df320e78a5eb1c90202083e317d5d4a8213a0
 *
 * MIT License
 *
 * Copyright (c) 2026 Cingcing contributors
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
#ifndef NATIVE_IMAGE_ARENA_V1_H
#define NATIVE_IMAGE_ARENA_V1_H
#include <stddef.h>
#include <stdint.h>
#define ARENA_BYTES UINT64_C(268435456)
#define ARENA_PREFIX UINT64_C(128)
#define ARENA_BLOCK UINT64_C(64)
#if defined(ARENA_ATTEMPT_LIMIT) || defined(ARENA_LIVE_BLOCK_LIMIT)
#error Arena limits cannot be overridden
#endif
#define ARENA_ATTEMPT_LIMIT UINT64_C(4096)
#define ARENA_LIVE_BLOCK_LIMIT UINT64_C(1024)
typedef struct Arena Arena;
typedef enum {
  ARENA_OK,
  ARENA_UNAVAILABLE,
  ARENA_INVALID_SIZE,
  ARENA_BAD_ALIGNMENT,
  ARENA_SIZE_OVERFLOW,
  ARENA_EXHAUSTED,
  ARENA_SEALED,
  ARENA_CORRUPT,
  ARENA_LEAK,
  ARENA_CLEANUP_UNCONFIRMED,
  ARENA_INJECTED_FAILURE
} ArenaCode;
typedef struct {
  uint64_t mapped_bytes, live_blocks, live_requested_bytes;
  uint64_t live_span_bytes, free_span_bytes, peak_live_span_bytes;
  uint64_t allocation_attempts, denied_attempts;
} ArenaStats;
ArenaCode arena_open(Arena **out);
ArenaCode arena_alloc(Arena *, size_t, size_t, size_t, void **);
ArenaCode arena_calloc(Arena *, size_t, size_t, size_t, void **);
ArenaCode arena_realloc(Arena *, void *, size_t, size_t, size_t, void **);
ArenaCode arena_free(Arena *, void *);
ArenaCode arena_stats(const Arena *, ArenaStats *);
ArenaCode arena_close(Arena **, ArenaStats *);
#endif
