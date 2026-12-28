// PM2 进程守护配置：pnpm pm2:start 启动；进程异常退出自动拉起
// 启动前确保 3000（或 PORT 指定的端口）未被占用，例如先停掉 pnpm start 起的服务
// 服务器部署（scripts/deploy.mjs）会设置 ENV_FILE 指向独立目录的环境变量文件；本地不设置时服务仍读项目根目录 .env
const envFile = process.env.ENV_FILE
module.exports = {
  apps: [
    {
      name: 'math-variant',
      script: 'server/server.mjs',
      cwd: __dirname,
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      restart_delay: 2000,      // 崩溃后等 2 秒再拉起，避免端口占用时疯狂重启
      min_uptime: '5s',         // 稳定运行 5 秒才算启动成功
      max_restarts: 10,         // 5 秒内连续崩溃超过 10 次就停止重启并标红
      max_memory_restart: '300M',
      time: true,
      env: {
        PORT: process.env.PORT || '3000',
        ...(envFile ? {ENV_FILE: envFile} : {})
      }
    }
  ]
}
