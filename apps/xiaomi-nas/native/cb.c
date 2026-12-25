#include <stdio.h>
#include <string.h>
/* RPC / 状态回调桥：SDK 在 C 线程里回调，回复也必须从 C 侧发起 */
volatile int g_rpc_hits=0, g_state_hits=0, g_state=0;
void *g_rid=0;
char g_path[512], g_body[8192];

int my_rpc(void *a1, void *a2, void *a3, void *a4, void *a5){
  g_rpc_hits++; g_rid=a1;
  memset(g_path,0,sizeof g_path); memset(g_body,0,sizeof g_body);
  if(a2) { strncpy(g_path,(char*)a2,sizeof g_path-1); }
  if(a3) { strncpy(g_body,(char*)a3,sizeof g_body-1); }
  fprintf(stderr,"[CB] rpc#%d rid=%p path=%s body=%.200s\n",g_rpc_hits,a1,g_path,g_body);
  return 0;
}
int my_state(int s){ g_state_hits++; g_state=s; fprintf(stderr,"[CB] state=%d\n", s); return 0; }

/* 取状态用函数而不是直接读数据符号：某些 musl/ld 组合下 dlsym 不到 .bss 变量 */
int cb_hits(void){ return g_rpc_hits; }
int cb_state(void){ return g_state; }
const char *cb_path(void){ return g_path; }
const char *cb_body(void){ return g_body; }

typedef int (*rpcproc_t)(void*, const char*, unsigned short);
int do_reply(void* fn, const char* s, int n){
  if(!g_rid) { fprintf(stderr,"[CB] no rid\n"); return -1; }
  int r = ((rpcproc_t)fn)(g_rid, s, (unsigned short)n);
  fprintf(stderr,"[CB] replied rid=%p n=%d r=%d\n", g_rid, n, r);
  return r;
}
