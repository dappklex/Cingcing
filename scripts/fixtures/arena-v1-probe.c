/* Fixed manual allocator cases only. No codec, image or runtime request. */
#include <arena-v1.h>
#include <stdint.h>
#include <string.h>
#include <unistd.h>
#include <errno.h>
#if !defined(ARENA_V1_PROBE_TEST) || ARENA_V1_PROBE_TEST != 1 || !defined(ARENA_V1_PROBE_CASE)
#error Fixed manual test configuration required
#endif
#if ARENA_V1_PROBE_CASE < 1 || ARENA_V1_PROBE_CASE > 26
#error Invalid fixed case
#endif
#define K ARENA_V1_PROBE_CASE
_Static_assert(sizeof(void*) == 8, "qualified pointer width");
static unsigned checks, milestones;
static uint32_t passed;
static ArenaCode sticky;
static int bytes(const char *p, size_t n) {
  while(n) { ssize_t z=write(1,p,n);if(z<0&&errno==EINTR)continue;if(z<=0)return 0;p+=z;n-=(size_t)z; }
  return 1;
}
#define T(s) do { if(!bytes(s,sizeof(s)-1))_exit(71); } while(0)
static void num(uint64_t n) {
  uint64_t d=UINT64_C(10000000000000000000);
  while(d>n&&d>1)d/=10;
  do { char c=(char)('0'+n/d);if(!bytes(&c,1))_exit(71);n%=d;d/=10; }while(d);
}
static void start(unsigned event) { T("{\"v\":1,\"caseId\":");num(K);T(",\"event\":");num(event);T(",\"values\":["); }
#define V(n) do { num((uint64_t)(n));T(","); }while(0)
#define E(n) do { num((uint64_t)(n));T("]}\n"); }while(0)
static void values(const ArenaStats *s) {
  V(s->mapped_bytes);V(s->live_blocks);V(s->live_requested_bytes);V(s->live_span_bytes);
  V(s->free_span_bytes);V(s->peak_live_span_bytes);V(s->allocation_attempts);E(s->denied_attempts);
}
static void ok(int yes) {
  if(checks>=31)_exit(72);
  if(yes)passed|=UINT32_C(1)<<checks;
  checks++;
}
static void remember(ArenaCode c) { if(sticky==ARENA_OK&&c!=ARENA_OK)sticky=c; }
static ArenaCode snapshot(Arena *a,ArenaStats *s) { return arena_stats(a,s); }
static void mark(Arena *a,ArenaCode c) {
  ArenaStats s={0};ArenaCode sc=snapshot(a,&s);
  if(sc!=ARENA_OK&&sc!=ARENA_CORRUPT)ok(0);
  if(++milestones>16)_exit(72);
  start(1);V(milestones);V(c);values(&s);
}
static int same(const ArenaStats *a,const ArenaStats *b) { return memcmp(a,b,sizeof *a)==0; }
static int unchanged_except_counters(const ArenaStats *a,const ArenaStats *b,uint64_t attempts,uint64_t denied) {
  ArenaStats expected=*a;expected.allocation_attempts=attempts;expected.denied_attempts=denied;
  return same(&expected,b);
}
static int data(const void *p,size_t n,unsigned char value) {
  const unsigned char *b=p;for(size_t i=0;i<n;i++)if(b[i]!=value)return 0;return 1;
}
static ArenaCode alloc(Arena *a,size_t count,size_t size,size_t align,void **out) {
  ArenaCode c=arena_alloc(a,count,size,align,out);remember(c);return c;
}
static ArenaCode resize(Arena *a,void *old,size_t count,size_t size,size_t align,void **out) {
  ArenaCode c=arena_realloc(a,old,count,size,align,out);remember(c);return c;
}
static ArenaCode batch(Arena *a,unsigned n) {
  for(unsigned i=0;i<n;i++) {
    void *p=NULL;ArenaCode c=alloc(a,1,1,64,&p);
    if(c!=ARENA_OK)return c;
    *(unsigned char*)p=(unsigned char)i;
    if(arena_free(a,p)!=ARENA_OK){ok(0);return ARENA_CORRUPT;}
  }
  return ARENA_OK;
}
int main(void) {
  Arena *a=NULL;
  ArenaCode c=arena_open(&a);
  if(c!=ARENA_OK) {
    remember(c);ok(K==22&&c==ARENA_UNAVAILABLE&&a==NULL);
    goto output;
  }
  void *p=NULL,*q=NULL,*raw=NULL;
  void **slots=NULL;
  unsigned filled=0;
  ArenaStats before={0},after={0};
  if(K==1||K==2||K==25) {
    unsigned n=K==1?65:K==25?4095:4096;
    c=batch(a,n);mark(a,c);snapshot(a,&before);
    ok(c==ARENA_OK&&before.allocation_attempts==n&&before.denied_attempts==0&&before.live_blocks==0);
    if(K!=1) {
      c=alloc(a,1,1,64,&p);mark(a,c);snapshot(a,&after);
      if(K==25) {
        ok(c==ARENA_INJECTED_FAILURE&&!p&&after.allocation_attempts==4096&&after.denied_attempts==1);
        before=after;c=alloc(a,1,1,64,&p);mark(a,c);snapshot(a,&after);
      }
      ok(c==ARENA_EXHAUSTED&&!p&&same(&before,&after));
    }
  } else if(K>=3&&K<=5) {
    c=arena_calloc(a,1024,sizeof(void*),64,&raw);remember(c);ok(c==ARENA_OK);
    if(c!=ARENA_OK)goto done;
    slots=raw;
    for(unsigned i=0;i<1023;i++) {
      c=alloc(a,1,K==5?64:1,64,&p);
      if(c!=ARENA_OK){ok(0);goto done;}
      slots[i]=p;filled++;memset(p,0x5a,K==5?64:1);
    }
    snapshot(a,&before);mark(a,ARENA_OK);
    ok(before.live_blocks==1024&&before.live_span_bytes==139200&&before.allocation_attempts==1024);
    if(K!=5) {
      c=alloc(a,1,1,64,&q);snapshot(a,&after);
      ok(c==ARENA_EXHAUSTED&&!q&&unchanged_except_counters(&before,&after,1025,1));
      if(q){arena_free(a,q);q=NULL;} /* Cleanup an unexpected baseline acceptance. */
    } else {
      c=resize(a,slots[0],1,128,64,&q);snapshot(a,&after);
      ok(c==ARENA_EXHAUSTED&&!q&&unchanged_except_counters(&before,&after,1025,1)&&data(slots[0],64,0x5a));
      if(c==ARENA_OK)slots[0]=q; /* Never retain a freed old token on unexpected success. */
      q=NULL;
    }
    mark(a,c);
    for(unsigned i=0;i<1023;i++)if(!data(slots[i],K==5?64:1,0x5a)){ok(0);break;}
    ok(snapshot(a,&after)==ARENA_OK);
    if(K==4||K==5) {
      unsigned index=K==5?1:0;ok(arena_free(a,slots[index])==ARENA_OK);slots[index]=NULL;
      c=K==5?resize(a,slots[0],1,128,64,&q):alloc(a,1,1,64,&q);
      ok(c==ARENA_OK&&q!=NULL);
      if(c==ARENA_OK){if(K==5){ok(data(q,64,0x5a));slots[0]=q;}else slots[0]=q;q=NULL;}
      snapshot(a,&after);mark(a,c);
      ok(after.allocation_attempts==1026&&after.denied_attempts==1&&after.live_blocks==(K==5?1023:1024)&&
          after.live_span_bytes==(K==5?139136:139200)&&after.peak_live_span_bytes==(K==5?139264:139200));
    }
  } else if(K==6) {
    snapshot(a,&before);
    c=alloc(a,0,1,64,&p);mark(a,c);ok(c==ARENA_INVALID_SIZE&&!p);
    c=alloc(a,1,0,64,&p);mark(a,c);ok(c==ARENA_INVALID_SIZE&&!p);
    c=alloc(a,SIZE_MAX,2,64,&p);mark(a,c);ok(c==ARENA_SIZE_OVERFLOW&&!p);
    c=alloc(a,1,SIZE_MAX,64,&p);mark(a,c);ok(c==ARENA_SIZE_OVERFLOW&&!p);
    c=alloc(a,1,SIZE_MAX-63,64,&p);ok(c==ARENA_SIZE_OVERFLOW&&!p);
    snapshot(a,&after);mark(a,c);ok(same(&before,&after));
  } else if(K==7) {
    c=alloc(a,1,128,64,&p);ok(c==ARENA_OK);if(!p)goto done;memset(p,0x5a,128);
    c=batch(a,4095);snapshot(a,&before);mark(a,c);
    ok(c==ARENA_OK&&before.allocation_attempts==4096);
    c=resize(a,p,1,64,64,&q);ok(c==ARENA_OK&&q==p&&data(p,64,0x5a));q=NULL;
    c=resize(a,p,1,64,64,&q);ok(c==ARENA_OK&&q==p);q=NULL;
    snapshot(a,&after);ok(after.allocation_attempts==4096&&after.live_span_bytes==192&&after.live_requested_bytes==64);
    before=after;c=resize(a,p,1,129,64,&q);snapshot(a,&after);mark(a,c);
    ok(c==ARENA_EXHAUSTED&&!q&&same(&before,&after)&&data(p,64,0x5a));
    c=alloc(a,0,1,64,&q);mark(a,c);ok(c==ARENA_INVALID_SIZE&&!q);
    c=alloc(a,SIZE_MAX,2,64,&q);mark(a,c);ok(c==ARENA_SIZE_OVERFLOW&&!q);
    c=resize(a,p,1,0,64,&q);mark(a,c);ok(c==ARENA_INVALID_SIZE&&!q);
    c=resize(a,p,SIZE_MAX,2,64,&q);mark(a,c);ok(c==ARENA_SIZE_OVERFLOW&&!q);
    snapshot(a,&after);ok(same(&before,&after));
    ok(arena_free(a,p)==ARENA_OK);p=NULL;snapshot(a,&before);
    c=alloc(a,1,1,64,&q);snapshot(a,&after);mark(a,c);
    ok(c==ARENA_EXHAUSTED&&!q&&same(&before,&after));
  } else if(K==8||K==9||K==14) {
    c=alloc(a,1,K==8?268435264:K==9?268435265:268435200,64,&p);snapshot(a,&before);mark(a,c);
    if(K==9)ok(c==ARENA_EXHAUSTED&&!p&&before.live_blocks==0&&before.free_span_bytes==268435328&&before.allocation_attempts==1&&before.denied_attempts==1);
    else {
      ok(c==ARENA_OK&&p&&before.live_span_bytes==268435328&&before.free_span_bytes==0);
      if(p){*(unsigned char*)p=0x5a;*((unsigned char*)p+(K==8?268435263:268435199))=0xa5;}
      if(K==14){c=alloc(a,1,1,64,&q);snapshot(a,&after);mark(a,c);ok(c==ARENA_EXHAUSTED&&!q&&unchanged_except_counters(&before,&after,2,1));}
    }
  } else if(K==10) {
    snapshot(a,&before);
    c=arena_calloc(a,0,1,64,&p);remember(c);mark(a,c);ok(c==ARENA_INVALID_SIZE&&!p);
    c=arena_calloc(a,1,0,64,&p);remember(c);mark(a,c);ok(c==ARENA_INVALID_SIZE&&!p);
    snapshot(a,&after);ok(same(&before,&after));
    c=arena_calloc(a,64,1,64,&p);remember(c);mark(a,c);ok(c==ARENA_OK&&p&&data(p,64,0));
    if(p)memset(p,0x5a,64);
  } else if(K==11) {
    snapshot(a,&before);ok(arena_free(a,NULL)==ARENA_OK&&arena_free(NULL,NULL)==ARENA_OK);
    c=arena_alloc(a,1,1,64,NULL);remember(c);mark(a,c);ok(c==ARENA_INVALID_SIZE);
    c=arena_calloc(a,1,1,64,NULL);remember(c);mark(a,c);ok(c==ARENA_INVALID_SIZE);
    c=arena_open(NULL);remember(c);ok(c==ARENA_UNAVAILABLE);
    snapshot(a,&after);mark(a,c);ok(same(&before,&after));
  } else if(K==12) {
    for(size_t align=1;align<=64;align*=2) {
      c=alloc(a,1,1,align,&p);ok(c==ARENA_OK&&p&&((uintptr_t)p&(align-1))==0);
      if(p){ok(arena_free(a,p)==ARENA_OK);p=NULL;}
    }
    snapshot(a,&before);
    c=alloc(a,1,1,0,&p);mark(a,c);ok(c==ARENA_BAD_ALIGNMENT&&!p);
    c=alloc(a,1,1,3,&p);mark(a,c);ok(c==ARENA_BAD_ALIGNMENT&&!p);
    c=alloc(a,1,1,128,&p);ok(c==ARENA_BAD_ALIGNMENT&&!p);
    snapshot(a,&after);mark(a,c);ok(same(&before,&after));
  } else if(K==13) {
    c=arena_calloc(a,3,sizeof(void*),64,&raw);remember(c);ok(c==ARENA_OK);if(!raw)goto done;slots=raw;
    for(unsigned i=0;i<3;i++){c=alloc(a,1,67108864,64,&p);ok(c==ARENA_OK);if(!p)goto done;slots[i]=p;filled++;*(unsigned char*)p=0x5a;}
    ok(arena_free(a,slots[0])==ARENA_OK);slots[0]=NULL;
    ok(arena_free(a,slots[2])==ARENA_OK);slots[2]=NULL;
    snapshot(a,&before);ok(before.free_span_bytes==201326272);
    c=alloc(a,1,167772160,64,&q);snapshot(a,&after);mark(a,c);
    ok(c==ARENA_EXHAUSTED&&!q&&unchanged_except_counters(&before,&after,5,1)&&*(unsigned char*)slots[1]==0x5a);
    ok(arena_free(a,slots[1])==ARENA_OK);slots[1]=NULL;
    c=alloc(a,1,167772160,64,&q);snapshot(a,&after);mark(a,c);
    ok(c==ARENA_OK&&q&&after.allocation_attempts==6&&after.denied_attempts==1);
    if(q){arena_free(a,q);q=NULL;}
    p=NULL; /* p was a borrowed alias of the now-freed third slot. */
  } else if(K==15||K==16||K==17||K==26) {
    c=alloc(a,1,K==16?134217600:64,64,&p);ok(c==ARENA_OK);if(!p)goto done;
    memset(p,0x5a,64);snapshot(a,&before);
    if(K==17) {
      c=resize(a,p,1,0,64,&q);mark(a,c);ok(c==ARENA_INVALID_SIZE&&!q);
      c=resize(a,p,SIZE_MAX,2,64,&q);mark(a,c);ok(c==ARENA_SIZE_OVERFLOW&&!q);
      c=resize(a,p,1,128,3,&q);mark(a,c);ok(c==ARENA_BAD_ALIGNMENT&&!q);
      c=resize(a,p,1,128,64,NULL);mark(a,c);ok(c==ARENA_INVALID_SIZE);
      snapshot(a,&after);ok(same(&before,&after)&&data(p,64,0x5a));
      c=resize(a,NULL,1,1,64,&q);ok(c==ARENA_OK&&q);if(q){arena_free(a,q);q=NULL;}mark(a,c);
    } else {
      c=resize(a,p,1,K==16?134217664:128,64,&q);snapshot(a,&after);mark(a,c);
      if(K==15) {
        ok(c==ARENA_OK&&q&&q!=p&&data(q,64,0x5a)&&after.peak_live_span_bytes==320&&after.allocation_attempts==2);
        if(c==ARENA_OK)p=q;q=NULL;
        c=resize(a,p,1,32,64,&q);snapshot(a,&after);ok(c==ARENA_OK&&q==p&&after.live_span_bytes==192&&after.allocation_attempts==2&&data(p,32,0x5a));q=NULL;
      } else ok(c==(K==16?ARENA_EXHAUSTED:ARENA_INJECTED_FAILURE)&&!q&&unchanged_except_counters(&before,&after,2,1)&&data(p,64,0x5a));
    }
  } else if(K>=18&&K<=20) {
    c=alloc(a,1,64,64,&p);ok(c==ARENA_OK);if(!p)goto done;
    int foreign=0;
    if(K==20)ok(arena_free(a,p)==ARENA_OK);
    c=arena_free(a,K==18?(void*)&foreign:K==19?(unsigned char*)p+1:p);remember(c);ok(c==ARENA_CORRUPT);
    c=alloc(a,1,1,64,&q);ok(c==ARENA_CORRUPT&&!q);mark(a,c);
    p=NULL; /* Poison blocks all mutation; close preserves CORRUPT/leak facts. */
  } else if(K==21) {
    c=alloc(a,1,1,64,&p);ok(c==ARENA_OK);p=NULL; /* Deliberate logical leak. */
  } else if(K==23) {
    ok(1); /* Empty known arena; actual close/refusal is checked below. */
  } else if(K==24) {
    c=alloc(a,1,1,64,&p);snapshot(a,&after);mark(a,c);
    ok(c==ARENA_INJECTED_FAILURE&&!p&&after.allocation_attempts==1&&after.denied_attempts==1);
  } else ok(0);
done:
  if(slots) {
    int freed=1;
    for(unsigned i=0;i<filled;i++)if(slots[i]){if(arena_free(a,slots[i])!=ARENA_OK)freed=0;slots[i]=NULL;}
    ok(freed);ok(arena_free(a,slots)==ARENA_OK);slots=NULL;p=NULL;
  }
  if(p){ok(arena_free(a,p)==ARENA_OK);p=NULL;}
  if(q){ok(arena_free(a,q)==ARENA_OK);q=NULL;}
  if(a) {
    ArenaStats final={0},closed={0};
    ArenaCode sc=arena_stats(a,&final);
    ArenaCode logical=sc==ARENA_CORRUPT?ARENA_CORRUPT:final.live_blocks?ARENA_LEAK:ARENA_OK;
    ArenaCode result=arena_close(&a,&closed);
    if(K==23) {
      ok(result==ARENA_CLEANUP_UNCONFIRMED&&a!=NULL);
      c=arena_alloc(a,1,1,64,&p);ok(c==ARENA_SEALED&&!p);
      snapshot(a,&after);ok(same(&final,&after));
    } else ok(a==NULL&&result==logical);
    remember(result);
    for(unsigned i=0;i<checks;i++){start(2);V(i+1);E((passed>>i)&1);}
    start(3);values(&final);
    start(4);V(logical);E(result);
  }
output:
  if(K==22)for(unsigned i=0;i<checks;i++){start(2);V(i+1);E((passed>>i)&1);}
  start(5);V(sticky);V(checks&&passed==((UINT32_C(1)<<checks)-1));V(0);E(0);
  (void)close(3);(void)close(4);
  return 0;
}
