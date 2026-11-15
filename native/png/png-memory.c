/* Cingcing MIT. Local bridge; selected vendor originals are unmodified. */
#include "png-job.h"
#include <setjmp.h>
#include <unistd.h>

/* Fixed failure, no string formatting/allocator/stdio. No fallback on ANY call. */
void *cingcing_png_forbidden_malloc(size_t n) { (void)n; _exit(70); }
void cingcing_png_forbidden_free(void *p) { (void)p; _exit(70); }
static PngCode latch(PngJob *j, PngCode code) {
  if (j->error == PNG_OK) j->error = code;
  return j->error;
}
/* Contexts originate only in the trusted open/_2 constructors, not wire data.
 * Unknown opaque pointers are not a public input surface. Free payload pointers
 * are compared against the exact live ledger BEFORE allocator mutation. */
static PngJob *context(void *p) {
  PngJob *j = p;
  if (j == NULL || j->self != j || j->arena == NULL) _exit(70);
  return j;
}
static PngCode arena_error(ArenaCode c) {
  if (c == ARENA_CORRUPT) return PNG_ALLOCATOR_CORRUPT;
  if (c == ARENA_CLEANUP_UNCONFIRMED) return PNG_CLEANUP_UNCONFIRMED;
  return PNG_ARENA_LIMIT;
}
static void *allocate(PngJob *j, size_t count, size_t size) {
  void *p = NULL;
  size_t slot;
  ArenaCode c;
  if (j->error != PNG_OK || j->destroying) return NULL;
  if (count == 0 || size == 0) { latch(j, PNG_ZERO_ALLOCATION); return NULL; }
  if (count > SIZE_MAX / size) { latch(j, PNG_ARENA_LIMIT); return NULL; }
  for (slot=0; slot<PNG_JOB_LEDGER_CAP; ++slot)
    if (j->allocations[slot].pointer == NULL) break;
  if (slot == PNG_JOB_LEDGER_CAP) { latch(j, PNG_ARENA_LIMIT); return NULL; }
  ++j->allocation_calls;
  c = arena_calloc(j->arena, count, size, 64, &p);
  if (c != ARENA_OK) { latch(j, arena_error(c)); return NULL; }
  j->allocations[slot].pointer = p;
  j->allocations[slot].bytes = count * size;
  ++j->live_allocations;
  return p;
}
static void release(PngJob *j, void *p) {
  size_t slot;
  ArenaCode c;
  if (p == NULL) return;
  for (slot=0; slot<PNG_JOB_LEDGER_CAP; ++slot)
    if (j->allocations[slot].pointer == p) break;
  if (slot == PNG_JOB_LEDGER_CAP) { latch(j, PNG_ALLOCATOR_CORRUPT); return; }
  ++j->free_calls;
  c = arena_free(j->arena, p);
  if (c != ARENA_OK) { latch(j, arena_error(c)); return; }
  j->allocations[slot].pointer = NULL;
  j->allocations[slot].bytes = 0;
  --j->live_allocations;
}
void *png_job_zalloc(void *p, unsigned int count, unsigned int size) {
  return allocate(context(p), count, size);
}
void png_job_zfree(void *p, void *memory) {
  if (memory != NULL) release(context(p), memory);
}
void *PNGCBAPI png_job_malloc(png_structp p, png_alloc_size_t size) {
  PngJob *j = context(png_get_mem_ptr(p));
  if (size > SIZE_MAX) { latch(j, PNG_ARENA_LIMIT); return NULL; }
  return allocate(j, 1, (size_t)size);
}
void PNGCBAPI png_job_free(png_structp p, png_voidp memory) {
  if (memory != NULL) release(context(png_get_mem_ptr(p)), memory);
}
void PNGCBAPI png_job_fatal(png_structp p, png_const_charp unused) {
  PngJob *j = context(png_get_error_ptr(p));
  (void)unused;
  latch(j, PNG_CODEC_FAILED);
  /* Cleanup callbacks never longjmp; an unexpected destructor fatal stops the
   * owned process with fixed failure instead of jumping through stale state. */
  if (j->destroying) _exit(70);
  png_longjmp(p, 1);
}
void PNGCBAPI png_job_warning(png_structp p, png_const_charp unused) {
  (void)unused;
  latch(context(png_get_error_ptr(p)), PNG_CODEC_FAILED);
}
PngCode png_job_open(Arena *arena, PngJob **out) {
  void *raw = NULL;
  ArenaCode c;
  PngJob *j;
  if (out == NULL) return PNG_CODEC_FAILED;
  *out = NULL;
  if (arena == NULL) return PNG_CODEC_FAILED;
  c = arena_calloc(arena, 1, sizeof(PngJob), 64, &raw);
  if (c != ARENA_OK) return arena_error(c);
  j = raw; j->arena = arena; j->self = j; j->stage = PNG_STAGE_BOOTSTRAP;
  /* z_stream always has both callbacks before any possible initialization. */
  j->stream.zalloc = png_job_zalloc;
  j->stream.zfree = png_job_zfree;
  j->stream.opaque = j;
  *out = j;
  return PNG_OK;
}
PngCode png_job_init_callbacks(PngJob *job) {
  PngJob *j = context(job);
  if (j->reader != NULL || j->writer != NULL || j->error != PNG_OK)
    return latch(j, PNG_CODEC_FAILED);
  j->reader = png_create_read_struct_2(PNG_LIBPNG_VER_STRING, j,
      png_job_fatal, png_job_warning, j, png_job_malloc, png_job_free);
  if (j->reader == NULL) return latch(j, PNG_CODEC_FAILED);
  /* setjmp controlling expressions are used directly. All mutable cleanup
   * handles live in Job, not indeterminate automatic variables across jumps. */
  if (png_set_longjmp_fn(j->reader, longjmp, sizeof(jmp_buf)) == NULL)
    return latch(j, PNG_ARENA_LIMIT);
  if (setjmp(png_jmpbuf(j->reader))) return j->error;
  j->read_info = png_create_info_struct(j->reader);
  if (j->read_info == NULL || j->error != PNG_OK) return latch(j, PNG_CODEC_FAILED);
  j->writer = png_create_write_struct_2(PNG_LIBPNG_VER_STRING, j,
      png_job_fatal, png_job_warning, j, png_job_malloc, png_job_free);
  if (j->writer == NULL) return latch(j, PNG_CODEC_FAILED);
  if (png_set_longjmp_fn(j->writer, longjmp, sizeof(jmp_buf)) == NULL)
    return latch(j, PNG_ARENA_LIMIT);
  if (setjmp(png_jmpbuf(j->writer))) return j->error;
  j->write_info = png_create_info_struct(j->writer);
  if (j->write_info == NULL) latch(j, PNG_CODEC_FAILED);
  /* No stream initialization, data I/O, row decoding or encoding in Task1A. */
  return j->error;
}
PngCode png_job_destroy(PngJob **inout) {
  PngJob *j;
  PngCode result;
  ArenaCode c;
  if (inout == NULL || *inout == NULL) return PNG_CODEC_FAILED;
  j = context(*inout); j->destroying = 1; j->stage = PNG_STAGE_DESTROY;
  if (j->stream_initialized == 1) {
    if (inflateEnd(&j->stream) != Z_OK) latch(j, PNG_CODEC_FAILED);
    j->stream_initialized = 0;
  } else if (j->stream_initialized == 2) {
    if (deflateEnd(&j->stream) != Z_OK) latch(j, PNG_CODEC_FAILED);
    j->stream_initialized = 0;
  } else if (j->stream_initialized != 0) latch(j, PNG_CLEANUP_UNCONFIRMED);
  if (j->reader != NULL) png_destroy_read_struct(&j->reader, &j->read_info, NULL);
  if (j->writer != NULL) png_destroy_write_struct(&j->writer, &j->write_info);
  /* Never erase unknown ledger entries or claim cleanup from destructor return. */
  if (j->live_allocations != 0 || j->stream_initialized != 0)
    return latch(j, PNG_CLEANUP_UNCONFIRMED);
  result = j->error;
  c = arena_free(j->arena, j);
  if (c != ARENA_OK) return latch(j, arena_error(c));
  *inout = NULL;
  return result;
}
