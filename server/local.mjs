// 本地联调：启动固定响应的模拟模型 + 服务端，不调用外部模型
Object.assign(process.env, {
  MODEL_URL: 'http://127.0.0.1:3219/mock',
  MODEL_KEY: 'local',
  MODEL_NAME: 'fixture',
  LOCAL_FIXTURE: '1'
})
await import('./mock.mjs')
await import('./server.mjs')
