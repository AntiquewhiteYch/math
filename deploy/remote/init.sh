#!/usr/bin/env bash
# 首次初始化（以 root 在服务器执行；由 pnpm run deploy:init 经 SSH 发送执行）
# 可重复执行：已存在的用户、目录、环境变量文件、Nginx 配置、systemd 服务都不会被覆盖
set -euo pipefail

APP_NAME='@@APP_NAME@@'
APP_USER='@@APP_USER@@'
REMOTE_DIR='@@REMOTE_DIR@@'
ENV_DIR='@@ENV_DIR@@'
ENV_FILE='@@ENV_FILE@@'
APP_PORT='@@APP_PORT@@'

log() { printf '\n==> %s\n' "$*"; }
ok() { printf '  [完成] %s\n' "$*"; }
info() { printf '  - %s\n' "$*"; }
die() { printf '\n[错误] %s\n' "$*" >&2; exit 1; }

TMP_NGINX=""
cleanup() { if [ -n "$TMP_NGINX" ]; then rm -f "$TMP_NGINX" || true; fi; }
trap cleanup EXIT

[ "$(id -u)" -eq 0 ] || die "初始化需要 root 权限（请在 deploy.config.json 中把 user 设为 root）"

log "1/6 检查服务器环境"
for bin in node pnpm pm2 nginx tar runuser systemctl base64 mktemp cmp install; do
  command -v "$bin" >/dev/null 2>&1 || die "缺少命令 $bin，请先安装后重试"
done
NODE_BIN=$(command -v node)
PNPM_BIN=$(command -v pnpm)
PM2_BIN=$(command -v pm2)
NODE_MAJOR=$("$NODE_BIN" -p "process.versions.node.split('.')[0]")
[ "$NODE_MAJOR" -ge 22 ] || die "Node.js 版本过低（当前 $("$NODE_BIN" -v)），需要 Node.js 22+（项目要求 24+）"
for p in "$NODE_BIN" "$PNPM_BIN" "$PM2_BIN"; do
  case "$p" in
    /root/*) die "$p 位于 /root 下，非 root 应用用户无法执行；请把 Node.js / pnpm / PM2 安装到公共路径（如 /usr/bin 或 /usr/local/bin）" ;;
  esac
done
ok "node $("$NODE_BIN" -v)"
ok "pnpm $("$PNPM_BIN" -v 2>/dev/null || echo '已安装')"
ok "pm2 $("$PM2_BIN" -v 2>/dev/null | tail -n 1 || echo '已安装')"
ok "nginx $(nginx -v 2>&1 | sed 's#^nginx/##')"

log "2/6 创建/检查独立应用用户 $APP_USER"
if id "$APP_USER" >/dev/null 2>&1; then
  ok "用户 $APP_USER 已存在，保持原样"
else
  useradd --system --user-group --home-dir "$REMOTE_DIR/home" --shell /bin/bash "$APP_USER"
  ok "已创建系统用户 $APP_USER（非 root，仅用于运行服务）"
fi
APP_GROUP=$(id -gn "$APP_USER")
APP_HOME=$(getent passwd "$APP_USER" | cut -d: -f6 || true)
if [ -z "$APP_HOME" ] || [ "$APP_HOME" = "/nonexistent" ] || [ "$APP_HOME" = "/dev/null" ]; then
  APP_HOME="$REMOTE_DIR/home"
  info "现有用户主目录不可用，PM2 数据目录改用 $APP_HOME"
fi

log "3/6 创建项目目录与共享日志目录"
if [ -d "$REMOTE_DIR" ]; then
  info "$REMOTE_DIR 已存在，保留已有内容"
fi
mkdir -p "$REMOTE_DIR" "$REMOTE_DIR/releases" "$REMOTE_DIR/shared/logs" "$APP_HOME"
chown "$APP_USER:$APP_GROUP" "$REMOTE_DIR" "$REMOTE_DIR/releases" "$REMOTE_DIR/shared" "$REMOTE_DIR/shared/logs" "$APP_HOME"
chmod 755 "$REMOTE_DIR" "$REMOTE_DIR/releases" "$REMOTE_DIR/shared" "$APP_HOME"
chmod 750 "$REMOTE_DIR/shared/logs"
ok "项目目录 $REMOTE_DIR（releases/ 存放版本，current 指向当前版本，shared/logs 持久化运行日志）"

if command -v ss >/dev/null 2>&1 && ss -ltn 2>/dev/null | grep -Eq "[:.]${APP_PORT}[[:space:]]"; then
  info "注意：端口 $APP_PORT 当前已被监听，若与已有服务冲突请在 deploy.config.json 修改 appPort 后重新初始化"
fi

log "4/6 准备独立环境变量存储目录（不覆盖已有文件）"
mkdir -p "$ENV_DIR"
chown root:"$APP_GROUP" "$ENV_DIR"
chmod 750 "$ENV_DIR"
ENV_PATH="$ENV_DIR/$ENV_FILE"
if [ -e "$ENV_PATH" ] || [ -L "$ENV_PATH" ]; then
  ok "$ENV_PATH 已存在，保留原文件不覆盖"
  if [ -f "$ENV_PATH" ] && [ ! -L "$ENV_PATH" ]; then
    perm=$(stat -c '%a' "$ENV_PATH")
    case "$perm" in
      ?00|??0) : ;;
      *) info "警告：$ENV_PATH 当前权限为 $perm，建议 chmod 640 $ENV_PATH（仅 root 与应用用户可读）" ;;
    esac
  fi
else
  cat > "$ENV_PATH" <<'MATH_VARIANT_ENV_EOF'
@@ENV_TEMPLATE@@
MATH_VARIANT_ENV_EOF
  chown root:"$APP_GROUP" "$ENV_PATH"
  chmod 640 "$ENV_PATH"
  ok "已生成 $ENV_PATH 模板（权限 640 root:$APP_GROUP；请自行填写 MODEL_KEY）"
fi

log "5/6 准备 Nginx 反向代理配置（只生成，不启用）"
NGINX_DIR=/etc/nginx/sites-available
[ -d "$NGINX_DIR" ] || NGINX_DIR=/etc/nginx/conf.d
[ -d "$NGINX_DIR" ] || die "未找到 /etc/nginx/sites-available 或 /etc/nginx/conf.d，请检查 Nginx 安装"
NGINX_CONF="$NGINX_DIR/$APP_NAME.conf"
TMP_NGINX=$(mktemp /tmp/math-variant-nginx-XXXXXX)
cat > "$TMP_NGINX" <<'MATH_VARIANT_NGINX_EOF'
@@NGINX_CONF@@
MATH_VARIANT_NGINX_EOF
if [ -e "$NGINX_CONF" ] || [ -L "$NGINX_CONF" ]; then
  if cmp -s "$TMP_NGINX" "$NGINX_CONF"; then
    ok "$NGINX_CONF 已存在且内容一致，跳过"
  else
    cp "$TMP_NGINX" "$NGINX_CONF.new"
    chmod 644 "$NGINX_CONF.new"
    info "$NGINX_CONF 已存在且内容不同，未覆盖；新配置写入 $NGINX_CONF.new 供手动比对"
  fi
else
  install -m 644 "$TMP_NGINX" "$NGINX_CONF"
  ok "已生成 $NGINX_CONF（未启用）"
fi
rm -f "$TMP_NGINX"
TMP_NGINX=""
ENABLED=/etc/nginx/sites-enabled/$APP_NAME.conf
if [ -e "$ENABLED" ] || [ -L "$ENABLED" ]; then
  info "检测到 $ENABLED 已存在（未改动）；Nginx 可能已对外提供服务，请自行确认"
else
  info "未创建 $ENABLED，未重载 Nginx：暂不开放公网业务访问（启用方式见 docs/部署说明.md）"
fi

log "6/6 配置 PM2 进程管理及开机自启"
APP_PATH="${NODE_BIN%/*}:${PNPM_BIN%/*}:${PM2_BIN%/*}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
runuser -u "$APP_USER" -- env HOME="$APP_HOME" PATH="$APP_PATH" "$NODE_BIN" -v >/dev/null 2>&1 || die "应用用户 $APP_USER 无法执行 node（$NODE_BIN）"
runuser -u "$APP_USER" -- env HOME="$APP_HOME" PATH="$APP_PATH" "$PNPM_BIN" -v >/dev/null 2>&1 || die "应用用户 $APP_USER 无法执行 pnpm（$PNPM_BIN）"
runuser -u "$APP_USER" -- env HOME="$APP_HOME" PATH="$APP_PATH" "$PM2_BIN" -v >/dev/null 2>&1 || die "应用用户 $APP_USER 无法执行 pm2（$PM2_BIN）"
UNIT=/etc/systemd/system/pm2-$APP_USER.service
if [ -f "$UNIT" ]; then
  ok "systemd 服务 pm2-$APP_USER 已存在，保持原样"
else
  env PATH="$APP_PATH" "$PM2_BIN" startup systemd -u "$APP_USER" --hp "$APP_HOME" >/dev/null 2>&1 || true
  if [ -f "$UNIT" ]; then
    ok "已创建 systemd 服务 pm2-$APP_USER（开机自启）"
  else
    info "未能自动创建 $UNIT，请手动执行：pm2 startup systemd -u $APP_USER --hp $APP_HOME"
  fi
fi
if [ -f "$UNIT" ]; then
  systemctl enable "pm2-$APP_USER" >/dev/null 2>&1 || true
  if systemctl is-enabled "pm2-$APP_USER" >/dev/null 2>&1; then
    ok "已启用开机自启 pm2-$APP_USER"
  else
    info "开机自启未启用成功，请检查：systemctl status pm2-$APP_USER"
  fi
fi
# 初始化 PM2 保存文件（此时还没有应用；首次部署后会再次 pm2 save 记录 math-variant）
runuser -u "$APP_USER" -- env HOME="$APP_HOME" PM2_HOME="$APP_HOME/.pm2" PATH="$APP_PATH" "$PM2_BIN" save --force >/dev/null 2>&1 || true

log "初始化完成（可重复执行，不会覆盖已有配置）"
cat <<SUMMARY
  - 应用用户：$APP_USER（非 root）
  - 项目目录：$REMOTE_DIR
  - 环境变量：$ENV_PATH（模板，请自行填写 MODEL_KEY）
  - Nginx 配置：$NGINX_CONF（已生成，未启用）
  - PM2 开机自启：pm2-$APP_USER
SUMMARY
