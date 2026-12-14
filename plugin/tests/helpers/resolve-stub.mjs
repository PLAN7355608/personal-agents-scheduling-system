// module.register 钩子：只把 '@deepseek-ai/dsh-tools' 重定向到测试桩，其余 specifier 原样放行。
// 作用域 = 调用 register() 的那个测试进程；生产 DSH 进程不受影响。
export async function resolve(specifier, context, nextResolve) {
  if (specifier === '@deepseek-ai/dsh-tools') {
    return { url: new URL('./dsh-tools-stub.mjs', import.meta.url).href, shortCircuit: true }
  }
  return nextResolve(specifier, context)
}
