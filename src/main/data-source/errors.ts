/** 切换与调度失败的类型化错误；业务校验错误不使用它 */
export class DataSourceError extends Error {
  readonly code: string

  constructor(code: string, message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'DataSourceError'
    this.code = code
  }
}
