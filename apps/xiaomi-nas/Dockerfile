ARG BUILD_FROM
FROM ${BUILD_FROM}

ARG BUILD_ARCH=aarch64
# libaxon.so 只有 arm64 版本，其它架构直接失败，避免产出跑不起来的镜像
RUN test "${BUILD_ARCH}" = "aarch64" || { echo "xiaomi-nas 仅支持 aarch64（当前 ${BUILD_ARCH}）" >&2; exit 1; }

# python3 跑业务层；curl 只在构建期取厂商二进制用
# openssl 用来生成 Ed25519 密钥对/CSR 并读取证书到期时间（见 app/cert.py）
RUN apk add --no-cache python3 tzdata ca-certificates curl openssl

# 厂商二进制不进仓库，构建时从 Release 附件取；sha256 对不上就中断
ARG NATIVE_BASE_URL=https://github.com/shaonianzhentan/hass-apps/releases/download/xiaomi-nas-native-1.0.10.531
ARG AXON_SHA256=6e78bbe87fab614db7311ca342ba50add16d545d0835ffe1f5ffc81943dee661
ARG SODIUM_SHA256=c0dcd0cc890c59d79c53105da0829f22c0f7a7f2b6fe170269556e8209c904db

WORKDIR /opt/app
COPY app/ /opt/app/
COPY native/ /opt/native/

# 运行时布局（关键，别改）：
#   libaxon.so 是 Android arm64 二进制，只认 bionic 运行时，且桥进程按 /system/lib64/libaxon.so 打开它。
#   所以 bionic（linker64 + libc/libm/libdl，随仓库带在 native/bionic/）和厂商库一起摆进 /system，
#   与容器自身的 musl 完全隔离：musl 只搜 /lib /usr/lib，不会误加载这里的库；
#   musl 的 python 也永远不去 dlopen libaxon（那是桥进程的事）。
RUN set -eux; \
    cd /opt/native; \
    for f in libaxon.so libsodium.so; do \
        [ -s "$f" ] || curl -fsSL --retry 3 -o "$f" "${NATIVE_BASE_URL}/$f"; \
    done; \
    echo "${AXON_SHA256}  libaxon.so" | sha256sum -c -; \
    echo "${SODIUM_SHA256}  libsodium.so" | sha256sum -c -; \
    mkdir -p /system/bin /system/lib64; \
    cp bionic/bin/linker64 /system/bin/linker64; \
    cp bionic/lib64/libc.so bionic/lib64/libm.so bionic/lib64/libdl.so /system/lib64/; \
    cp libaxon.so libsodium.so /system/lib64/; \
    chmod 755 /system/bin/linker64 /opt/native/axon_bridge; \
    rm -f libaxon.so libsodium.so; \
    ls -l /system/lib64

ENV LANG=C.UTF-8 \
    TZ=Asia/Shanghai \
    PORT=8109 \
    DATA_DIR=/data \
    NATIVE_DIR=/opt/native

EXPOSE 8109 5005
CMD ["python3", "-u", "/opt/app/main.py"]
