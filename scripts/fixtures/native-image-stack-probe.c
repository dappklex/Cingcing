/* MANUAL synthetic qualification only. No codec, image, heap fallback or API. */
#include "native-image-arena.h"
#include <errno.h>
#include <limits.h>
#include <pthread.h>
#include <setjmp.h>
#include <stdint.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/resource.h>
#include <time.h>
#include <unistd.h>
#if !defined(STACK_PROBE_TEST) || STACK_PROBE_TEST != 1 || !defined(STACK_PROBE_CASE)
#error Manual fixed test configuration required
#endif
#if STACK_PROBE_CASE < 1 || STACK_PROBE_CASE > 24
#error Invalid fixed case
#endif
#define K STACK_PROBE_CASE
#define S ((size_t)8388608)
enum { OK, PAGE, LIMIT, ATTR, CREATE, PROTECT, RANGE, JOIN, RESTORE,
       WORK, CORRUPT, LEAK, UNMAP };
typedef struct {
  Arena *arena;
  pthread_attr_t attr;
  struct rlimit core;
  uintptr_t guard, low, high, end;
  size_t page, payload, span;
  int checks[10], code;
  uint64_t out, checksum;
} Control;
/* Main's numeric control emitter uses only scalar locals/read-only literals. */
static int bytes(int fd, const void *p, size_t n) {
  const unsigned char *q = p;
  while (n) {
    ssize_t z = write(fd, q, n);
    if (z < 0 && errno == EINTR) continue;
    if (z <= 0) return 0;
    q += (size_t)z; n -= (size_t)z;
  }
  return 1;
}
#define T(s) do { if (!bytes(1, s, sizeof(s)-1)) _exit(71); } while (0)
static void number(uint64_t v) {
  uint64_t d = UINT64_C(10000000000000000000);
  while (d > v && d > 1) d /= 10;
  do { char c = (char)('0' + v/d); if (!bytes(1,&c,1)) _exit(71); v %= d; d /= 10; } while(d);
}
static void start(unsigned event) {
  T("{\"v\":1,\"caseId\":"); number(K); T(",\"event\":"); number(event); T(",\"values\":[");
}
#define V(v) do { number((uint64_t)(v)); T(","); } while(0)
#define E(v) do { number((uint64_t)(v)); T("]}\n"); } while(0)
static void check(unsigned id, int good) { start(2); V(id); E(good != 0); }
static void fault(unsigned id, unsigned operation) { start(6); V(id); E(operation); }
static void final(unsigned code, uint64_t out, uint64_t sum) { start(8); V(code); V(out); E(sum); }
static int add_size(size_t a, size_t b, size_t *out) {
  if (a > SIZE_MAX-b) return 0;
  *out=a+b; return 1;
}
static int add_addr(uintptr_t a, size_t b, uintptr_t *out) {
  if (a > UINTPTR_MAX-b) return 0;
  *out=a+b; return 1;
}
static int inside(const Control *c, const volatile void *p, size_t n) {
  uintptr_t a=(uintptr_t)p;
  return a>=c->low && a<=c->high && n<=c->high-a;
}
static int quiet(void) { return K==16 || K==17; }
static void worker_checks(Control *c) {
  if (!quiet()) for(unsigned i=1;i<=8;i++) check(i,c->checks[i]);
}
__attribute__((noinline)) static int nested(Control *c, volatile unsigned char *caller, size_t n, volatile unsigned char *other, size_t m) {
  volatile unsigned char safe[768];
  for(size_t i=0;i<sizeof safe;i++) safe[i]=(unsigned char)(i^0x5a);
  uintptr_t a=(uintptr_t)caller,b=(uintptr_t)safe,d=(uintptr_t)other;
  return inside(c,safe,sizeof safe) && inside(c,caller,n) &&
      inside(c,other,m) && (a+n<=b || b+sizeof safe<=a) && (d+m<=b || b+sizeof safe<=d) && safe[767]==(unsigned char)(767^0x5a);
}
__attribute__((noinline)) static void same_thread_jump(jmp_buf env) { longjmp(env,1); }
static int receive(int fd, unsigned char *p, size_t n) {
  while(n) { ssize_t z=read(fd,p,n); if(z<0&&errno==EINTR)continue; if(z<=0)return 0; p+=(size_t)z;n-=(size_t)z; }
  return 1;
}
static void *worker(void *context) {
  Control *c=context;
  volatile unsigned char local[16384], palette[768], rawpalette[768];
  jmp_buf jump;
  c->checks[2]=(uintptr_t)pthread_get_stackaddr_np(pthread_self())==c->high &&
      pthread_get_stacksize_np(pthread_self())==S;
  if(K==21)c->checks[2]=0;
  c->checks[3]=inside(c,local,sizeof local);
  c->checks[4]=inside(c,&jump,sizeof jump);
  if(!c->checks[2] || !c->checks[3] || !c->checks[4]) {
    c->code=RANGE;worker_checks(c);(void)close(3);(void)close(4);return NULL;
  }
  for(size_t i=0;i<sizeof local;i++)local[i]=(unsigned char)i;
  for(size_t i=0;i<sizeof palette;i++){palette[i]=(unsigned char)i;rawpalette[i]=(unsigned char)(i+1);}
  uintptr_t a=(uintptr_t)palette,b=(uintptr_t)rawpalette;
  c->checks[5]=inside(c,palette,sizeof palette)&&inside(c,rawpalette,sizeof rawpalette)&&
      (a+sizeof palette<=b||b+sizeof rawpalette<=a)&&nested(c,palette,sizeof palette,rawpalette,sizeof rawpalette);
  if(setjmp(jump)==0)same_thread_jump(jump);
  c->checks[6]=local[16383]==255 && palette[767]==255 && rawpalette[767]==0;
  unsigned char *in=NULL,*out=NULL;
  size_t count=K==24?65536:256;
  void *inputRaw=NULL;
  if(arena_alloc(c->arena,1,count,64,&inputRaw)!=ARENA_OK) c->code=LIMIT;
  else in=inputRaw;
  if(c->code==OK && K==2) {
    void *outputRaw=NULL;
    if(arena_alloc(c->arena,1,256,64,&outputRaw)!=ARENA_OK)c->code=LIMIT;
    else out=outputRaw;
  }
  c->checks[7]=c->code==OK;
  if(c->code==OK) {
    if(K==2) {
      if(!receive(3,in,256))c->checks[7]=0;
      if(c->checks[7])for(size_t i=0;i<256;i++){if(in[i]!=(unsigned char)i)c->checks[7]=0;out[i]=in[i]^0x5a;}
    }
    unsigned char eof;
    ssize_t z; do { z=read(3,&eof,1); } while(z<0&&errno==EINTR);
    if(z!=0)c->checks[7]=0;
    if(K==2&&c->checks[7]) {
      if(bytes(4,out,256)){c->out=256;for(size_t i=0;i<256;i++)c->checksum+=out[i];}else c->checks[7]=0;
    }
    if(K==24) { memset(in,1,65536); (void)bytes(4,in,65536); (void)bytes(4,in,1); c->out=65537;c->checksum=65537; }
  }
  if(!c->checks[5]||!c->checks[6]||!c->checks[7])c->code=WORK;
  if(out && arena_free(c->arena,out)!=ARENA_OK)c->code=CORRUPT;
  if(in && arena_free(c->arena,in)!=ARENA_OK)c->code=CORRUPT;
  (void)close(3);(void)close(4);
  worker_checks(c);
  if((K==3||K==4)&&c->code==OK) {
    start(7);E(K==3?1:2);
    *(volatile unsigned char *)(K==3?c->guard:c->high)=1;
    c->code=WORK; /* Actual successful guard access must never become healthy. */
  }
  if(K==5) {
    struct timespec end,now,wait;
    if(clock_gettime(CLOCK_MONOTONIC,&end)!=0){c->code=WORK;return NULL;}
    end.tv_sec+=6;
    do {
      if(clock_gettime(CLOCK_MONOTONIC,&now)!=0){c->code=WORK;break;}
      if(now.tv_sec>end.tv_sec||(now.tv_sec==end.tv_sec&&now.tv_nsec>=end.tv_nsec))break;
      wait.tv_sec=end.tv_sec-now.tv_sec;wait.tv_nsec=end.tv_nsec-now.tv_nsec;
      if(wait.tv_nsec<0){wait.tv_sec--;wait.tv_nsec+=1000000000;}
      if(nanosleep(&wait,NULL)!=0&&errno!=EINTR){c->code=WORK;break;}
    }while(1);
  }
  return NULL;
}
static void stats_frame(const ArenaStats *s) {
  start(4);V(s->mapped_bytes);V(s->live_blocks);V(s->live_requested_bytes);V(s->live_span_bytes);
  V(s->free_span_bytes);V(s->peak_live_span_bytes);V(s->allocation_attempts);E(s->denied_attempts);
}
int main(void) {
  long page=K==18?3:sysconf(_SC_PAGESIZE);
  if(page<=0 || ((size_t)page&((size_t)page-1)) || S%(size_t)page || S<PTHREAD_STACK_MIN) {
    fault(1,K==18?1:0);(void)close(3);(void)close(4);final(PAGE,0,0);return 0;
  }
  size_t p=(size_t)page,r,t;
  if(!add_size(p,p,&t)||!add_size(S,t,&r)||!add_size(r,p-1,&r))return 70;
  Arena *arena=NULL;Control *c=NULL;void *stack=NULL;
  ArenaStats before,after;
  int code=OK,initialized=0,lower=0,upper=0,rl=0,ru=0,freed=0;
  unsigned injected=0;
#define CALL(op,skip,expr) ((skip)?(injected=(op),EINVAL):(expr))
  int createCalled=0,created=0,joinCalled=0,joinReturned=0,joined=0;
  uint64_t outbytes=0,sum=0;
  if(arena_open(&arena)!=ARENA_OK){fault(1,0);(void)close(3);(void)close(4);final(LIMIT,0,0);return 0;}
  void *controlRaw=NULL;
  if(arena_calloc(arena,1,sizeof *c,64,&controlRaw)!=ARENA_OK){code=LIMIT;goto cleanup;}
  c=controlRaw;
  c->arena=arena;c->page=p;c->payload=r;
  if(arena_stats(arena,&before)!=ARENA_OK){code=CORRUPT;goto cleanup;}
  ArenaCode allocated=arena_alloc(arena,1,r,64,&stack);
  if(allocated!=ARENA_OK){if(allocated==ARENA_INJECTED_FAILURE)injected=2;code=LIMIT;goto cleanup;}
  if(arena_stats(arena,&after)!=ARENA_OK){code=CORRUPT;goto cleanup;}
  c->span=(size_t)(after.live_span_bytes-before.live_span_bytes);
  uintptr_t raw=(uintptr_t)stack,limit,round;
  if(!add_addr(raw,r,&limit)||!add_addr(raw,p-1,&round)){code=RANGE;goto cleanup;}
  c->guard=round&~((uintptr_t)p-1);
  if(!add_addr(c->guard,p,&c->low)||!add_addr(c->low,S,&c->high)||!add_addr(c->high,p,&c->end)||
      c->guard<raw || c->end>limit){code=RANGE;goto cleanup;}
  start(1);V(p);V(S);V(r);V(c->span);E(1);
  c->core.rlim_cur=0;c->core.rlim_max=0;
  c->checks[8]=setrlimit(RLIMIT_CORE,&c->core)==0&&getrlimit(RLIMIT_CORE,&c->core)==0&&c->core.rlim_cur==0&&c->core.rlim_max==0;
  if(!c->checks[8]){code=WORK;goto cleanup;}
  if(CALL(8,K==12,mprotect((void*)c->guard,p,PROT_NONE))!=0){code=PROTECT;goto cleanup;}lower=1;
  if(CALL(9,K==13,mprotect((void*)c->high,p,PROT_NONE))!=0){code=PROTECT;goto cleanup;}upper=1;
  if(CALL(3,K==6,pthread_attr_init(&c->attr))!=0){code=ATTR;goto cleanup;}initialized=1;
  if(CALL(4,K==7,pthread_attr_setdetachstate(&c->attr,PTHREAD_CREATE_JOINABLE))!=0){code=ATTR;goto cleanup;}
  if(CALL(5,K==8,pthread_attr_setguardsize(&c->attr,0))!=0){code=ATTR;goto cleanup;}
  if(CALL(6,K==9,pthread_attr_setstack(&c->attr,(void*)c->low,S))!=0){code=ATTR;goto cleanup;}
  void *attrLow=NULL;size_t attrSize=0,guardSize=1;int detached=0;
  c->checks[1]=pthread_attr_getstack(&c->attr,&attrLow,&attrSize)==0&&attrLow==(void*)c->low&&attrSize==S&&
      pthread_attr_getguardsize(&c->attr,&guardSize)==0&&guardSize==0&&
      pthread_attr_getdetachstate(&c->attr,&detached)==0&&detached==PTHREAD_CREATE_JOINABLE;
  if(K==20)c->checks[1]=0;
  if(!c->checks[1]){code=RANGE;goto cleanup;}
  if(K==11){injected=7;code=CREATE;goto cleanup;}
  pthread_t thread;createCalled=1;
  if(pthread_create(&thread,&c->attr,worker,c)!=0){code=CREATE;goto cleanup;}
  created=1;
  /* No arena/attribute/control reads or writes here until real join succeeds. */
  if(K==16||K==17) {
    /* Fixed literal, no shared record access; worker is quiet in these modes. */
    if(K==16)T("{\"v\":1,\"caseId\":16,\"event\":6,\"values\":[4,12]}\n");
    else T("{\"v\":1,\"caseId\":17,\"event\":6,\"values\":[4,12]}\n");
    for(;;)pause();
  }
  joinCalled=1;
  int joinCode=pthread_join(thread,NULL);joinReturned=1;
  if(joinCode!=0){fault(4,0);for(;;)pause();}
  joined=1;code=c->code;outbytes=c->out;sum=c->checksum;
cleanup:
  /* Only no-created or verified-joined paths reach this label. */
  if(created&&!joined)_exit(72);
  if(c) {
    if(lower){if(CALL(10,K==14||K==23,mprotect((void*)c->guard,p,PROT_READ|PROT_WRITE))!=0)code=RESTORE;else{rl=1;*(volatile unsigned char*)c->guard=0x5a;if(*(volatile unsigned char*)c->guard!=0x5a)code=RESTORE;}}
    if(upper){if(CALL(11,K==15,mprotect((void*)c->high,p,PROT_READ|PROT_WRITE))!=0)code=RESTORE;else{ru=1;*(volatile unsigned char*)c->high=0xa5;if(*(volatile unsigned char*)c->high!=0xa5)code=RESTORE;}}
    if(joined)check(9,rl&&ru&&code!=RESTORE);
    int destroyed=!initialized;
    if(initialized){if(CALL(13,K==10,pthread_attr_destroy(&c->attr))!=0){if(code==OK)code=ATTR;}else destroyed=1;}
    if(stack && (!lower||rl)&&(!upper||ru)) {if(arena_free(arena,stack)==ARENA_OK)freed=1;else code=CORRUPT;}
    if(destroyed){if(arena_free(arena,c)!=ARENA_OK)code=CORRUPT;c=NULL;}
  }
  if(!created){(void)close(3);(void)close(4);}
  start(3);V(createCalled);V(created);V(joinCalled);V(joinReturned);V(joined);V(lower);V(upper);V(rl);V(ru);E(freed);
  if(code!=OK)fault(code==RESTORE?5:code==ATTR?2:code==RANGE?3:code==CORRUPT?7:code==WORK?6:1,injected);
  ArenaStats snapshot={0};
  ArenaCode sc=arena_stats(arena,&snapshot);
  if(sc==ARENA_OK||sc==ARENA_CORRUPT)stats_frame(&snapshot);
  ArenaCode logical=sc==ARENA_CORRUPT?ARENA_CORRUPT:snapshot.live_blocks?ARENA_LEAK:ARENA_OK;
  ArenaCode closed=arena_close(&arena,&snapshot);
  start(5);V(logical);V(snapshot.live_blocks);V(snapshot.live_requested_bytes);E(closed);
  if(closed==ARENA_CLEANUP_UNCONFIRMED && code==OK)code=UNMAP;
  if(logical==ARENA_CORRUPT && code==OK)code=CORRUPT;
  if(logical==ARENA_LEAK && code==OK)code=LEAK;
  final(K==23?OK:(unsigned)code,outbytes,sum);
  return 0;
}
