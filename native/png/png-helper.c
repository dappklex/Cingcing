/* Cingcing MIT. Task1A callback-only, non-executable capability scaffold.
 * No fd/image parser, no framing/decoder, no worker launch permission here.
 */
#include "png-job.h"
#include <unistd.h>
#include <stdint.h>
typedef struct {
  Arena *arena;
  uintptr_t low, high;
  PngJob *job;
  PngCode result;
} PngCallbackBootstrap; /* later trusted bootstrap must allocate INSIDE arena */

/* A future separately reviewed bootstrap may pass only an arena-owned record,
 * with actual guarded custom-stack geometry, to its one joinable pthread.
 * This entire route, including _2 initialization and destroy, is worker-only.
 * No thread/main/record may concurrently access arena before actual join0.
 */
void *cingcing_png_callback_worker(void *opaque) {
  PngCallbackBootstrap *b = opaque;
  unsigned char marker = 0;
  uintptr_t high = (uintptr_t)pthread_get_stackaddr_np(pthread_self());
  size_t size = pthread_get_stacksize_np(pthread_self());
  if (b == NULL || b->arena == NULL || high != b->high ||
      size != PNG_JOB_STACK_BYTES || high < size || high - size != b->low ||
      (uintptr_t)&marker < b->low || (uintptr_t)&marker >= b->high) _exit(70);
  b->result = png_job_open(b->arena, &b->job);
  if (b->result == PNG_OK) b->result = png_job_init_callbacks(b->job);
  if (b->job != NULL) {
    PngCode destroyed = png_job_destroy(&b->job);
    if (b->result == PNG_OK) b->result = destroyed;
  }
  return NULL;
}
/* Even an accidental external execution can only fail. No option, environment,
 * fd message or CLI switch enables the dormant worker/callback route. Task1B
 * must separately supply/review charged geometry, guard/attr/create/join/unwind,
 * fixed numeric fd protocol and actual callback failure controls. */
int main(void) { _exit(70); }
