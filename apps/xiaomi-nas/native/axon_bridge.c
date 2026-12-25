/* 小米 P2P SDK（libaxon.so）的独立运行时桥进程（arm64 / bionic）。
 *
 * 为什么要有这个进程：
 *   libaxon.so 是 Android arm64 二进制，依赖 bionic（libc/libdl/libm）。
 *   Home Assistant 加载项里跑的是 musl 的 python3，把 bionic 库硬塞进 musl 进程会
 *   在 axon_set_log_path 直接段错误（pthread/mutex/TLS 布局二进制级不兼容，补垫片无解）。
 *   所以 SDK 放进独立进程、用 Android 自带的 bionic 运行时（linker64 + libc/libm/libdl）跑，
 *   python 只通过本机 TCP 给它供云端签名结果。
 *
 * 数据流：
 *   libaxon 起隧道时回调 my_rpc("/app/nas/miss_get_vendor", body)
 *     -> talk() 把 "path\nbody" 发给 python 的 RPC 服务（127.0.0.1:<rpc_port>）
 *     -> python 用已登录的小米账号签名请求云端，把 JSON 应答写回
 *     -> 这里调 axon_rpc_process() 回灌给 SDK
 *   SDK 打洞成功后 axon_portmap(handle, NULL, <dev_port>) 拿到本机回环端口，
 *     把 {state,port,ports:{<dev_port>:<local_port>}} 写进 status 文件供 python 轮询。
 *
 * 多端口：设备上需要同时访问两个口（5000 = WebDAV 数据，443 = LuCI 控制口，
 * 用来读 WebDAV 口令）。同一个 handle 上可以多次 portmap，所以 dev_port 支持
 * 逗号分隔的列表，例如 "443,5000"。
 *
 * 编译：见同目录 build.sh（NDK r26d, aarch64-linux-android29-clang）
 * 运行：/system/bin/linker64 /opt/native/axon_bridge <did> <model> <rpc_port> [dev_ports] [status] [log]
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <signal.h>
#include <dlfcn.h>
#include <errno.h>
#include <time.h>
#include <pthread.h>
#include <sys/socket.h>
#include <netinet/in.h>
#include <arpa/inet.h>

typedef void *(*fn_connect)(const char *, void *, void *);
typedef int (*fn_portmap)(void *, void *, int);
typedef void (*fn_settype)(const char *);
typedef void (*fn_setlog)(const char *, int);
typedef int (*rpcproc_t)(void *, const char *, unsigned short);

#define LIB_PATH "/system/lib64/libaxon.so"
#define REPLY_MAX (256 * 1024)
#define PORTMAP_TRIES 150   /* 150 * 2s = 300s，P2P 打洞实测 20~90s */

#define MAX_PORTS 8

static rpcproc_t g_rpcproc = NULL;
static volatile int g_state = 0;
static volatile int g_port = 0;              /* 第一个映射成功的本机端口（兼容旧字段） */
static volatile sig_atomic_t g_stop = 0;
static int g_rpc_port = 39001;
static int g_nports = 1;
static int g_dev_ports[MAX_PORTS] = {5000};
static volatile int g_local_ports[MAX_PORTS] = {0};
static char g_status[512] = "/data/axon-status.json";

static void on_signal(int sig) { (void)sig; g_stop = 1; }

/* 原子写状态文件：先写 .tmp 再 rename，python 侧不会读到半截 JSON */
static void write_status(void) {
    char tmp[600];
    char map[256];
    int off = 0;
    map[0] = 0;
    for (int i = 0; i < g_nports; i++) {
        if (g_local_ports[i] <= 0) continue;
        off += snprintf(map + off, sizeof map - off, "%s\"%d\":%d",
                        off ? "," : "", g_dev_ports[i], g_local_ports[i]);
        if (off >= (int)sizeof map - 32) break;
    }
    snprintf(tmp, sizeof tmp, "%s.tmp", g_status);
    FILE *f = fopen(tmp, "w");
    if (!f) return;
    fprintf(f, "{\"state\":%d,\"port\":%d,\"ports\":{%s},\"pid\":%d,\"ts\":%ld}\n",
            g_state, g_port, map, (int)getpid(), (long)time(NULL));
    fclose(f);
    rename(tmp, g_status);
}

/* 一次 RPC 往返：连 python 的 RPC 服务，发 "path\nbody"，读到 EOF 为止。
 * 必须 shutdown(SHUT_WR)，否则对端 recv 等不到结束、两边互等（踩过这个坑）。 */
static int talk(const char *path, const char *body, char *out, int outsz) {
    int fd = socket(AF_INET, SOCK_STREAM, 0);
    if (fd < 0) return -1;
    struct sockaddr_in a;
    memset(&a, 0, sizeof a);
    a.sin_family = AF_INET;
    a.sin_port = htons((unsigned short)g_rpc_port);
    a.sin_addr.s_addr = htonl(0x7f000001);
    if (connect(fd, (void *)&a, sizeof a) < 0) {
        fprintf(stderr, "[bridge] RPC 连不上 127.0.0.1:%d (%s)\n", g_rpc_port, strerror(errno));
        close(fd);
        return -1;
    }
    size_t need = strlen(path) + 1 + strlen(body) + 1;
    char *req = malloc(need);
    if (!req) { close(fd); return -1; }
    int n = snprintf(req, need, "%s\n%s", path, body ? body : "");
    int tot = 0;
    if (n > 0) {
        int sent = 0;
        while (sent < n) {
            int w = (int)send(fd, req + sent, n - sent, 0);
            if (w <= 0) break;
            sent += w;
        }
        shutdown(fd, SHUT_WR);
        int r;
        while ((r = (int)recv(fd, out + tot, outsz - tot - 1, 0)) > 0) {
            tot += r;
            if (tot >= outsz - 1) break;
        }
    }
    out[tot] = 0;
    free(req);
    close(fd);
    return tot;
}

/* SDK 在它自己的线程里回调；应答必须从这个线程用 axon_rpc_process 回灌 */
static int my_rpc(void *rid, void *a2, void *a3, void *a4, void *a5) {
    (void)a4; (void)a5;
    const char *path = a2 ? (const char *)a2 : "";
    const char *body = a3 ? (const char *)a3 : "";
    char *reply = malloc(REPLY_MAX);
    if (!reply) return 0;
    int n = talk(path, body, reply, REPLY_MAX);
    fprintf(stderr, "[bridge] rpc %s -> %d bytes\n", path, n);
    if (n > 0 && g_rpcproc) {
        int r = ((rpcproc_t)g_rpcproc)(rid, reply, (unsigned short)n);
        fprintf(stderr, "[bridge] reply r=%d\n", r);
    }
    free(reply);
    return 0;
}

static int my_state(int s) {
    g_state = s;
    fprintf(stderr, "[bridge] state=%d\n", s);
    write_status();
    return 0;
}

int main(int argc, char **argv) {
    if (argc < 4) {
        fprintf(stderr, "usage: axon_bridge <did> <model> <rpc_port> [dev_ports] [status] [log]\n");
        return 64;
    }
    const char *did = argv[1];
    const char *model = argv[2];
    g_rpc_port = atoi(argv[3]);
    if (argc > 4) {
        /* 逗号分隔的设备端口列表，例如 "443,5000" */
        char buf[128];
        snprintf(buf, sizeof buf, "%s", argv[4]);
        g_nports = 0;
        for (char *p = buf; p && *p && g_nports < MAX_PORTS; ) {
            char *comma = strchr(p, ',');
            if (comma) *comma = 0;
            int v = atoi(p);
            if (v > 0 && v < 65536) {
                g_dev_ports[g_nports] = v;
                g_local_ports[g_nports] = 0;
                g_nports++;
            }
            p = comma ? comma + 1 : NULL;
        }
        if (g_nports == 0) {
            g_dev_ports[0] = 5000;
            g_nports = 1;
        }
    }
    if (argc > 5) snprintf(g_status, sizeof g_status, "%s", argv[5]);
    const char *log_path = argc > 6 ? argv[6] : "/data/axon.log";

    signal(SIGTERM, on_signal);
    signal(SIGINT, on_signal);
    signal(SIGPIPE, SIG_IGN);

    void *h = dlopen(LIB_PATH, RTLD_NOW | RTLD_GLOBAL);
    if (!h) {
        fprintf(stderr, "[bridge] dlopen %s 失败: %s\n", LIB_PATH, dlerror());
        return 1;
    }
    fn_setlog setlog = (fn_setlog)dlsym(h, "axon_set_log_path");
    fn_settype settype = (fn_settype)dlsym(h, "axon_set_device_type");
    fn_connect axconnect = (fn_connect)dlsym(h, "axon_connect");
    fn_portmap portmap = (fn_portmap)dlsym(h, "axon_portmap");
    g_rpcproc = (rpcproc_t)dlsym(h, "axon_rpc_process");
    if (!setlog || !settype || !axconnect || !portmap || !g_rpcproc) {
        fprintf(stderr, "[bridge] libaxon 导出符号不全\n");
        return 1;
    }

    if (setlog) setlog(log_path, 0);
    settype("nas_win");

    char cfg[1024];
    snprintf(cfg, sizeof cfg,
             "{\"did\":\"%s\",\"tunnels\":[{\"type\":\"miss\",\"params\":{\"did\":\"%s\",\"model\":\"%s\"}}]}",
             did, did, model);
    write_status();
    void *handle = axconnect(cfg, (void *)my_rpc, (void *)my_state);
    fprintf(stderr, "[bridge] axon_connect handle=%p\n", handle);
    if (!handle) {
        fprintf(stderr, "[bridge] axon_connect 返回空句柄\n");
        return 2;
    }

    /* 打洞就绪前 portmap 只会返回 <=0，靠重试等；state 不可靠（实测恒为 0）。
     * 每轮把所有端口都试一次，全部映射成功才退出循环。 */
    for (int i = 0; i < PORTMAP_TRIES && !g_stop; i++) {
        int pending = 0;
        for (int k = 0; k < g_nports; k++) {
            if (g_local_ports[k] > 0) continue;
            int lp = portmap(handle, NULL, g_dev_ports[k]);
            if (lp > 0) {
                g_local_ports[k] = lp;
                if (g_port <= 0) g_port = lp;
                fprintf(stderr, "[bridge] portmap %d -> 127.0.0.1:%d (try %d)\n", g_dev_ports[k], lp, i);
                write_status();
            } else {
                pending++;
            }
        }
        if (pending == 0) break;
        sleep(2);
    }
    {
        int pending = 0;
        for (int k = 0; k < g_nports; k++) if (g_local_ports[k] <= 0) pending++;
        if (pending > 0)
            fprintf(stderr, "[bridge] 还有 %d 个端口映射超时（%ds）\n", pending, PORTMAP_TRIES * 2);
    }
    write_status();

    /* SDK 必须常驻：进程一退隧道就断 */
    while (!g_stop) {
        sleep(2);
        write_status();
    }
    fprintf(stderr, "[bridge] 收到退出信号，结束\n");
    return 0;
}
