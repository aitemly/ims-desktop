import { createLocalRpcServer } from '@ims/local-service'

interface ParentPortLike {
  on(event: 'message', listener: (event: { data: unknown }) => void): void
  postMessage(message: unknown): void
}

const parentPort = (process as unknown as { parentPort?: ParentPortLike }).parentPort
if (!parentPort) {
  throw new Error('local-service-child must be forked via Electron utilityProcess (process.parentPort missing)')
}

const allowTestHooks = process.argv.includes('--ims-local-service-test-hooks')
const child = createLocalRpcServer({
  postMessage: (message) => { parentPort.postMessage(message) },
  allowTestHooks,
  onExit: (code) => {
    // 先让 shutdown-ack / 响应经 IPC 发出，再退出子进程
    setTimeout(() => { process.exit(code) }, 20)
  }
})

parentPort.on('message', (event) => {
  child.handleMessage(event.data)
})

process.on('disconnect', () => {
  void child.handleParentDisconnect().finally(() => {
    setTimeout(() => process.exit(0), 20)
  })
})

process.on('uncaughtException', (error) => {
  console.error('[local-service-child] uncaughtException:', error)
})
