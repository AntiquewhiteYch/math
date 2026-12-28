#!/usr/bin/env bash
# 日常部署（以 root 在服务器执行；由 pnpm run deploy 经 SSH 发送执行）
# 流程：解压新版本 → 非 root 用户安装生产依赖 → 切换 current → 非 root 用户 PM2 启动/重启 → 健康检查
# 任何一步失败：保留上一版本并自动回滚（切换前失败则只清理新版本目录，不影响线上）
set -euo pipefail

APP_NAME='@@APP_NAME@@'
APP_USER='@@APP_USER@@'
REMOTE_DIR='@@REMOTE_DIR@@'
ENV_DIR='@@ENV_DIR@@'
ENV_FILE='@@ENV_FILE@@'
APP_PORT='@@APP_PORT@@'
KEEP_RELEASES='@@KEEP_RELEASES@@'
RELEASE_ID='@@RELEASE_ID@@'
BUNDLE='@@BUNDLE_PATH@@'

CURRENT="$REMOTE_DIR/current"
RELEASES_DIR="$REMOTE_DIR/releases"
TARGET="$RELEASES_DIR/$RELEASE_ID"
ENV_PATH="$ENV_DIR/$ENV_FILE"

log() { printf '\n==> %s\n' "$*"; }
info() { printf '  - %s\n' "$*"; }
err() { printf '\n[错误] %s\n' "$*" >&2; }
fail() { err "$*"; exit 1; }

HEALTH_FILE=""
SUCCESS=0
SWITCHED=0
PREV_RELEASE=""
APP_HOME=""
APP_PATH=""
NODE_BIN=""
PNPM_BIN=""
PM2_BIN=""

write_health_file() {
  HEALTH_FILE=$(mktemp /tmp/math-variant-health-XXXXXX.mjs)
  cat > "$HEALTH_FILE" <<'MATH_VARIANT_HEALTH_EOF'
@@HEALTH_JS@@
MATH_VARIANT_HEALTH_EOF
}

# 以非 root 应用用户通过 PM2 启动/重启（从 current 指向的版本运行）；环境变量文件由 ecosystem 通过 ENV_FILE 传入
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

rollback() {
  if [ -n "$PREV_RELEASE" ] && [ -d "$RELEASES_DIR/$PREV_RELEASE" ]; then
    err "开始回滚到上一版本 releases/$PREV_RELEASE"
    ln -sfn "releases/$PREV_RELEASE" "$CURRENT.tmp" || true
    mv -Tf "$CURRENT.tmp" "$CURRENT" || true
    rm -rf "$TARGET" || true
    SWITCHED=0
    if restart_pm2 && wait_health; then
      err "回滚完成：已恢复上一版本 $PREV_RELEASE，健康检查通过"
    else
      err "回滚后服务仍未通过健康检查，请执行 pnpm run deploy:logs 排查"
    fi
  else
    err "没有可回退的上一版本（首次部署），已停止服务并清理失败版本"
    runuser -u "$APP_USER" -- env HOME="$APP_HOME" PM2_HOME="$APP_HOME/.pm2" PATH="$APP_PATH" \
      "$PM2_BIN" delete "$APP_NAME" >/dev/null 2>&1 || true
    rm -rf "$TARGET" || true
    if [ -L "$CURRENT" ]; then rm -f "$CURRENT" || true; fi
    SWITCHED=0
  fi
}

prune_releases() {
  local current_name name n=0
  current_name=$(basename "$(readlink "$CURRENT")")
  while IFS= read -r name; do
    [[ "$name" =~ ^[0-9]{8}-[0-9]{6}$ ]] || continue
    n=$((n + 1))
    if [ "$name" = "$current_name" ]; then continue; fi
    if [ "$n" -gt "$KEEP_RELEASES" ]; then
      rm -rf "${RELEASES_DIR:?}/$name"
      info "已清理旧版本 $name"
    fi
  done < <(ls -1 "$RELEASES_DIR" | sort -r)
}

on_exit() {
  local code=$?
  trap - EXIT
  rm -f "$BUNDLE" 2>/dev/null || true
  if [ -n "$HEALTH_FILE" ]; then rm -f "$HEALTH_FILE" 2>/dev/null || true; fi
  if [ "$SUCCESS" != "1" ]; then
    if [ "$SWITCHED" = "1" ]; then
      rollback
    elif [ -n "$TARGET" ] && [ -d "$TARGET" ]; then
      rm -rf "$TARGET"
      err "已清理失败的新版本目录 $TARGET，线上版本未受影响"
    fi
  fi
  exit "$code"
}
trap on_exit EXIT

[ "$(id -u)" -eq 0 ] || fail "远程部署需要 root 执行（请在 deploy.config.json 中将 user 设为 root）"
[ -f "$BUNDLE" ] || fail "未找到上传包 $BUNDLE"
for bin in node pnpm pm2 runuser tar base64 mktemp; do
  command -v "$bin" >/dev/null 2>&1 || fail "服务器缺少命令 $bin"
done
id "$APP_USER" >/dev/null 2>&1 || fail "应用用户 $APP_USER 不存在，请先执行 pnpm run deploy:init"
[ -d "$RELEASES_DIR" ] && [ -d "$REMOTE_DIR/shared/logs" ] || fail "项目目录未初始化，请先执行 pnpm run deploy:init"
[ -f "$ENV_PATH" ] || fail "环境变量文件 $ENV_PATH 不存在，请先执行 pnpm run deploy:init 并填写 MODEL_KEY"
[ ! -e "$TARGET" ] || fail "版本目录已存在：$TARGET（请稍后重试）"

APP_HOME=$(getent passwd "$APP_USER" | cut -d: -f6 || true)
if [ -z "$APP_HOME" ] || [ "$APP_HOME" = "/nonexistent" ] || [ "$APP_HOME" = "/dev/null" ]; then
  APP_HOME="$REMOTE_DIR/home"
fi
[ -d "$APP_HOME" ] || fail "应用用户主目录不存在：$APP_HOME"
APP_GROUP=$(id -gn "$APP_USER")

NODE_BIN=$(command -v node)
PNPM_BIN=$(command -v pnpm)
PM2_BIN=$(command -v pm2)
for p in "$NODE_BIN" "$PNPM_BIN" "$PM2_BIN"; do
  case "$p" in
    /root/*) fail "$p 位于 /root 下，应用用户无法执行；请安装到公共路径" ;;
  esac
done
APP_PATH="${NODE_BIN%/*}:${PNPM_BIN%/*}:${PM2_BIN%/*}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

runuser -u "$APP_USER" -- env HOME="$APP_HOME" PATH="$APP_PATH" "$NODE_BIN" -v >/dev/null 2>&1 || fail "应用用户 $APP_USER 无法执行 node（$NODE_BIN）"
runuser -u "$APP_USER" -- env HOME="$APP_HOME" PATH="$APP_PATH" "$PNPM_BIN" -v >/dev/null 2>&1 || fail "应用用户 $APP_USER 无法执行 pnpm（$PNPM_BIN）"
runuser -u "$APP_USER" -- env HOME="$APP_HOME" PATH="$APP_PATH" "$PM2_BIN" -v >/dev/null 2>&1 || fail "应用用户 $APP_USER 无法执行 pm2（$PM2_BIN）"

if ! grep -Eq '^[[:space:]]*(MODEL_KEY|DEEPSEEK_API_KEY)[[:space:]]*=[[:space:]]*[^[:space:]#]' "$ENV_PATH"; then
  info "提示：$ENV_PATH 尚未填写 MODEL_KEY，部署后页面会显示「未配置模型」（不影响部署流程）"
fi

write_health_file

log "解压新版本 releases/$RELEASE_ID"
mkdir -p "$TARGET"
chown "$APP_USER:$APP_GROUP" "$TARGET"
tar -xzf "$BUNDLE" -C "$TARGET"
chown -R "$APP_USER:$APP_GROUP" "$TARGET"
# 发布包来自 Windows（文件模式 666/目录 777），统一收紧为：属主可读写、其他用户不可访问
chmod -R u=rwX,g=rX,o= "$TARGET"
ln -sfn "$REMOTE_DIR/shared/logs" "$TARGET/logs"
for f in server/server.mjs server/prompts/analyze.md server/schemas/analyze.json dist/index.html package.json pnpm-lock.yaml ecosystem.config.cjs; do
  [ -f "$TARGET/$f" ] || fail "发布包缺少必要文件：$f"
done

log "安装生产依赖（非 root 用户 $APP_USER，pnpm install --prod --frozen-lockfile）"
if ! runuser -u "$APP_USER" -- env HOME="$APP_HOME" PM2_HOME="$APP_HOME/.pm2" PATH="$APP_PATH" CI=1 \
  bash -c 'cd "$1" && "$2" install --prod --frozen-lockfile --reporter=append-only' _ "$TARGET" "$PNPM_BIN" < /dev/null; then
  fail "生产依赖安装失败"
fi

log "切换 current 指向 releases/$RELEASE_ID"
if [ -L "$CURRENT" ]; then
  prev=$(basename "$(readlink "$CURRENT")")
  if [ -d "$RELEASES_DIR/$prev" ]; then PREV_RELEASE="$prev"; fi
fi
ln -sfn "releases/$RELEASE_ID" "$CURRENT.tmp"
mv -Tf "$CURRENT.tmp" "$CURRENT"
SWITCHED=1

log "以非 root 用户 $APP_USER 通过 PM2 启动/重启服务"
restart_pm2 || fail "PM2 启动失败"

log "健康检查（前端页面、静态资源、后端 /api/variant-tasks）"
if ! wait_health; then
  "$NODE_BIN" "$HEALTH_FILE" "$APP_PORT" || true
  fail "健康检查未通过"
fi
"$NODE_BIN" "$HEALTH_FILE" "$APP_PORT"

SUCCESS=1
prune_releases || info "旧版本清理失败（不影响当前版本）"
log "部署成功：当前版本 releases/$RELEASE_ID"
if [ -n "$PREV_RELEASE" ]; then
  info "上一版本保留在 releases/$PREV_RELEASE，可执行 pnpm run deploy:rollback 手动回滚"
fi
