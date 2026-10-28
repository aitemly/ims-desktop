export const AUTH_CHANNELS = {
  getSession: 'auth:get-session',
  login: 'auth:login',
  changePassword: 'auth:change-password',
  logout: 'auth:logout',
  sessionChanged: 'auth:session-changed'
} as const

export interface LoginRequest {
  username: string
  password: string
}

export interface ChangePasswordRequest {
  currentPassword: string
  newPassword: string
  confirmPassword: string
}

export type AuthSession =
  | { status: 'unauthenticated' }
  | { status: 'password-change-required'; username: 'admin' }
  | { status: 'authenticated'; username: 'admin' }

export type AuthErrorCode =
  | 'INVALID_CREDENTIALS'
  | 'INVALID_INPUT'
  | 'PASSWORD_MISMATCH'
  | 'PASSWORD_UNCHANGED'
  | 'UNAUTHENTICATED'

export type AuthFailure = {
  ok: false
  error: {
    code: AuthErrorCode
    message: string
    field?: 'username' | 'currentPassword' | 'newPassword' | 'confirmPassword'
  }
}

export type AuthResult<T> = { ok: true; value: T } | AuthFailure
export type AuthenticatedSession = Extract<AuthSession, { status: 'authenticated' }>
export type LoginSession = Exclude<AuthSession, { status: 'unauthenticated' }>

export interface AuthBridge {
  getSession(): Promise<AuthSession>
  login(input: LoginRequest): Promise<AuthResult<LoginSession>>
  changePassword(input: ChangePasswordRequest): Promise<AuthResult<AuthenticatedSession>>
  logout(): Promise<{ status: 'unauthenticated' }>
  onSessionChanged(listener: (session: AuthSession) => void): () => void
}
