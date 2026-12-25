#!/bin/sh
# 交叉编译 bionic 侧的桥进程 axon_bridge（arm64）。
# 仓库里已经带了编好的产物，只有改了 axon_bridge.c 才需要重跑。
#
# NDK r26d（国内镜像很快）：
#   curl -fsSL -o /tmp/ndk.zip https://mirrors.cloud.tencent.com/AndroidSDK/android-ndk-r26d-linux.zip
#   unzip -q /tmp/ndk.zip -d /tmp/ndk
set -e
NDK=${NDK:-/tmp/ndk/android-ndk-r26d}
CC="$NDK/toolchains/llvm/prebuilt/linux-x86_64/bin/aarch64-linux-android29-clang"
[ -x "$CC" ] || { echo "找不到 $CC，用 NDK=... 指定 NDK 根目录" >&2; exit 1; }
cd "$(dirname "$0")"
"$CC" -O2 -fPIE -pie -Wall -Wextra -o axon_bridge axon_bridge.c -ldl
file axon_bridge 2>/dev/null || true
ls -l axon_bridge
