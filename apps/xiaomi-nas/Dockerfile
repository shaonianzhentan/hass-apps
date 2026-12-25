ARG BUILD_FROM
FROM ${BUILD_FROM}

ARG BUILD_ARCH=aarch64
# libaxon.so 只有 arm64 版本，其它架构直接失败，避免产出跑不起来的镜像
RUN test "${BUILD_ARCH}" = "aarch64" || { echo "xiaomi-nas 仅支持 aarch64（当前 ${BUILD_ARCH}）" >&2; exit 1; }

# python3 跑业务层；gcc/musl-dev 只在下面那条 RUN 里临时装，编完即卸，不进最终镜像
RUN apk add --no-cache python3 tzdata ca-certificates curl

# 厂商二进制不进仓库，构建时从 Release 附件取；sha256 对不上就中断
ARG NATIVE_BASE_URL=https://github.com/shaonianzhentan/hass-apps/releases/download/xiaomi-nas-native-1.0.10.531
ARG AXON_SHA256=6e78bbe87fab614db7311ca342ba50add16d545d0835ffe1f5ffc81943dee661
ARG SODIUM_SHA256=c0dcd0cc890c59d79c53105da0829f22c0f7a7f2b6fe170269556e8209c904db

WORKDIR /opt/app
COPY app/ /opt/app/
COPY native/ /opt/native/

# 1) 取 libaxon.so / libsodium.so（本地已放则直接用），逐个校验 sha256
# 2) 临时装编译工具链，编译 bionic -> musl 垫片与 RPC 回调桥，编完立刻卸掉
# 3) 摆好 libaxon 依赖的 bionic 库名（libc.so / libdl.so / libm.so 全部指向 musl libc）
RUN set -eux; \
    apk add --no-cache --virtual .build gcc musl-dev; \
    cd /opt/native; \
    for f in libaxon.so libsodium.so; do \
        [ -s "$f" ] || curl -fsSL --retry 3 -o "$f" "${NATIVE_BASE_URL}/$f"; \
    done; \
    echo "${AXON_SHA256}  libaxon.so" | sha256sum -c -; \
    echo "${SODIUM_SHA256}  libsodium.so" | sha256sum -c -; \
    gcc -O2 -fPIC -shared -o libbionic_compat.so shim.c -ldl -lpthread; \
    gcc -O2 -fPIC -shared -o libcb.so cb.c; \
    mkdir -p /opt/native/lib; \
    cp libaxon.so libsodium.so libbionic_compat.so libcb.so /opt/native/lib/; \
    cp /lib/libc.musl-*.so.1 /opt/native/lib/libc.so; \
    ln -sf libc.so /opt/native/lib/libdl.so; \
    ln -sf libc.so /opt/native/lib/libm.so; \
    rm -f /opt/native/libc.so /opt/native/libsodium.so /opt/native/libaxon.so /opt/native/libbionic_compat.so /opt/native/libcb.so; \
    apk del --no-network .build

ENV LANG=C.UTF-8 \
    TZ=Asia/Shanghai \
    PORT=8109 \
    DATA_DIR=/data \
    NATIVE_DIR=/opt/native/lib \
    LD_LIBRARY_PATH=/opt/native/lib \
    LD_PRELOAD=/opt/native/lib/libbionic_compat.so

# musl 加载器启动时会自读 /etc/ld-musl-<arch>.path 搜索共享库。
# 一旦这个文件存在，加载器就只按它列的目录找，默认的 /lib:/usr/local/lib:/usr/lib
# 会失效（缺了它们连 libpython3.12.so 都加载不到）。所以必须把默认路径原样带上，
# 厂商库目录放在最后，避免覆盖系统库。
RUN printf '/lib:/usr/local/lib:/usr/lib:/opt/native/lib\n' > /etc/ld-musl-aarch64.path

EXPOSE 8109
# 再显式 export 一次，双保险：s6 起进程时 ENV 可能丢失
CMD ["sh", "-c", "export LD_LIBRARY_PATH=/opt/native/lib LD_PRELOAD=/opt/native/lib/libbionic_compat.so; exec python3 -u /opt/app/main.py"]
