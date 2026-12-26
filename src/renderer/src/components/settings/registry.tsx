import type { ComponentType } from 'react'
import type { AuthState } from '../../../../shared/auth'
import type { AppSettings } from '../../../../shared/settings'
import type { IconName } from '../Icon'
import { AccountLoginSection } from './AccountLoginSection'
import { RemoteConnectionPanel } from '../remote/RemoteConnectionPanel'
import { MigrationPanel } from '../remote/MigrationPanel'
import { AboutUpdateSection } from './AboutUpdateSection'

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

function RemoteSettingsSection() {
  return (
    <>
      <RemoteConnectionPanel variant="settings" />
      <MigrationPanel />
    </>
  )
}

/** 前端扩展点：新增区块只需在此数组注册，设置页与导航无需修改。 */
export const SETTINGS_SECTIONS: readonly SettingsSection[] = [
  {
    id: 'account',
    title: '账户与登录',
    description: '开启后，进入应用需要输入用户名和密码。',
    icon: 'settings',
    order: 100,
    Component: AccountLoginSection
  },
  {
    id: 'remote',
    title: '数据与远端服务',
    description: '配置远端服务、管理远端登录并执行本地到远端的首次迁移；首次迁移后两端数据独立。',
    icon: 'box',
    order: 200,
    Component: RemoteSettingsSection
  },
  {
    id: 'about',
    title: '版本与更新',
    description: '查看当前版本、检查新版本并手动下载安装更新。',
    icon: 'help',
    order: 300,
    Component: AboutUpdateSection
  }
]
