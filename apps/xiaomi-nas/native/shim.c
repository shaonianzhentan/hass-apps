/* bionic -> musl aarch64 兼容垫片（供 libaxon.so / libsodium.so 在 Alpine 基座上加载） */
#define _GNU_SOURCE
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdarg.h>
#include <stdint.h>
#include <pthread.h>
#include <unistd.h>
#include <fcntl.h>
#include <sys/socket.h>
#include <sys/select.h>
#include <sys/uio.h>
#include <errno.h>

/* ---- Android 专有 ---- */
void android_set_abort_message(const char *m){ if(m) fprintf(stderr,"[android_abort] %s\n",m); }
int __system_property_get(const char *name, char *value){ (void)name; if(value) value[0]=0; return 0; }
void __assert(const char *f,int l,const char *e){ fprintf(stderr,"assert: %s:%d %s\n",f,l,e?e:""); abort(); }
void __assert2(const char *f,int l,const char *fn,const char *e){ fprintf(stderr,"assert: %s:%d %s: %s\n",f,l,fn?fn:"?",e?e:""); abort(); }
int __register_atfork(void (*a)(void), void (*b)(void), void (*c)(void), void *d){ (void)d; return pthread_atfork(a,b,c); }
int *__errno(void){ return __errno_location(); }
int pthread_gettid_np(pthread_t t){ (void)t; return (int)gettid(); }
extern char **environ;
/* bionic 的 stdio 数组占位（仅满足符号引用） */
char __sF[3*256] __attribute__((aligned(8)));

/* ---- fortify ---- */
void *__memmove_chk(void *d,const void *s,size_t n,size_t dl){(void)dl;return memmove(d,s,n);}
void *__memcpy_chk(void *d,const void *s,size_t n,size_t dl){(void)dl;return memcpy(d,s,n);}
char *__strcpy_chk(char *d,const char *s,size_t dl){(void)dl;return strcpy(d,s);}
char *__strncpy_chk2(char *d,const char *s,size_t n,size_t dl,size_t sl){(void)dl;(void)sl;strncpy(d,s,n);return d;}
char *__strchr_chk(const char *s,int c,size_t sl){(void)sl;return strchr(s,c);}
char *__strrchr_chk(const char *s,int c,size_t sl){(void)sl;return strrchr(s,c);}
size_t __strlen_chk(const char *s,size_t dl){(void)dl;return strlen(s);}
ssize_t __read_chk(int fd,void *b,size_t n,size_t bl){(void)bl;return read(fd,b,n);}
ssize_t __write_chk(int fd,const void *b,size_t n,size_t bl){(void)bl;return write(fd,b,n);}
ssize_t __pread_chk(int fd,void *b,size_t n,off_t o,size_t bl){(void)bl;return pread(fd,b,n,o);}
ssize_t __pwrite_chk(int fd,const void *b,size_t n,off_t o,size_t bl){(void)bl;return pwrite(fd,b,n,o);}
ssize_t __readlink_chk(const char *p,char *b,size_t n,size_t bl){(void)bl;return readlink(p,b,n);}
int __open_2(const char *p,int f){ return open(p,f); }
int __vsnprintf_chk(char *b,size_t n,int f,size_t sl,const char *fmt,va_list ap){(void)f;(void)sl;return vsnprintf(b,n,fmt,ap);}
int __snprintf_chk(char *b,size_t n,int f,size_t sl,const char *fmt,...){va_list ap;va_start(ap,fmt);int r=vsnprintf(b,n,fmt,ap);va_end(ap);return r;}
int __vsprintf_chk(char *b,int f,size_t sl,const char *fmt,va_list ap){(void)f;(void)sl;return vsprintf(b,fmt,ap);}
int __sprintf_chk(char *b,int f,size_t sl,const char *fmt,...){va_list ap;va_start(ap,fmt);int r=vsprintf(b,fmt,ap);va_end(ap);return r;}
void __FD_SET_chk(int fd, fd_set *s, size_t sz){(void)sz;FD_SET(fd,s);}
int  __FD_ISSET_chk(int fd, fd_set *s, size_t sz){(void)sz;return FD_ISSET(fd,s);}
long long strtoll_l(const char *s,char **e,int b,void *l){(void)l;return strtoll(s,e,b);}
unsigned long long strtoull_l(const char *s,char **e,int b,void *l){(void)l;return strtoull(s,e,b);}
struct cmsghdr *__cmsg_nxthdr(struct msghdr *mh, struct cmsghdr *cmsg){
  struct cmsghdr *ret=(struct cmsghdr*)((char*)cmsg + CMSG_ALIGN(cmsg->cmsg_len));
  return (char*)ret+sizeof(struct cmsghdr) > (char*)mh->msg_control + mh->msg_controllen ? 0 : ret;
}

/* ---- C++ 线程退出回调 / emutls ---- */
static pthread_key_t s_dtors_key; static pthread_once_t s_once=PTHREAD_ONCE_INIT;
struct dtor_node{ void(*fn)(void*); void *obj; struct dtor_node *next; };
static void run_dtors(void *p){ struct dtor_node *n=(struct dtor_node*)p; while(n){ struct dtor_node *x=n; n=n->next; x->fn(x->obj); free(x);} }
static void init_key(void){ pthread_key_create(&s_dtors_key, run_dtors); }
int __cxa_thread_atexit_impl(void(*fn)(void*), void *obj, void *dso){
  (void)dso; pthread_once(&s_once, init_key);
  struct dtor_node *n=(struct dtor_node*)malloc(sizeof *n);
  if(!n) return -1; n->fn=fn; n->obj=obj; n->next=(struct dtor_node*)pthread_getspecific(s_dtors_key);
  pthread_setspecific(s_dtors_key, n); return 0;
}
struct __emutls_object { size_t size; size_t align; union { void *ptr; size_t off; } where; };
struct eq_entry { struct __emutls_object *obj; void *mem; struct eq_entry *next; };
static pthread_key_t s_tls_key; static pthread_once_t s_tls_once=PTHREAD_ONCE_INIT;
static void free_tls(void *p){ struct eq_entry *e=(struct eq_entry*)p; while(e){ struct eq_entry *n=e->next; free(e->mem); free(e); e=n; } }
static void init_tls(void){ pthread_key_create(&s_tls_key, free_tls); }
void *__emutls_get_address(struct __emutls_object *obj){
  pthread_once(&s_tls_once, init_tls);
  struct eq_entry *e=(struct eq_entry*)pthread_getspecific(s_tls_key);
  for(struct eq_entry *p=e;p;p=p->next) if(p->obj==obj) return p->mem;
  size_t sz = obj->size; if(!sz) sz=1;
  void *mem = aligned_alloc(16, (sz+15)&~(size_t)15);
  if(!mem) abort();
  memset(mem,0,sz);
  /* 拷贝 TLS 变量的静态初值（bionic emutls: where.ptr 指向初始化镜像） */
  if (obj->where.ptr) memcpy(mem, obj->where.ptr, sz);
  struct eq_entry *n=(struct eq_entry*)malloc(sizeof *n); n->obj=obj; n->mem=mem; n->next=e;
  pthread_setspecific(s_tls_key, n);
  return mem;
}

#define SLOT 256
#include <dlfcn.h>
static FILE *__mapf(FILE *f){
  char *p=(char*)f, *b=(char*)__sF;
  if(p>=b && p<b+3*SLOT){ int i=(int)((p-b)/SLOT); return (i==0?stdin:(i==1?stdout:stderr)); }
  return f;
}
static int (*R_vfprintf)(FILE*,const char*,va_list);
static size_t (*R_fwrite)(const void*,size_t,size_t,FILE*);
static int (*R_fputs)(const char*,FILE*);
static int (*R_fputc)(int,FILE*);
static int (*R_fflush)(FILE*);
static void __init_real(void){
  static int done;
  if(done) return; done=1;
  R_vfprintf=(int(*)(FILE*,const char*,va_list))dlsym(RTLD_NEXT,"vfprintf");
  R_fwrite=(size_t(*)(const void*,size_t,size_t,FILE*))dlsym(RTLD_NEXT,"fwrite");
  R_fputs=(int(*)(const char*,FILE*))dlsym(RTLD_NEXT,"fputs");
  R_fputc=(int(*)(int,FILE*))dlsym(RTLD_NEXT,"fputc");
  R_fflush=(int(*)(FILE*))dlsym(RTLD_NEXT,"fflush");
}
int fprintf(FILE *f,const char *fmt,...){ __init_real(); va_list ap; va_start(ap,fmt); int r=R_vfprintf(__mapf(f),fmt,ap); va_end(ap); return r; }
int vfprintf(FILE *f,const char *fmt,va_list ap){ __init_real(); return R_vfprintf(__mapf(f),fmt,ap); }
int fputs(const char *s,FILE *f){ __init_real(); return R_fputs(s,__mapf(f)); }
size_t fwrite(const void *p,size_t a,size_t b,FILE *f){ __init_real(); return R_fwrite(p,a,b,__mapf(f)); }
int fputc(int c,FILE *f){ __init_real(); return R_fputc(c,__mapf(f)); }
int fflush(FILE *f){ __init_real(); return R_fflush(f?__mapf(f):0); }

unsigned long shim_guard(void){ unsigned long tp; __asm__("mrs %0, tpidr_el0":"=r"(tp)); return *(unsigned long*)(tp+0x28); }
unsigned long shim_setguard(unsigned long v){ unsigned long tp; __asm__("mrs %0, tpidr_el0":"=r"(tp)); unsigned long o=*(unsigned long*)(tp+0x28); *(unsigned long*)(tp+0x28)=v; return o; }
void __stack_chk_fail(void){ unsigned long g=shim_guard(); fprintf(stderr,"@@CANARY_FAIL tp_guard=%#lx\n",g); abort(); }
