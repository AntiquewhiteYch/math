#!/usr/bin/env bash
# 查看远程服务状态（以 root 在服务器执行；由 pnpm run deploy:status 经 SSH 发送执行）
set -euo pipefail

APP_NAME='@@APP_NAME@@'
APP_USER='@@APP_USER@@'
REMOTE_DIR='@@REMOTE_DIR@@'
ENV_DIR='@@ENV_DIR@@'
ENV_FILE='@@ENV_FILE@@'
APP_PORT='@@APP_PORT@@'

CURRENT="$REMOTE_DIR/current"
RELEASES_DIR="$REMOTE_DIR/releases"
ENV_PATH="$ENV_DIR/$ENV_FILE"
HEALTH_FILE=""
cleanup() { if [ -n "$HEALTH_FILE" ]; then rm -f "$HEALTH_FILE"; fi; }
trap cleanup EXIT

section() { printf '\n== %s ==\n' "$*"; }
die() { printf '[错误] %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || die "查看状态需要 root（配置 ssh user=root）"
for bin in node; do
  command -v "$bin" >/dev/null 2>&1 || die "服务器缺少命令 $bin"
done
NODE_BIN=$(command -v node)

section "版本"
if [ -L "$CURRENT" ]; then
  echo "当前版本：$(basename "$(readlink "$CURRENT")")"
else
  echo "当前版本：未部署"
fi
rel_list=$(ls -1 "$RELEASES_DIR" 2>/dev/null | grep -E '^[0-9]{8}-[0-9]{6}$' | sort -r | tr '\n' ' ' || true)
echo "保留版本：${rel_list:-无}"
if [ -f "$ENV_PATH" ]; then
  echo "环境变量文件：$ENV_PATH（权限 $(stat -c '%a' "$ENV_PATH")，属主 $(stat -c '%U:%G' "$ENV_PATH")）"
else
  echo "环境变量文件：$ENV_PATH 缺失（请执行 pnpm run deploy:init）"
fi

section "PM2 进程（用户 $APP_USER）"
if id "$APP_USER" >/dev/null 2>&1; then
  APP_HOME=$(getent passwd "$APP_USER" | cut -d: -f6 || true)
  if [ -z "$APP_HOME" ] || [ "$APP_HOME" = "/nonexistent" ] || [ "$APP_HOME" = "/dev/null" ]; then
    APP_HOME="$REMOTE_DIR/home"
  fi
  PNPM_BIN=$(command -v pnpm || true)
  PM2_BIN=$(command -v pm2 || true)
  if [ -n "$PM2_BIN" ]; then
    APP_PATH="${NODE_BIN%/*}"
    if [ -n "$PNPM_BIN" ]; then APP_PATH="$APP_PATH:${PNPM_BIN%/*}"; fi
    APP_PATH="$APP_PATH:${PM2_BIN%/*}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
    runuser -u "$APP_USER" -- env HOME="$APP_HOME" PM2_HOME="$APP_HOME/.pm2" PATH="$APP_PATH" \
      "$PM2_BIN" status < /dev/null || true
  else
    echo "未找到 pm2 命令"
  fi
else
  echo "应用用户 $APP_USER 不存在（请执行 pnpm run deploy:init）"
fi

section "systemd 开机自启"
if [ -f "/etc/systemd/system/pm2-$APP_USER.service" ]; then
  echo "pm2-$APP_USER.service：$(systemctl is-enabled "pm2-$APP_USER" 2>/dev/null || echo '未知')（$(systemctl is-active "pm2-$APP_USER" 2>/dev/null || true)）"
else
  echo "未安装 pm2-$APP_USER.service（请执行 pnpm run deploy:init）"
fi

section "端口监听（127.0.0.1:$APP_PORT）"
if command -v ss >/dev/null 2>&1; then
  ss -ltnp 2>/dev/null | grep -E "[:.]${APP_PORT}[[:space:]]" || echo "端口 $APP_PORT 当前无监听"
else
  echo "无 ss 命令，跳过"
fi

section "健康检查"
HEALTH_FILE=$(mktemp /tmp/math-variant-health-XXXXXX.mjs)
cat > "$HEALTH_FILE" <<'MATH_VARIANT_HEALTH_EOF'
@@HEALTH_JS@@
MATH_VARIANT_HEALTH_EOF
if ! "$NODE_BIN" "$HEALTH_FILE" "$APP_PORT"; then
  echo "（服务可能尚未部署或未启动；可查看 pnpm run deploy:logs）"
fi

section "Nginx 配置"
NGINX_CONF=""
for d in /etc/nginx/sites-available /etc/nginx/conf.d; do
  if [ -f "$d/$APP_NAME.conf" ]; then NGINX_CONF="$d/$APP_NAME.conf"; break; fi
done
if [ -n "$NGINX_CONF" ]; then
  echo "配置文件：$NGINX_CONF"
  if [ -L "/etc/nginx/sites-enabled/$APP_NAME.conf" ] || [ -e "/etc/nginx/sites-enabled/$APP_NAME.conf" ]; then
    echo "启用状态：已启用（/etc/nginx/sites-enabled/$APP_NAME.conf 存在）"
  else
    echo "启用状态：未启用（暂不开放公网业务访问）"
  fi
else
  echo "尚未生成配置文件（请执行 pnpm run deploy:init）"
fi

section "服务器资源"
free -m 2>/dev/null | awk 'NR==1 || NR==2' || true
df -h / | tail -n 1 || true
