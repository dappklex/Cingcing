/* Derived from Cingcing commit454d55ecd6ead2de273775980cf044eca0e363fa.
 * Canonical shared arena v1; not codec closure or a corruption sandbox.
 * Original source SHA256: 28335b2dfb7761a16929febae6cb51549f2bc6e76898ebaf721ca0789e3fa112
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
/* Manual synthetic allocator only, not codec closure or a corruption sandbox.
 */
#include "arena-v1.h"
#include <string.h>
#include <sys/mman.h>
#include <unistd.h>
#ifndef ARENA_TEST
#define ARENA_TEST 0
#endif
#ifndef ARENA_FAIL_ALLOCATION
#define ARENA_FAIL_ALLOCATION 0
#endif
#ifndef ARENA_FAIL_MAP
#define ARENA_FAIL_MAP 0
#endif
#ifndef ARENA_FAIL_UNMAP
#define ARENA_FAIL_UNMAP 0
#endif
#if !ARENA_TEST && (ARENA_FAIL_ALLOCATION || ARENA_FAIL_MAP || ARENA_FAIL_UNMAP)
#error Injection is test-only
#endif
#define MAGIC UINT64_C(0x6172656e61303031)
#define BLOCK_MAGIC UINT64_C(0x626c6f636b303031)
#define SEALED 1U
#define POISON 2U
struct __attribute__((aligned(64))) Arena {
  uint64_t magic, flags;
  ArenaStats stats;
  unsigned char reserved[48];
};
typedef struct __attribute__((aligned(64))) {
  uint64_t magic, span, requested, live, alignment;
  unsigned char reserved[24];
} Block;
_Static_assert(sizeof(Arena) == 128 && _Alignof(Arena) == 64, "arena layout");
_Static_assert(sizeof(Block) == 64 && _Alignof(Block) == 64, "block layout");
_Static_assert(sizeof(ArenaStats) == 64, "stats layout");
static Block *block(Arena *a, uint64_t off) {
  return (Block *)((unsigned char *)a + off);
}
static ArenaCode poison(Arena *a) {
  a->flags |= POISON;
  return ARENA_CORRUPT;
}
/* Validate the full physical partition before trusting any block-derived
 * offset. Caller owns an actual live Arena; C pointer forgery is not a security
 * boundary. */
static ArenaCode inspect(const Arena *a) {
  if (!a || a->magic != MAGIC || (a->flags & ~UINT64_C(3)))
    return ARENA_CORRUPT;
  uint64_t off = 128, live = 0, req = 0, used = 0, free_bytes = 0;
  while (off < ARENA_BYTES) {
    if (off > ARENA_BYTES - 64 || (off & 63))
      return ARENA_CORRUPT;
    const Block *b = (const Block *)((const unsigned char *)a + off);
    if (b->magic != BLOCK_MAGIC || b->span < 64 || (b->span & 63) ||
        b->span > ARENA_BYTES - off || b->live > 1)
      return ARENA_CORRUPT;
    if (b->live) {
      if (!b->requested || b->span < 128 || b->requested > b->span - 64 ||
          !b->alignment || b->alignment > 64 ||
          (b->alignment & (b->alignment - 1)))
        return ARENA_CORRUPT;
      live++;
      req += b->requested;
      used += b->span;
    } else {
      if (b->requested || b->alignment)
        return ARENA_CORRUPT;
      free_bytes += b->span;
    }
    off +=
        b->span; /* Strictly advances within the fixed region; cannot cycle. */
  }
  const ArenaStats *s = &a->stats;
  if (off != ARENA_BYTES || s->mapped_bytes != ARENA_BYTES ||
      live > ARENA_LIVE_BLOCK_LIMIT || live != s->live_blocks ||
      req != s->live_requested_bytes ||
      used != s->live_span_bytes || free_bytes != s->free_span_bytes ||
      128 + used + free_bytes != ARENA_BYTES ||
      s->peak_live_span_bytes < used ||
      s->peak_live_span_bytes > ARENA_BYTES - 128 ||
      s->allocation_attempts > ARENA_ATTEMPT_LIMIT ||
      s->denied_attempts > s->allocation_attempts)
    return ARENA_CORRUPT;
  return ARENA_OK;
}
static ArenaCode active(Arena *a) {
  if (!a)
    return ARENA_UNAVAILABLE;
  if (inspect(a) != ARENA_OK)
    return poison(a);
  if (a->flags & POISON)
    return ARENA_CORRUPT;
  return a->flags & SEALED ? ARENA_SEALED : ARENA_OK;
}
static void init_block(Block *b, uint64_t span) {
  memset(b, 0, sizeof(*b));
  b->magic = BLOCK_MAGIC;
  b->span = span;
}
ArenaCode arena_open(Arena **out) {
  if (!out)
    return ARENA_UNAVAILABLE;
  *out = NULL;
#if ARENA_TEST && ARENA_FAIL_MAP
  return ARENA_UNAVAILABLE;
#else
  void *p = mmap(NULL, (size_t)ARENA_BYTES, PROT_READ | PROT_WRITE,
                 MAP_PRIVATE | MAP_ANON, -1, 0);
  if (p == MAP_FAILED)
    return ARENA_UNAVAILABLE;
  if ((uintptr_t)p & 63) {
    if (munmap(p, (size_t)ARENA_BYTES))
      _exit(70);
    return ARENA_UNAVAILABLE;
  }
  Arena *a = p;
  memset(a, 0, sizeof(*a));
  a->magic = MAGIC;
  a->stats.mapped_bytes = ARENA_BYTES;
  a->stats.free_span_bytes = ARENA_BYTES - 128;
  init_block(block(a, 128), ARENA_BYTES - 128);
  *out = a;
  return ARENA_OK;
#endif
}
static ArenaCode request(size_t count, size_t size, size_t align,
                         size_t *payload, size_t *span) {
  if (!align || align > 64 || (align & (align - 1)))
    return ARENA_BAD_ALIGNMENT;
  if (!count || !size)
    return ARENA_INVALID_SIZE;
  if (count > SIZE_MAX / size)
    return ARENA_SIZE_OVERFLOW;
  size_t n = count * size;
  if (n > SIZE_MAX - 63)
    return ARENA_SIZE_OVERFLOW;
  size_t rounded = (n + 63) & ~(size_t)63;
  if (rounded > SIZE_MAX - 64)
    return ARENA_SIZE_OVERFLOW;
  *payload = n;
  *span = rounded + 64;
  return ARENA_OK;
}
ArenaCode arena_alloc(Arena *a, size_t count, size_t size, size_t align,
                      void **out) {
  if (!out)
    return ARENA_INVALID_SIZE;
  *out = NULL;
  ArenaCode code = active(a);
  if (code)
    return code;
  size_t n = 0, need = 0;
  code = request(count, size, align, &n, &need);
  if (code)
    return code;
  if (a->stats.allocation_attempts >= ARENA_ATTEMPT_LIMIT)
    return ARENA_EXHAUSTED;
  a->stats.allocation_attempts++;
#if ARENA_TEST && ARENA_FAIL_ALLOCATION
  if (a->stats.allocation_attempts == ARENA_FAIL_ALLOCATION) {
    a->stats.denied_attempts++;
    return ARENA_INJECTED_FAILURE;
  }
#endif
  if (a->stats.live_blocks >= ARENA_LIVE_BLOCK_LIMIT) {
    a->stats.denied_attempts++;
    return ARENA_EXHAUSTED;
  }
  for (uint64_t off = 128; off < ARENA_BYTES;) {
    Block *b = block(a, off);
    if (!b->live && b->span >= need) {
      uint64_t used = (b->span - need >= 128) ? need : b->span;
      if (used < b->span)
        init_block(block(a, off + used), b->span - used);
      b->span = used;
      b->requested = n;
      b->live = 1;
      b->alignment = align;
      a->stats.live_blocks++;
      a->stats.live_requested_bytes += n;
      a->stats.live_span_bytes += used;
      a->stats.free_span_bytes -= used;
      if (a->stats.live_span_bytes > a->stats.peak_live_span_bytes)
        a->stats.peak_live_span_bytes = a->stats.live_span_bytes;
      *out = (unsigned char *)b + 64;
      return ARENA_OK;
    }
    off += b->span;
  }
  a->stats.denied_attempts++;
  return ARENA_EXHAUSTED;
}
ArenaCode arena_calloc(Arena *a, size_t count, size_t size, size_t align,
                       void **out) {
  ArenaCode code = arena_alloc(a, count, size, align, out);
  if (!code)
    memset(*out, 0, count * size);
  return code;
}
/* Range check integer addresses, then match an actual payload boundary. Never
 * dereference ptr-64 on a caller's foreign/interior pointer. */
static Block *find(Arena *a, void *ptr, uint64_t *found, uint64_t *previous) {
  uintptr_t base = (uintptr_t)a, p = (uintptr_t)ptr;
  if (p < base || p - base < 192 || p - base >= ARENA_BYTES)
    return NULL;
  uint64_t prev = 0;
  for (uint64_t off = 128; off < ARENA_BYTES;) {
    Block *b = block(a, off);
    if (p - base == off + 64) {
      if (!b->live)
        return NULL;
      *found = off;
      *previous = prev;
      return b;
    }
    prev = off;
    off += b->span;
  }
  return NULL;
}
ArenaCode arena_free(Arena *a, void *ptr) {
  if (!ptr)
    return ARENA_OK;
  ArenaCode code = active(a);
  if (code)
    return code;
  uint64_t off = 0, prev = 0;
  Block *b = find(a, ptr, &off, &prev);
  if (!b)
    return poison(a);
  a->stats.live_blocks--;
  a->stats.live_requested_bytes -= b->requested;
  a->stats.live_span_bytes -= b->span;
  a->stats.free_span_bytes += b->span;
  b->requested = 0;
  b->live = 0;
  b->alignment = 0;
  if (off + b->span < ARENA_BYTES) {
    Block *next = block(a, off + b->span);
    if (!next->live)
      b->span += next->span;
  }
  if (prev) {
    Block *before = block(a, prev);
    if (!before->live)
      before->span += b->span;
  }
  return ARENA_OK;
}
ArenaCode arena_realloc(Arena *a, void *old, size_t count, size_t size,
                        size_t align, void **out) {
  if (!out)
    return ARENA_INVALID_SIZE;
  *out = NULL;
  if (!old)
    return arena_alloc(a, count, size, align, out);
  ArenaCode code = active(a);
  if (code)
    return code;
  uint64_t off = 0, prev = 0;
  Block *b = find(a, old, &off, &prev);
  if (!b)
    return poison(a);
  size_t n = 0, span = 0;
  code = request(count, size, align, &n, &span);
  if (code)
    return code;
  size_t old_size = (size_t)b->requested;
  if (n <= old_size) {
    a->stats.live_requested_bytes -= old_size - n;
    b->requested = n;
    b->alignment = align;
    *out = old;
    return ARENA_OK;
  }
  void *fresh = NULL;
  code = arena_alloc(a, count, size, align, &fresh);
  if (code)
    return code;
  memmove(fresh, old, old_size);
  code = arena_free(a, old);
  if (code)
    return code;
  *out = fresh;
  return ARENA_OK;
}
ArenaCode arena_stats(const Arena *a, ArenaStats *out) {
  if (!out)
    return ARENA_INVALID_SIZE;
  memset(out, 0, sizeof(*out));
  if (!a)
    return ARENA_UNAVAILABLE;
  *out = a->stats;
  return inspect(a) != ARENA_OK || (a->flags & POISON) ? ARENA_CORRUPT
                                                       : ARENA_OK;
}
ArenaCode arena_close(Arena **inout, ArenaStats *final) {
  if (!inout || !*inout || !final)
    return ARENA_UNAVAILABLE;
  Arena *a = *inout;
  ArenaCode logical = arena_stats(a, final);
  if (logical == ARENA_OK && final->live_blocks)
    logical = ARENA_LEAK;
  a->flags |= SEALED;
#if ARENA_TEST && ARENA_FAIL_UNMAP
  return ARENA_CLEANUP_UNCONFIRMED;
#else
  if (munmap(a, (size_t)ARENA_BYTES))
    return ARENA_CLEANUP_UNCONFIRMED;
  *inout = NULL;
  return logical;
#endif
}
