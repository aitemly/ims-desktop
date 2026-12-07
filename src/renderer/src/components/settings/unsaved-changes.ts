import { createContext, useContext, useEffect, useRef } from 'react'

export interface UnsavedChangesGuard {
  /** 当前是否还有未提交的输入 */
  hasUnsavedChanges(): boolean
}

export type RegisterUnsavedChangesGuard = (guard: UnsavedChangesGuard) => () => void

/** 抽屉关闭前向各区块确认是否还有未保存的输入；null 表示不在抽屉内（区块独立渲染时）。 */
export const UnsavedChangesContext = createContext<RegisterUnsavedChangesGuard | null>(null)

/** 区块声明「我有未保存输入」，抽屉的关闭按钮与 Esc 会在关闭前先弹确认。 */
export function useUnsavedChangesGuard(hasUnsavedChanges: boolean): void {
  const register = useContext(UnsavedChangesContext)
  const dirtyRef = useRef(hasUnsavedChanges)
  dirtyRef.current = hasUnsavedChanges
  useEffect(() => {
    if (!register) return
    return register({ hasUnsavedChanges: () => dirtyRef.current })
  }, [register])
}
