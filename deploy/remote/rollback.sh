#!/usr/bin/env bash
# 手动回滚（以 root 在服务器执行；由 pnpm run deploy:rollback 经 SSH 发送执行）
# 默认回退到当前版本的上一版；也可用 --to <版本号> 指定；--list 只列版本
set -euo pipefail

APP_NAME='@@APP_NAME@@'
APP_USER='@@APP_USER@@'
REMOTE_DIR='@@REMOTE_DIR@@'
ENV_DIR='@@ENV_DIR@@'
ENV_FILE='@@ENV_FILE@@'
APP_PORT='@@APP_PORT@@'
LIST='@@LIST@@'
REQUESTED_ID='@@REQUESTED_ID@@'

CURRENT="$REMOTE_DIR/current"
RELEASES_DIR="$REMOTE_DIR/releases"
ENV_PATH="$ENV_DIR/$ENV_FILE"
HEALTH_FILE=""
cleanup() { if [ -n "$HEALTH_FILE" ]; then rm -f "$HEALTH_FILE"; fi; }
trap cleanup EXIT
die() { printf '\n[错误] %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || die "回滚需要 root 执行（请在 deploy.config.json 中将 user 设为 root）"
id "$APP_USER" >/dev/null 2>&1 || die "应用用户 $APP_USER 不存在，请先执行 pnpm run deploy:init"
[ -d "$RELEASES_DIR" ] || die "项目目录未初始化，请先执行 pnpm run deploy:init"
for bin in node pnpm pm2 runuser mktemp; do
  command -v "$bin" >/dev/null 2>&1 || die "服务器缺少命令 $bin"
done

CURRENT_NAME=""
if [ -L "$CURRENT" ]; then
  CURRENT_NAME=$(basename "$(readlink "$CURRENT")")
  if [ ! -d "$RELEASES_DIR/$CURRENT_NAME" ]; then CURRENT_NAME=""; fi
fi

mapfile -t RELS < <(ls -1 "$RELEASES_DIR" 2>/dev/null | grep -E '^[0-9]{8}-[0-9]{6}$' | sort -r || true)
if [ "${#RELS[@]}" -eq 0 ]; then
  die "没有可用版本（$RELEASES_DIR 为空，请先执行 pnpm run deploy）"
fi

if [ "$LIST" = "1" ]; then
  echo "可用版本（* 为当前版本，按时间从新到旧）："
  for r in "${RELS[@]}"; do
    if [ "$r" = "$CURRENT_NAME" ]; then
      echo "  * $r"
    else
      echo "    $r"
    fi
  done
  exit 0
fi

[ -f "$ENV_PATH" ] || die "环境变量文件 $ENV_PATH 不存在，请检查是否执行过 pnpm run deploy:init"

TARGET_ID="$REQUESTED_ID"
if [ -z "$TARGET_ID" ]; then
  found=0
  for r in "${RELS[@]}"; do
    if [ "$found" = "1" ]; then
      TARGET_ID="$r"
      break
    fi
    if [ "$r" = "$CURRENT_NAME" ]; then found=1; fi
  done
  if [ -z "$TARGET_ID" ] && [ -z "$CURRENT_NAME" ]; then
    TARGET_ID="${RELS[0]}"
  fi
  [ -n "$TARGET_ID" ] || die "没有更早的版本可回滚（当前版本 $CURRENT_NAME 已是最早保留版本）；可用 --to <版本> 指定，或 --list 查看"
fi
[ "$TARGET_ID" != "$CURRENT_NAME" ] || die "版本 $TARGET_ID 已是当前版本"
[ -d "$RELEASES_DIR/$TARGET_ID" ] || die "版本 $TARGET_ID 不存在；可用 --list 查看"

APP_HOME=$(getent passwd "$APP_USER" | cut -d: -f6 || true)
if [ -z "$APP_HOME" ] || [ "$APP_HOME" = "/nonexistent" ] || [ "$APP_HOME" = "/dev/null" ]; then
  APP_HOME="$REMOTE_DIR/home"
fi
[ -d "$APP_HOME" ] || die "应用用户主目录不存在：$APP_HOME"

NODE_BIN=$(command -v node)
PNPM_BIN=$(command -v pnpm)
PM2_BIN=$(command -v pm2)
for p in "$NODE_BIN" "$PNPM_BIN" "$PM2_BIN"; do
  case "$p" in
    /root/*) die "$p 位于 /root 下，应用用户无法执行；请安装到公共路径" ;;
  esac
done
APP_PATH="${NODE_BIN%/*}:${PNPM_BIN%/*}:${PM2_BIN%/*}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

HEALTH_FILE=$(mktemp /tmp/math-variant-health-XXXXXX.mjs)
cat > "$HEALTH_FILE" <<'MATH_VARIANT_HEALTH_EOF'
@@HEALTH_JS@@
MATH_VARIANT_HEALTH_EOF

restart_pm2() {
  runuser -u "$APP_USER" -- env HOME="$APP_HOME" PM2_HOME="$APP_HOME/.pm2" PATH="$APP_PATH" \
    ENV_FILE="$ENV_PATH" PORT="$APP_PORT" \
    bash -c 'cd "$1" || exit 1; "$2" delete "$3" >/dev/null 2>&1 || true; "$2" start ecosystem.config.cjs && "$2" save' \
    _ "$CURRENT" "$PM2_BIN" "$APP_NAME" < /dev/null
}

wait_health() {
  local i=0
  while [ "$i" -lt 30 ]; do
    if "$NODE_BIN" "$HEALTH_FILE" "$APP_PORT" >/dev/null 2>&1; then
      return 0
    fi
    i=$((i + 1))
    sleep 1
  done
  return 1
}

echo "回滚：${CURRENT_NAME:-（当前无版本）} -> $TARGET_ID"
ln -sfn "releases/$TARGET_ID" "$CURRENT.tmp"
mv -Tf "$CURRENT.tmp" "$CURRENT"

if restart_pm2 && wait_health; then
  "$NODE_BIN" "$HEALTH_FILE" "$APP_PORT"
  echo "回滚完成：当前版本 $TARGET_ID"
  exit 0
fi

"$NODE_BIN" "$HEALTH_FILE" "$APP_PORT" >&2 || true
echo "[错误] 目标版本 $TARGET_ID 启动或健康检查失败" >&2
if [ -n "$CURRENT_NAME" ] && [ -d "$RELEASES_DIR/$CURRENT_NAME" ]; then
  echo "尝试切回原版本 $CURRENT_NAME ..." >&2
  ln -sfn "releases/$CURRENT_NAME" "$CURRENT.tmp"
  mv -Tf "$CURRENT.tmp" "$CURRENT"
  if restart_pm2 && wait_health; then
    echo "已切回原版本 $CURRENT_NAME 且健康检查通过" >&2
  else
    echo "切回原版本 $CURRENT_NAME 后仍未通过健康检查，请查看 pnpm run deploy:logs" >&2
  fi
fi
exit 1
