// 测试专用桩：替代 peer dependency '@deepseek-ai/dsh-tools'。
// 真实包随 DSH 宿主分发（app.asar 内），plain node 进程解析不到；
// index.js 只把 defineTool(...) 的返回值原样交给 ctx.tools.register，
// 所以恒等桩在装配测试里与真实包行为等价（工具注册/执行契约由 stub ctx 承接）。
// 本文件只在测试进程里经 module.register 钩子生效，不落 node_modules、不影响生产解析。
export function defineTool(def) {
  return def
}
