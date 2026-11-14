#ifndef NATIVE_IMAGE_ARENA_H
#define NATIVE_IMAGE_ARENA_H
#include <stddef.h>
#include <stdint.h>
#define ARENA_BYTES UINT64_C(268435456)
#define ARENA_PREFIX UINT64_C(128)
#define ARENA_BLOCK UINT64_C(64)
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
