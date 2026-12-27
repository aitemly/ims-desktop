/**
 * 统一的 API 结果与错误语义。
 *
 * 设置类与凭据类通道（`settings:*`、`auth:set-credentials`）用返回值表达预期失败，
 * 不抛异常；业务通道（`goods:*`、`goods-transfer:*`）仍由 `protectedHandle` 抛异常。
 * 语义与设计文档第 5 章一致，可直接映射到未来的 REST 响应体。
 */
export type ApiErrorCode =
  | 'INVALID_INPUT' // 类型/范围/必填不合法
  | 'UNKNOWN_SECTION' // patch 中出现未注册的节
  | 'UNKNOWN_FIELD' // patch 中出现未注册的字段
  | 'READ_ONLY_FIELD' // 试图写派生字段（username / credentialConfigured）
  | 'CREDENTIALS_NOT_SET' // 未设置凭据却要开启登录
  | 'INVALID_CREDENTIALS' // 登录失败 / currentPassword 错误
  | 'PASSWORD_MISMATCH' // password !== confirmPassword
  | 'PASSWORD_UNCHANGED' // 新密码与当前密码相同
  | 'UNAUTHENTICATED' // 需要登录但本窗口无有效会话
  | 'LOGIN_DISABLED' // 未开启密码登录时调用登录
  | 'UPDATE_UNAVAILABLE' // 当前环境或状态下不支持该更新操作 / 更新失败

export interface ApiFailure {
  ok: false
  error: { code: ApiErrorCode; message: string; path?: string }
}

export type ApiResult<T> = { ok: true; value: T } | ApiFailure

// 兼容旧命名
export type AuthResult<T> = ApiResult<T>
export type SettingsResult<T> = ApiResult<T>
