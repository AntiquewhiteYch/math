#!/usr/bin/env bash
# 查看远程日志（以 root 在服务器执行；由 pnpm run deploy:logs 经 SSH 发送执行）
set -euo pipefail

APP_NAME='@@APP_NAME@@'
APP_USER='@@APP_USER@@'
REMOTE_DIR='@@REMOTE_DIR@@'
LINES='@@LINES@@'
FOLLOW='@@FOLLOW@@'
SOURCE='@@SOURCE@@'

if [ "$(id -u)" -ne 0 ]; then
  echo "[错误] 查看日志需要 root（配置 ssh user=root）" >&2
  exit 1
fi

if [ "$SOURCE" = "runs" ]; then
  F="$REMOTE_DIR/shared/logs/runs.jsonl"
  if [ ! -f "$F" ]; then
    echo "未找到业务过程日志：$F（还没有处理过请求，或尚未部署）"
    exit 0
  fi
  echo "== 业务过程日志 $F（最近 $LINES 行）=="
  if [ "$FOLLOW" = "1" ]; then
    tail -n "$LINES" -f "$F" < /dev/null
  else
    tail -n "$LINES" "$F"
  fi
  exit 0
fi

APP_HOME=$(getent passwd "$APP_USER" | cut -d: -f6 2>/dev/null || true)
if [ -z "$APP_HOME" ] || [ "$APP_HOME" = "/nonexistent" ] || [ "$APP_HOME" = "/dev/null" ]; then
  APP_HOME="$REMOTE_DIR/home"
fi
OUT="$APP_HOME/.pm2/logs/$APP_NAME-out.log"
ERR="$APP_HOME/.pm2/logs/$APP_NAME-error.log"
FILES=()
if [ -f "$OUT" ]; then FILES+=("$OUT"); fi
if [ -f "$ERR" ]; then FILES+=("$ERR"); fi
if [ "${#FILES[@]}" -eq 0 ]; then
  echo "未找到 PM2 日志（$OUT / $ERR）。服务可能尚未部署，可执行 pnpm run deploy:status 查看。"
  echo "提示：业务过程日志（每次请求的事件）在 $REMOTE_DIR/shared/logs/runs.jsonl，可用 pnpm run deploy:logs -- --runs 查看。"
  exit 0
fi
echo "== PM2 日志（最近 $LINES 行）=="
if [ "$FOLLOW" = "1" ]; then
  echo "（持续跟踪中，按 Ctrl+C 退出；业务过程日志可用 pnpm run deploy:logs -- --runs）"
  tail -n "$LINES" -f "${FILES[@]}" < /dev/null
else
  tail -n "$LINES" "${FILES[@]}"
  echo
  echo "提示：业务过程日志在 $REMOTE_DIR/shared/logs/runs.jsonl，可用 pnpm run deploy:logs -- --runs 查看。"
fi
