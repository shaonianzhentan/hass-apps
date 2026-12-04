ARG BUILD_FROM
FROM ${BUILD_FROM}

ARG BUILD_ARCH=amd64

ENV DEBIAN_FRONTEND=noninteractive \
    TZ=Asia/Shanghai

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      chromium \
      xvfb \
      x11vnc \
      novnc \
      websockify \
      fonts-noto-cjk \
      fonts-noto-color-emoji \
      ca-certificates \
      tzdata \
      curl \
      tini \
      procps \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /opt/app
COPY app/ ./

RUN npm install --omit=dev --no-audit --no-fund

ENV DATA_DIR=/data \
    PORT=8765 \
    VNC_PORT=8766 \
    DISPLAY=:99 \
    NOVNC_DIR=/usr/share/novnc \
    SCREEN_WIDTH=1280 \
    SCREEN_HEIGHT=800 \
    CHROMIUM_BIN=/usr/bin/chromium

EXPOSE 8765 8766

CMD ["/usr/bin/tini", "--", "node", "/opt/app/server.js"]
