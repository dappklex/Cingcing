/* Fixed synthetic transcripts only. No image/codec/data-selected allocation. */
#include "native-image-arena.h"
#include <string.h>
#include <sys/resource.h>
#include <time.h>
#include <unistd.h>
static unsigned case_id;
static int broken;
/* Fixed scalar/ABI diagnostic scratch, never a working-data copy or heap. */
static void ch(char c) { (void)write(1, &c, 1); }
static void text(const char *s) {
  while (*s)
    ch(*s++);
}
static void number(long long n) {
  if (n < 0) {
    ch('-');
    n = -n;
  }
  unsigned long long v = (unsigned long long)n, d = 1;
  while (d <= v / 10)
    d *= 10;
  do {
    ch((char)('0' + v / d));
    v %= d;
    d /= 10;
  } while (d);
}
static void fact(int event, const long long *v, size_t n) {
  text("{\"v\":1,\"caseId\":");
  number(case_id);
  text(",\"event\":");
  number(event);
  text(",\"values\":[");
  for (size_t i = 0; i < n; i++) {
    if (i)
      ch(',');
    number(v[i]);
  }
  text("]}\n");
}
#define F(e, ...)                                                              \
  do {                                                                         \
    const long long v[] = {__VA_ARGS__};                                       \
    fact(e, v, sizeof(v) / sizeof(v[0]));                                      \
  } while (0)
static void check(int id, int yes) {
  F(3, (long long)id, (long long)!!yes);
  if (!yes)
    broken = 1;
}
static void stats(Arena *a, ArenaStats *s) { (void)arena_stats(a, s); }
static void stats_frame(const ArenaStats *s) {
  F(2, (long long)s->mapped_bytes, (long long)s->live_blocks,
    (long long)s->live_requested_bytes, (long long)s->live_span_bytes,
    (long long)s->free_span_bytes, (long long)s->peak_live_span_bytes,
    (long long)s->allocation_attempts, (long long)s->denied_attempts);
}
static ArenaCode get(Arena *a, int site, size_t count, size_t size,
                     size_t align, void **p, int zero) {
  ArenaStats before = {0}, after = {0};
  stats(a, &before);
  ArenaCode c = zero ? arena_calloc(a, count, size, align, p)
                     : arena_alloc(a, count, size, align, p);
  stats(a, &after);
  long long n =
      (count && size <= SIZE_MAX / count && count * size <= ARENA_BYTES)
          ? (long long)(count * size)
          : -1;
  F(1, (long long)site, (long long)after.allocation_attempts, (long long)c, n,
    (long long)(c == ARENA_OK ? after.live_span_bytes - before.live_span_bytes
                              : 0),
    (long long)after.live_span_bytes, (long long)after.peak_live_span_bytes);
  return c;
}
static ArenaCode resize(Arena *a, int site, void **old, size_t size,
                        size_t old_span) {
  void *fresh = NULL;
  ArenaStats s = {0}, before = {0};
  stats(a, &before);
  ArenaCode c = arena_realloc(a, *old, 1, size, 64, &fresh);
  stats(a, &s);
  F(1, (long long)site, (long long)s.allocation_attempts, (long long)c,
    (long long)size,
    (c == ARENA_OK ? (long long)s.live_span_bytes -
                         (long long)before.live_span_bytes + (long long)old_span
                   : 0LL),
    (long long)s.live_span_bytes, (long long)s.peak_live_span_bytes);
  if (c == ARENA_OK)
    *old = fresh;
  return c;
}
static int all_bytes(const void *p, size_t n, unsigned char value) {
  const unsigned char *b = p;
  for (size_t i = 0; i < n; i++)
    if (b[i] != value)
      return 0;
  return 1;
}
static int input(void *p, size_t n) {
  size_t done = 0;
  while (done < n) {
    ssize_t got = read(3, (unsigned char *)p + done, n - done);
    if (got <= 0)
      return 0;
    done += (size_t)got;
  }
  return 1;
}
static int output(const void *p, size_t n) {
  size_t done = 0;
  while (done < n) {
    ssize_t got = write(4, (const unsigned char *)p + done, n - done);
    if (got <= 0)
      return 0;
    done += (size_t)got;
  }
  return 1;
}
static unsigned parse(const char *s) {
  unsigned n = 0, k = 0;
  while (*s) {
    if (++k > 3 || *s < '0' || *s > '9')
      return 0;
    n = n * 10 + (unsigned)(*s++ - '0');
  }
  return n;
}
#define TAKE(ptr, site, count, size, align, zero)                              \
  do {                                                                         \
    c = get(a, site, count, size, align, &ptr, zero);                          \
    if (c == ARENA_INJECTED_FAILURE) {                                         \
      code = c;                                                                \
      goto done;                                                               \
    }                                                                          \
    if (c != ARENA_OK) {                                                       \
      check(10, 0);                                                            \
      code = c;                                                                \
      goto done;                                                               \
    }                                                                          \
  } while (0)
int main(int argc, char **argv) {
  if (argc != 3)
    return 64;
  unsigned mode = parse(argv[1]);
  case_id = parse(argv[2]);
  if (!mode || mode > 18 || !case_id || case_id > 128)
    return 64;
  struct rlimit cpu = {5, 5}, core = {0, 0}, readback = {0};
  int policy = setrlimit(RLIMIT_CPU, &cpu) == 0 &&
               getrlimit(RLIMIT_CPU, &readback) == 0 &&
               readback.rlim_cur == 5 && readback.rlim_max == 5 &&
               setrlimit(RLIMIT_CORE, &core) == 0;
  check(1, policy);
  if (!policy) {
    F(5, (long long)ARENA_UNAVAILABLE, 0LL, 0LL);
    return 1;
  }
  Arena *a = NULL;
  ArenaCode code = arena_open(&a), c = ARENA_OK;
  if (code) {
    F(5, (long long)code, 0LL, 0LL);
    (void)close(3);
    (void)close(4);
    return 0;
  }
  /* Fixed pointer/scalar ABI handles only; allocator tables/counters live in a.
   */
  void *p1 = NULL, *p2 = NULL, *p3 = NULL, *p4 = NULL, *p5 = NULL, *p6 = NULL,
       *p7 = NULL, *p8 = NULL;
  ArenaStats s = {0}, before = {0};
  uint32_t sum = 0;
  size_t out_bytes = 0;
  if (mode == 1) {
    TAKE(p1, 1, 1, 268435264, 64, 0);
    ((unsigned char *)p1)[0] = 7;
    ((unsigned char *)p1)[268435263] = 9;
    check(9, ((unsigned char *)p1)[0] == 7 &&
                 ((unsigned char *)p1)[268435263] == 9);
  } else if (mode == 2) {
    c = get(a, 1, 1, 268435265, 64, &p1, 0);
    if (c == ARENA_INJECTED_FAILURE) {
      code = c;
      goto done;
    }
    check(6, c == ARENA_EXHAUSTED && p1 == NULL);
    c = get(a, 2, 1, 268435456, 64, &p2, 0);
    if (c == ARENA_INJECTED_FAILURE) {
      code = c;
      goto done;
    }
    check(6, c == ARENA_EXHAUSTED && p2 == NULL);
    code = ARENA_EXHAUSTED;
  } else if (mode == 3) {
    for (size_t align = 1, site = 1; align <= 64; align *= 2, site++) {
      TAKE(p1, (int)site, 1, 1, align, 0);
      check(2, ((uintptr_t)p1 % align) == 0);
      (void)arena_free(a, p1);
      p1 = NULL;
    }
    check(2, arena_alloc(a, 1, 1, 0, &p1) == ARENA_BAD_ALIGNMENT &&
                 arena_alloc(a, 1, 1, 3, &p1) == ARENA_BAD_ALIGNMENT &&
                 arena_alloc(a, 1, 1, 128, &p1) == ARENA_BAD_ALIGNMENT);
    code = ARENA_BAD_ALIGNMENT;
  } else if (mode == 4) {
    check(8, arena_alloc(a, SIZE_MAX, 2, 64, &p1) == ARENA_SIZE_OVERFLOW &&
                 arena_alloc(a, 1, SIZE_MAX, 64, &p1) == ARENA_SIZE_OVERFLOW &&
                 arena_alloc(a, 0, 1, 64, &p1) == ARENA_INVALID_SIZE &&
                 arena_alloc(a, 1, 0, 64, &p1) == ARENA_INVALID_SIZE);
    code = ARENA_SIZE_OVERFLOW;
  } else if (mode == 5) {
    TAKE(p1, 1, 1, 67108864, 64, 0);
    TAKE(p2, 2, 1, 67108864, 64, 0);
    TAKE(p3, 3, 1, 67108864, 64, 0);
    TAKE(p4, 4, 1, 67108480, 64, 0);
    (void)arena_free(a, p2);
    p2 = NULL;
    (void)arena_free(a, p4);
    p4 = NULL;
    stats(a, &s);
    check(6, s.free_span_bytes == 134217472);
    c = get(a, 5, 1, 104857600, 64, &p2, 0);
    if (c == ARENA_INJECTED_FAILURE) {
      code = c;
      goto done;
    }
    check(6, c == ARENA_EXHAUSTED && p2 == NULL);
    (void)arena_free(a, p3);
    p3 = NULL;
    TAKE(p2, 6, 1, 104857600, 64, 0);
    code = ARENA_EXHAUSTED;
  } else if (mode == 6) {
    TAKE(p1, 1, 1, 104857600, 64, 0);
    memset(p1, 0x5a, 104857600);
    stats(a, &before);
    c = resize(a, 2, &p1, 188743680, 104857664);
    check(3, all_bytes(p1, 104857600, 0x5a));
    if (c == ARENA_INJECTED_FAILURE) {
      code = c;
      goto done;
    }
    stats(a, &s);
    check(6, c == ARENA_EXHAUSTED &&
                 s.live_span_bytes == before.live_span_bytes &&
                 s.live_requested_bytes == before.live_requested_bytes);
    (void)arena_free(a, p1);
    p1 = NULL;
    TAKE(p1, 3, 1, 188743680, 64, 0);
    code = ARENA_EXHAUSTED;
  } else if (mode == 7) {
    TAKE(p1, 1, 1, 8388608, 64, 0);
    memset(p1, 0x31, 8388608);
    c = resize(a, 2, &p1, 16777216, 8388672);
    if (c == ARENA_INJECTED_FAILURE) {
      check(3, all_bytes(p1, 8388608, 0x31));
      code = c;
      goto done;
    }
    check(3, c == ARENA_OK && all_bytes(p1, 8388608, 0x31));
    stats(a, &s);
    check(11, s.peak_live_span_bytes == 25165952);
    before = s;
    check(11, resize(a, 2, &p1, 4194304, 16777280) == ARENA_OK);
    stats(a, &s);
    check(11, s.live_span_bytes == before.live_span_bytes);
    (void)arena_free(a, p1);
    p1 = NULL;
    c = resize(a, 3, &p1, 32768, 0);
    if (c == ARENA_INJECTED_FAILURE) {
      code = c;
      goto done;
    }
    check(9, c == ARENA_OK);
    check(8, resize(a, 3, &p1, 0, 32832) == ARENA_INVALID_SIZE);
    code = ARENA_INVALID_SIZE;
  } else if (mode == 8) {
    TAKE(p1, 1, 32, 16, 16, 1);
    check(4, all_bytes(p1, 512, 0));
    TAKE(p2, 2, 1, 4096, 64, 0);
    TAKE(p3, 3, 1, 8192, 64, 0);
    TAKE(p4, 4, 1, 4096, 64, 0);
    uintptr_t address = (uintptr_t)p2;
    (void)arena_free(a, p3);
    p3 = NULL;
    (void)arena_free(a, p2);
    p2 = NULL;
    TAKE(p2, 5, 1, 12288, 64, 0);
    check(5, (uintptr_t)p2 == address);
  } else if (mode >= 9 && mode <= 11) {
    TAKE(p1, 1, 1, 64, 64, 0);
    check(12, arena_free(a, NULL) == ARENA_OK);
    if (mode == 9)
      c = arena_free(a, (unsigned char *)p1 + 1);
    if (mode == 10)
      c = arena_free(a, (void *)((uintptr_t)a + ARENA_BYTES + 64));
    if (mode == 11) {
      (void)arena_free(a, p1);
      c = arena_free(a, p1);
      p1 = NULL;
    }
    check(12,
          c == ARENA_CORRUPT && arena_alloc(a, 1, 1, 64, &p2) == ARENA_CORRUPT);
    code = ARENA_CORRUPT;
  } else if (mode == 12) {
    TAKE(p1, 1, 1, 64, 64, 0);
    code = ARENA_LEAK;
  } else if (mode == 13) {
    TAKE(p1, 1, 1, 32768, 64, 0);
    check(9, input(p1, 32768));
    TAKE(p2, 2, 64, 16, 16, 1);
    check(4, all_bytes(p2, 1024, 0));
    TAKE(p3, 3, 1, 8192, 64, 0);
    memset(p3, 0x33, 8192);
    TAKE(p4, 4, 1, 65536, 64, 0);
    TAKE(p5, 5, 1, 65536, 64, 0);
    c = resize(a, 6, &p3, 16384, 8256);
    check(3, all_bytes(p3, 8192, 0x33));
    if (c == ARENA_INJECTED_FAILURE) {
      code = c;
      goto done;
    }
    check(9, c == ARENA_OK);
    TAKE(p7, 7, 1, 16384, 64, 0);
    TAKE(p8, 8, 1, 32768, 64, 0);
    memcpy(p8, p1, 32768);
    for (size_t i = 0; i < 32768; i++)
      sum += ((unsigned char *)p8)[i];
    check(9, sum == 4177920);
    check(9, output(p8, 32768));
    out_bytes = 32768;
  } else if (mode == 14) {
    check(10, 0);
    code = ARENA_CORRUPT;
  } /* Must be map-failure binary. */
  else if (mode == 15) {
    code = ARENA_OK;
  } else if (mode == 16) {
    TAKE(p1, 1, 1, 64, 64, 0);
    F(6, 1LL);
    struct timespec wait = {6, 0};
    (void)nanosleep(&wait, NULL);
  } else if (mode == 17) {
    TAKE(p1, 1, 1, 65536, 64, 0);
    memset(p1, 1, 65536);
    (void)output(p1, 65536);
    (void)output(p1, 1);
    out_bytes = 65537;
  } else if (mode == 18) {
    F(99, 0LL);
  }
done:
  if (code != ARENA_CORRUPT && code != ARENA_LEAK) {
    (void)arena_free(a, p2);
    (void)arena_free(a, p5);
    (void)arena_free(a, p1);
    (void)arena_free(a, p7);
    (void)arena_free(a, p4);
    (void)arena_free(a, p3);
    (void)arena_free(a, p6);
    (void)arena_free(a, p8);
  }
  c = arena_stats(a, &s);
  stats_frame(&s);
  ArenaCode logical = c == ARENA_CORRUPT ? ARENA_CORRUPT
                      : s.live_blocks    ? ARENA_LEAK
                                         : ARENA_OK;
  ArenaCode closed = arena_close(&a, &s);
  F(4, (long long)logical, (long long)s.live_blocks,
    (long long)s.live_requested_bytes, (long long)closed);
  if (a) {
    void *refused = NULL;
    check(7, arena_alloc(a, 1, 1, 64, &refused) == ARENA_SEALED &&
                 refused == NULL);
  }
  if (broken)
    code = ARENA_CORRUPT;
  if (closed != ARENA_OK &&
      (code == ARENA_OK || closed == ARENA_CLEANUP_UNCONFIRMED))
    code = closed;
  (void)close(3);
  (void)close(4);
  F(5, (long long)code, (long long)out_bytes, (long long)sum);
  return broken ? 2 : 0;
}
