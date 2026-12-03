ARG BUILD_FROM
FROM ${BUILD_FROM}

ARG BUILD_ARCH=amd64
ARG FRPC_VERSION=0.72.0

RUN apk add --no-cache bash curl tar tzdata ca-certificates

WORKDIR /opt/app
COPY app/ ./

RUN set -eux; \
    case "${BUILD_ARCH}" in \
      amd64) farch="amd64" ;; \
      aarch64) farch="arm64" ;; \
      armv7) farch="arm" ;; \
      *) echo "unsupported arch ${BUILD_ARCH}"; exit 1 ;; \
    esac; \
    mkdir -p /opt/frpc/bin; \
    curl -fsSL "https://github.com/fatedier/frp/releases/download/v${FRPC_VERSION}/frp_${FRPC_VERSION}_linux_${farch}.tar.gz" -o /tmp/frp.tar.gz; \
    tar -xzf /tmp/frp.tar.gz -C /tmp; \
    cp "/tmp/frp_${FRPC_VERSION}_linux_${farch}/frpc" /opt/frpc/bin/frpc; \
    chmod +x /opt/frpc/bin/frpc; \
    printf '%s' "${FRPC_VERSION}" > /opt/frpc/version; \
    rm -rf /tmp/frp*

ENV FRPC_BUILTIN_BIN=/opt/frpc/bin/frpc \
    FRPC_BUILTIN_VERSION_FILE=/opt/frpc/version \
    DATA_DIR=/data \
    PORT=8099 \
    TZ=Asia/Shanghai

EXPOSE 8099
CMD ["node", "/opt/app/server.js"]
