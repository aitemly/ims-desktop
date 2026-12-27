import { releaseTagUrl, type UpdateProgress, type UpdateState } from '../../shared/update'

const SEMVER_PATTERN = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/

interface ParsedSemver {
  major: number
  minor: number
  patch: number
  prerelease: string[] | null
}

function parseSemver(value: string): ParsedSemver | null {
  const match = SEMVER_PATTERN.exec(value.trim())
  if (!match) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split('.') : null
  }
}

/** 仅用于展示/提示层面的防御性比较；正式比较由 electron-updater 完成 */
export function isNewerVersion(current: string, candidate: string): boolean {
  const a = parseSemver(current)
  const b = parseSemver(candidate)
  if (!a || !b) return false
  for (const key of ['major', 'minor', 'patch'] as const) {
    if (b[key] !== a[key]) return b[key] > a[key]
  }
  if (a.prerelease === null && b.prerelease === null) return false
  if (a.prerelease === null) return false
  if (b.prerelease === null) return true
  const length = Math.max(a.prerelease.length, b.prerelease.length)
  for (let i = 0; i < length; i += 1) {
    const left = a.prerelease[i]
    const right = b.prerelease[i]
    if (left === right) continue
    if (left === undefined) return false
    if (right === undefined) return true
    const leftNum = /^\d+$/.test(left) ? Number(left) : null
    const rightNum = /^\d+$/.test(right) ? Number(right) : null
    if (leftNum !== null && rightNum !== null) return rightNum > leftNum
    if (leftNum !== null) return true
    if (rightNum !== null) return false
    return right > left
  }
  return false
}

const MAX_RELEASE_NOTES_LENGTH = 4000

export function normalizeReleaseNotes(notes: unknown): string | null {
  let text: string
  if (typeof notes === 'string') {
    text = notes
  } else if (Array.isArray(notes)) {
    text = notes
      .map((item) => (item && typeof item === 'object' && 'note' in item ? String((item as { note?: unknown }).note ?? '') : ''))
      .filter((note) => note.trim().length > 0)
      .join('\n\n')
  } else {
    return null
  }
  const trimmed = text.trim()
  if (!trimmed) return null
  return trimmed.length > MAX_RELEASE_NOTES_LENGTH ? `${trimmed.slice(0, MAX_RELEASE_NOTES_LENGTH)}…` : trimmed
}

export function describeUpdateError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error ?? '')
  const detail = raw.replace(/\s+/g, ' ').trim()
  const lower = detail.toLowerCase()
  if (/sha512|checksum|hash.*(mismatch|fail)|not equal/.test(lower)) {
    return '更新包校验未通过，已放弃安装，请重新下载。'
  }
  if (/code signature|signature|codesign|err_codesign/.test(lower)) {
    return '更新包签名校验失败：当前安装包可能未使用同一证书签名。请前往发布页手动下载安装。'
  }
  if (/enotfound|eai_again|etimedout|econnreset|econnrefused|network|socket hang up|fetch failed/.test(lower)) {
    return '无法连接更新服务器，请检查网络后重试。'
  }
  if (/404|not found|no published versions|latest.*yml/.test(lower)) {
    return '暂未找到可用的更新包（可能尚未发布或发布未完成）。'
  }
  if (/request timed out|timeout/.test(lower)) {
    return '连接更新服务器超时，请稍后重试。'
  }
  return detail ? `更新失败：${detail.slice(0, 200)}` : '更新失败，请稍后重试。'
}

/** 仅允许 loopback HTTP/HTTPS 覆盖更新源，避免环境变量把更新源指向任意主机 */
export function isAllowedLoopbackFeedUrl(value: string | undefined): string | null {
  if (!value || !value.trim()) return null
  try {
    const url = new URL(value.trim())
    const loopbackHosts = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])
    if ((url.protocol === 'http:' || url.protocol === 'https:') && loopbackHosts.has(url.hostname)) {
      return url.toString().replace(/\/$/, '')
    }
  } catch {
    // 非法 URL 按不启用处理
  }
  return null
}

export type UpdateEvent =
  | { type: 'check-started'; trigger: 'auto' | 'manual' }
  | { type: 'update-available'; version: string; releaseNotes: unknown; checkedAt: string }
  | { type: 'update-not-available'; checkedAt: string }
  | { type: 'download-started' }
  | { type: 'download-progress'; progress: UpdateProgress }
  | { type: 'update-downloaded' }
  | { type: 'error'; message: string; action: 'check' | 'download'; silent: boolean }

export function createInitialUpdateState(
  currentVersion: string,
  supported: boolean,
  unsupportedReason: string | null = null
): UpdateState {
  return {
    currentVersion,
    status: supported ? 'idle' : 'unsupported',
    supported,
    unsupportedReason: supported ? null : (unsupportedReason ?? '当前环境不支持自动更新'),
    availableVersion: null,
    releaseNotes: null,
    releaseUrl: null,
    progress: null,
    error: null,
    lastFailedAction: null,
    lastCheckTrigger: null,
    lastCheckedAt: null
  }
}

export function reduceUpdateState(state: UpdateState, event: UpdateEvent): UpdateState {
  switch (event.type) {
    case 'check-started':
      return {
        ...state,
        status: 'checking',
        releaseNotes: state.status === 'available' ? state.releaseNotes : null,
        availableVersion: state.status === 'available' ? state.availableVersion : null,
        releaseUrl: state.status === 'available' ? state.releaseUrl : null,
        progress: null,
        error: null,
        lastFailedAction: null,
        lastCheckTrigger: event.trigger
      }
    case 'update-available':
      return {
        ...state,
        status: 'available',
        availableVersion: event.version,
        releaseNotes: normalizeReleaseNotes(event.releaseNotes),
        releaseUrl: releaseTagUrl(event.version),
        progress: null,
        error: null,
        lastFailedAction: null,
        lastCheckedAt: event.checkedAt
      }
    case 'update-not-available':
      return {
        ...state,
        status: 'up-to-date',
        availableVersion: null,
        releaseNotes: null,
        releaseUrl: null,
        progress: null,
        error: null,
        lastFailedAction: null,
        lastCheckedAt: event.checkedAt
      }
    case 'download-started':
      return {
        ...state,
        status: 'downloading',
        progress: { percent: 0, bytesPerSecond: 0, transferred: 0, total: 0 },
        error: null,
        lastFailedAction: null
      }
    case 'download-progress':
      return { ...state, status: 'downloading', progress: event.progress }
    case 'update-downloaded':
      return { ...state, status: 'downloaded', error: null, lastFailedAction: null }
    case 'error': {
      if (event.silent) {
        // 自动检查失败不打扰用户；若卡在 checking 则退回 idle
        return state.status === 'checking' ? { ...state, status: 'idle' } : state
      }
      return {
        ...state,
        status: 'error',
        error: event.message,
        lastFailedAction: event.action,
        progress: null
      }
    }
  }
}
