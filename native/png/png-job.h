/* Cingcing Task1A callback capsule. MIT; no decoder or public service API. */
#ifndef CINGCING_PNG_JOB_H
#define CINGCING_PNG_JOB_H
#include "arena-v1.h"
#include "png.h"
#include "zlib.h"
#include <stdint.h>
#include <pthread.h>
#if PNG_LIBPNG_VER != 10659 || ZLIB_VERNUM != 0x1400 || PNG_ZLIB_VERNUM != 0x1400
#error Pinned PNG/zlib versions required
#endif
#if !defined(Z_SOLO) || !defined(PNG_USER_MEM_SUPPORTED) || !defined(PNG_SETJMP_SUPPORTED)
#error Explicit allocation and jump callbacks required
#endif
#define PNG_JOB_LEDGER_CAP 1024u
#define PNG_JOB_STACK_BYTES UINT64_C(8388608)
typedef enum {
  PNG_STAGE_BOOTSTRAP=1, PNG_STAGE_READ_INPUT, PNG_STAGE_FRAME_SCAN,
  PNG_STAGE_IDAT_CHECK, PNG_STAGE_DECODE, PNG_STAGE_ENCODE,
  PNG_STAGE_OUTPUT_CHECK, PNG_STAGE_WRITE_OUTPUT, PNG_STAGE_DESTROY, PNG_STAGE_CLOSE
} PngStage;
typedef enum {
  PNG_OK, PNG_UNSUPPORTED, PNG_FORMAT_INVALID, PNG_CRC_INVALID,
  PNG_TRAILING_DATA, PNG_ANIMATION_UNSUPPORTED, PNG_METADATA_UNSUPPORTED,
  PNG_DIMENSION_LIMIT, PNG_INPUT_LIMIT, PNG_OUTPUT_LIMIT, PNG_ARENA_LIMIT,
  PNG_ZERO_ALLOCATION, PNG_CODEC_FAILED, PNG_IO_FAILED,
  PNG_ALLOCATOR_CORRUPT, PNG_CLEANUP_UNCONFIRMED
} PngCode;
typedef struct PngJob PngJob;
typedef struct { void *pointer; size_t bytes; } PngAllocation;
/* All fields and ledger entries live in one arena-owned Job. No TLS/global map.
 * Only locally constructed trusted worker code may hold/pass these pointers. */
struct PngJob {
  Arena *arena;
  PngJob *self;
  PngStage stage;
  PngCode error;
  png_structp reader, writer;
  png_infop read_info, write_info;
  z_stream stream;
  unsigned int stream_initialized; /* 0 none, 1 inflate, 2 deflate */
  unsigned int destroying;
  uint64_t allocation_calls, free_calls;
  size_t live_allocations;
  PngAllocation allocations[PNG_JOB_LEDGER_CAP];
};
/* Arena lifetime/execution thread are owned by the local helper, never IPC.
 * open, init, destroy and every callback run on the SAME charged worker stack.
 * Native execution is unavailable in Task1A; tests of these functions deferred. */
PngCode png_job_open(Arena *, PngJob **);
PngCode png_job_init_callbacks(PngJob *);
PngCode png_job_destroy(PngJob **);
void *png_job_zalloc(void *, unsigned int, unsigned int);
void png_job_zfree(void *, void *);
void *PNGCBAPI png_job_malloc(png_structp, png_alloc_size_t);
void PNGCBAPI png_job_free(png_structp, png_voidp);
PNG_NORETURN void PNGCBAPI png_job_fatal(png_structp, png_const_charp);
void PNGCBAPI png_job_warning(png_structp, png_const_charp);
PNG_NORETURN void *cingcing_png_forbidden_malloc(size_t);
PNG_NORETURN void cingcing_png_forbidden_free(void *);
#endif
