import { utilityProcess } from 'electron'
import type { LocalProcessTransport, LocalProcessTransportFactory } from './rpc-client'

export interface ElectronLocalProcessTransportOptions {
  readonly entryPath: string
  readonly enableTestHooks?: boolean
}

/**
 * Electron utilityProcess 传输适配：可信子进程入口路径由 Electron 主进程显式传入。
 * 子进程日志管道持续消费防止管道缓冲区满阻塞；不开放业务环境凭据给子进程命令行。
 */
export function createElectronLocalProcessTransportFactory(options: ElectronLocalProcessTransportOptions): LocalProcessTransportFactory {
  return () => {
    const args: string[] = []
    if (options.enableTestHooks) args.push('--ims-local-service-test-hooks')
    const child = utilityProcess.fork(options.entryPath, args, {
      serviceName: 'ims-local-service',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env }
    })

    const drain = (stream: NodeJS.ReadableStream | null, isError: boolean) => {
      stream?.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf8').trimEnd()
        if (!text) return
        if (isError) console.error('[ims-local-service child]', text)
        else console.log('[ims-local-service child]', text)
      })
    }
    drain(child.stdout, false)
    drain(child.stderr, true)

    return {
      get pid() { return child.pid },
      postMessage: (message: unknown) => {
        child.postMessage(message)
      },
      kill: () => {
        try { child.kill() } catch { /* 已退出 */ }
      },
      onMessage: (listener) => {
        const fn = (msg: unknown) => { listener(msg) }
        child.on('message', fn)
        return () => { child.off('message', fn) }
      },
      onExit: (listener) => {
        const fn = (code: number) => { listener(code) }
        child.once('exit', fn)
        return () => { child.off('exit', fn) }
      },
      onError: (listener) => {
        const fn = (...args: unknown[]) => {
          const first = args[0]
          listener(first instanceof Error ? first : new Error(String(first ?? 'utility process error')))
        }
        child.on('error', fn as never)
        return () => { child.off('error', fn as never) }
      }
    } satisfies LocalProcessTransport
  }
}
