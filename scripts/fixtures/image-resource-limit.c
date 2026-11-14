/* Manual synthetic Darwin qualification only. No decoder input or images.
 * Fixed modes/sizes; no caller-selected executable/path/allocation budget.
 */
#include <errno.h>
#include <limits.h>
#include <mach/mach.h>
#include <mach-o/dyld.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/resource.h>
#include <time.h>
#include <unistd.h>
#if IMAGEIO_LINKED
#include <CoreFoundation/CoreFoundation.h>
#include <ImageIO/CGImageSource.h>
#include <ImageIO/CGImageDestination.h>
#endif
#define MIB (1024ULL * 1024ULL)
#define AS_CAP (256ULL * MIB)
static void fact(int event, const long long *values, size_t count) {
    printf("{\"event\":%d,\"values\":[", event);
    for (size_t i=0;i<count;i++) printf("%s%lld",i?",":"",values[i]);
    puts("]}");
}
#define F(e,...) do { const long long v[]={__VA_ARGS__};fact(e,v,sizeof(v)/sizeof(v[0])); } while(0)
static long long limit_value(rlim_t n) { return n==RLIM_INFINITY?-1:(long long)n; }
static void snapshot(void) {
    mach_task_basic_info_data_t info={0};
    mach_msg_type_number_t count=MACH_TASK_BASIC_INFO_COUNT;
    kern_return_t kr=task_info(mach_task_self(),MACH_TASK_BASIC_INFO,(task_info_t)&info,&count);
    F(1,(long long)getpid(),(long long)IMAGEIO_LINKED,(long long)info.virtual_size,(long long)info.resident_size,(long long)kr);
    uint32_t images=_dyld_image_count(),scanned=images<2048?images:2048;
    int loaded=0;
    for(uint32_t i=0;i<scanned;i++){
        const char *name=_dyld_get_image_name(i);
        if(name&&strstr(name,"/ImageIO.framework/"))loaded=1;
    }
    F(11,(long long)scanned,(long long)loaded); /* Never emit library names. */
}
static int cpu_and_core(int inherited) {
    struct rlimit cap={5,5},actual={0};
    errno=0;int rc=inherited?-2:setrlimit(RLIMIT_CPU,&cap),error=errno;
    int get=getrlimit(RLIMIT_CPU,&actual);
    F(2,(long long)rc,(long long)error,(long long)get,limit_value(actual.rlim_cur),limit_value(actual.rlim_max));
    if((!inherited&&rc)||get||actual.rlim_cur!=5||actual.rlim_max!=5)return 41;
    struct rlimit core={0,0};errno=0;rc=inherited?-2:setrlimit(RLIMIT_CORE,&core);error=errno;
    get=getrlimit(RLIMIT_CORE,&actual);F(8,(long long)rc,(long long)error);
    return ((!inherited&&rc)||get||actual.rlim_cur||actual.rlim_max)?41:0;
}
static int address_cap(int inherited) {
    struct rlimit cap={AS_CAP,AS_CAP},actual={0};
    errno=0;int rc=inherited?-2:setrlimit(RLIMIT_AS,&cap),error=errno;
    int get=getrlimit(RLIMIT_AS,&actual);
    F(3,(long long)rc,(long long)error,(long long)get,limit_value(actual.rlim_cur),limit_value(actual.rlim_max));
    if((!inherited&&rc)||get||actual.rlim_cur!=AS_CAP||actual.rlim_max!=AS_CAP)return 42;
    return 0;
}
static void touch(void *p,size_t n) {
    volatile unsigned char *bytes=p;
    size_t step=(size_t)getpagesize();
    for(size_t i=0;i<n;i+=step)bytes[i]=1;
    if(n)bytes[n-1]=1;
}
static int allocate(int method,int ladder) {
    void *blocks[12]={0};size_t size=(size_t)(ladder?32:8)*MIB,total=0;int denied=0;
    for(int i=0;i<(ladder?12:1);i++) {
        errno=0;void *p=method==1?malloc(size):mmap(NULL,size,PROT_READ|PROT_WRITE,MAP_PRIVATE|MAP_ANON,-1,0);int error=errno;
        int success=method==1?p!=NULL:p!=MAP_FAILED;
        F(4,(long long)method,(long long)size,(long long)success,(long long)(success?0:error),(long long)(success?total+size:total),(long long)(i+1));
        if(!success){denied=1;break;}
        blocks[i]=p;total+=size;touch(p,size);
    }
    for(int i=0;i<12;i++)if(blocks[i]){if(method==1)free(blocks[i]);else (void)munmap(blocks[i],size);}
    return ladder&&!denied?44:0; /* No denial within384MiB is NOT qualified. */
}
static int sibling_exec(int imageio) {
    char path[PATH_MAX],resolved[PATH_MAX];uint32_t size=sizeof(path);
    if(_NSGetExecutablePath(path,&size)||!realpath(path,resolved)){F(6,3LL,(long long)getpid(),(long long)errno);return 45;}
    char *slash=strrchr(resolved,'/');if(!slash)return 45;slash[1]='\0';
    const char *name=imageio?"imageio-probe":"native-probe";
    if(strlen(resolved)+strlen(name)>=sizeof(resolved))return 45;
    strcat(resolved,name);char *const argv[]={resolved,imageio?"inherited-imageio":"inherited-native",NULL};char *const env[]={NULL};
    F(6,1LL,(long long)getpid(),0LL);
    execve(resolved,argv,env);F(6,3LL,(long long)getpid(),(long long)errno);return 45;
}
int main(int argc,char **argv) {
    setvbuf(stdout,NULL,_IONBF,0);
    if(argc!=2){F(7,64LL);return 64;}
    const char *mode=argv[1];
    const char *known[]={"control-small","control-late","control-flood-out","control-flood-err","control-malformed","native-malloc","native-mmap","native-malloc-ladder","native-mmap-ladder","exec-native","exec-imageio","after-load","inherited-native","inherited-imageio"};
    int valid=0;for(size_t i=0;i<sizeof(known)/sizeof(known[0]);i++)if(!strcmp(mode,known[i]))valid=1;
    if(!valid){F(7,64LL);return 64;}
    int inherited=!strncmp(mode,"inherited-",10);snapshot();int rc=cpu_and_core(inherited);if(rc)return rc;
    if(!strcmp(mode,"control-small")){rc=allocate(1,0);if(!rc)rc=allocate(2,0);}
    else if(!strcmp(mode,"control-late")){F(9,1LL);struct timespec wait={6,0};while(nanosleep(&wait,&wait)&&errno==EINTR){}F(7,0LL);return 0;}
    else if(!strcmp(mode,"control-flood-out")||!strcmp(mode,"control-flood-err")){
        int fd=!strcmp(mode,"control-flood-out")?STDOUT_FILENO:STDERR_FILENO;char bytes[1024];memset(bytes,'x',sizeof(bytes));
        for(int i=0;i<64;i++)if(write(fd,bytes,sizeof(bytes))<0)return 46;
        (void)write(fd,"x",1);return 0;
    }else if(!strcmp(mode,"control-malformed")){puts("{\"event\":99,\"values\":[0]}");return 0;}
    else {
        rc=address_cap(inherited);if(rc)return rc; /* No allocations/exec after failure. */
        if(inherited)F(6,2LL,(long long)getpid(),0LL);
        if(!strcmp(mode,"exec-native")||!strcmp(mode,"exec-imageio"))return sibling_exec(!strcmp(mode,"exec-imageio"));
        if(!strcmp(mode,"native-malloc")||!strcmp(mode,"inherited-native"))rc=allocate(1,0);
        else if(!strcmp(mode,"native-mmap"))rc=allocate(2,0);
        else if(!strcmp(mode,"native-malloc-ladder"))rc=allocate(1,1);
        else if(!strcmp(mode,"native-mmap-ladder"))rc=allocate(2,1);
        else {
#if IMAGEIO_LINKED
            CFArrayRef sources=CGImageSourceCopyTypeIdentifiers(),destinations=CGImageDestinationCopyTypeIdentifiers();
            F(5,sources?(long long)CFArrayGetCount(sources):-1LL,destinations?(long long)CFArrayGetCount(destinations):-1LL);
            if(sources)CFRelease(sources);if(destinations)CFRelease(destinations);
#else
            rc=64;
#endif
        }
    }
    struct rusage usage={0};if(!getrusage(RUSAGE_SELF,&usage))F(10,(long long)usage.ru_utime.tv_sec*1000000+usage.ru_utime.tv_usec,(long long)usage.ru_stime.tv_sec*1000000+usage.ru_stime.tv_usec);
    F(7,(long long)rc);return rc;
}
