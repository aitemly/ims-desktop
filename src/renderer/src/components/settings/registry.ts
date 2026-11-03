import type { ComponentType } from 'react'
import type { AuthState } from '../../../../shared/auth'
import type { AppSettings } from '../../../../shared/settings'
import type { IconName } from '../Icon'
import { AccountLoginSection } from './AccountLoginSection'

export interface SettingsSectionContext {
  settings: AppSettings
  auth: AuthState
}

export interface SettingsSection {
  id: string
  title: string
  description?: string
  icon?: IconName
  order: number
  visible?: (context: SettingsSectionContext) => boolean
  Component: ComponentType
}

/** 前端扩展点：新增区块只需在此数组注册，抽屉与导航无需修改。 */
export const SETTINGS_SECTIONS: readonly SettingsSection[] = [
  {
    id: 'account',
    title: '账户与登录',
    description: '开启后，进入应用需要输入用户名和密码。',
    icon: 'settings',
    order: 100,
    Component: AccountLoginSection
  }
]
