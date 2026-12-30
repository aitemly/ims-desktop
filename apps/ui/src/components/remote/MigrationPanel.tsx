import { useCallback, useEffect, useState } from 'react'
import type { DataSource } from '@ims/contracts'
import type { MigrationPrecheckInfo, MigrationResult, MigrationState } from '@ims/contracts'
import { ConfirmDialog } from '../ConfirmDialog'
import { useRemote } from './RemoteProvider'
import { useAdapter } from '../../context/adapter'

const PHASE_LABELS: Record<MigrationState['phase'], string> = {
  idle: '待开始',
  precheck: '正在检查远端目标',
  snapshot: '正在生成本地只读快照',
  uploading: '正在上传分片与图片',
  committing: '正在提交并核验',
  completed: '迁移已完成',
  failed: '迁移尚未完成',
  cancelled: '迁移已取消'
}

export function MigrationPanel() {
  const adapter = useAdapter()
  const { state: remoteState } = useRemote()
  const [dataSourceActive, setDataSourceActive] = useState<DataSource | null>(null)
  const [remoteAvailable, setRemoteAvailable] = useState(false)
  const [migration, setMigration] = useState<MigrationState | null>(null)
  const [precheckInfo, setPrecheckInfo] = useState<MigrationPrecheckInfo | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [errorText, setErrorText] = useState<string | null>(null)
  const [confirm, setConfirm] = useState<{ kind: 'cancel' } | { kind: 'abandon'; batchId: string } | null>(null)

  useEffect(() => {
    let active = true
    void adapter.business.dataSource.getState().then((state) => {
      if (!active) return
      setDataSourceActive(state.active)
      setRemoteAvailable(state.availableSources.remote)
    }).catch(() => undefined)
    const unsubscribe = adapter.business.dataSource.onChanged((state) => {
      if (!active) return
      setDataSourceActive(state.active)
      setRemoteAvailable(state.availableSources.remote)
    })
    return () => { active = false; unsubscribe() }
  }, [])

  useEffect(() => {
    let active = true
    void adapter.business.migration?.getState().then((state) => {
      if (active && state) setMigration(state)
    }).catch(() => undefined)
    const unsubscribe = adapter.business.migration?.onChanged((state) => {
      if (active) setMigration(state)
    })
    return () => { active = false; unsubscribe?.() }
  }, [])

  const applyResult = useCallback((result: MigrationResult<MigrationState> | undefined): boolean => {
    if (!result) {
      setErrorText('迁移通道暂不可用，请重启应用后重试')
      return false
    }
    if (result.ok) {
      setMigration(result.value)
      return true
    }
    setErrorText(result.message)
    void adapter.business.migration?.getState().then((state) => { if (state) setMigration(state) }).catch(() => undefined)
    return false
  }, [])

  async function runAction(label: string, work: () => Promise<boolean>): Promise<void> {
    setBusy(label)
    setErrorText(null)
    try {
      await work()
    } catch {
      setErrorText('操作失败，请稍后重试')
    } finally {
      setBusy(null)
    }
  }

  const runPrecheck = () => void runAction('precheck', async () => {
    const result = await adapter.business.migration?.precheck()
    if (!result) { setErrorText('迁移通道暂不可用'); return false }
    if (result.ok) {
      setPrecheckInfo(result.value)
      return true
    }
    setErrorText(result.message)
    return false
  })

  const runStart = () => void runAction('start', async () => applyResult(await adapter.business.migration?.start()))

  const isLocalActive = dataSourceActive === 'local'
  const remoteReady = remoteState?.status === 'authenticated'
  const running = Boolean(migration?.running) || busy === 'start'
  const controlsBusy = running || busy !== null
  const canStartFresh = Boolean(precheckInfo && precheckInfo.targetEmpty && !precheckInfo.activeBatchId)
  const canResume = Boolean(
    precheckInfo?.resumable ||
    (migration?.canResume && migration.batchId && migration.phase !== 'completed' && migration.phase !== 'cancelled')
  )
  const showProgress = migration !== null && (running || migration.phase === 'committing' || migration.phase === 'uploading' || migration.phase === 'completed')

  return (
    <div className="migration-panel" data-testid="migration-panel">
      <h3>首次数据迁移（本地 → 远端）</h3>
      <p className="settings-hint">
        将当前本地货品、颜色与图片一次性复制到远端空库。迁移是复制而不是移动：不会删除或修改本地数据，完成后两端独立、不做自动同步。
      </p>

      {!isLocalActive && <p className="settings-hint">当前活动数据源不是本地，请先切回本地数据后再执行首次迁移。</p>}
      {isLocalActive && !remoteReady && <p className="settings-hint">请先完成上方远端服务地址配置并登录远端账号，再执行首次迁移。</p>}

      <div className="migration-actions">
        <button
          type="button"
          className="button"
          disabled={controlsBusy || !isLocalActive || !remoteReady}
          onClick={runPrecheck}
        >
          {busy === 'precheck' ? '正在预检查…' : '预检查迁移目标'}
        </button>
        {precheckInfo && (canStartFresh || canResume) && (
          <button
            type="button"
            className="button primary"
            disabled={controlsBusy || !isLocalActive || !remoteReady}
            onClick={runStart}
          >
            {canResume && !canStartFresh ? '继续断点迁移' : '开始首次迁移'}
          </button>
        )}
        {!precheckInfo && migration?.canResume && (
          <button
            type="button"
            className="button primary"
            disabled={controlsBusy || !isLocalActive || !remoteReady}
            onClick={runStart}
          >
            继续上次迁移
          </button>
        )}
      </div>

      {precheckInfo && (
        <div className="migration-summary" data-testid="migration-precheck-summary">
          <p>本地范围：{precheckInfo.localGoodsCount} 件货品、{precheckInfo.localColorCount} 种颜色、{precheckInfo.localImageCount} 个引用图片文件。</p>
          <p>远端目标：{precheckInfo.targetEmpty
            ? '空库，可以接收首次迁移。'
            : `非空（已有 ${precheckInfo.targetGoodsCount} 件货品、${precheckInfo.targetColorCount} 种颜色），默认拒绝覆盖或合并。`}</p>
          {precheckInfo.message && <p className="settings-hint">{precheckInfo.message}</p>}
          {precheckInfo.activeBatchId && !precheckInfo.resumable && (
            <button
              type="button"
              className="button"
              disabled={controlsBusy}
              onClick={() => setConfirm({ kind: 'abandon', batchId: precheckInfo.activeBatchId! })}
            >
              取消远端未完成批次
            </button>
          )}
        </div>
      )}

      {migration && (migration.phase === 'failed' || migration.phase === 'cancelled' || migration.phase === 'completed') && !running && (
        <div className="migration-result" data-testid="migration-result" data-phase={migration.phase}>
          <p className="settings-hint">当前状态：{PHASE_LABELS[migration.phase]}</p>
          {migration.phase === 'completed' && migration.result && (
            <p role="status">
              已核对远端结果：{migration.result.goodsCount} 件货品、{migration.result.colorCount} 种颜色、{migration.result.imageCount} 个图片已入库。
              本地原始数据保持不变。{remoteAvailable ? '' : '远端业务切换入口将在后续完整工作区阶段开放。'}
            </p>
          )}
          {migration.errorMessage && <p className="settings-form-error" role="alert">{migration.errorMessage}</p>}
          {!running && (migration.errorCode === 'OUTCOME_UNKNOWN' || (migration.phase === 'failed' && migration.batchId)) && (
            <button
              type="button"
              className="button"
              disabled={controlsBusy || !remoteReady}
              onClick={() => void runAction('reconcile', async () => applyResult(await adapter.business.migration?.reconcile()))}
            >
              {busy === 'reconcile' ? '正在查询…' : '查询批次状态'}
            </button>
          )}
          {!running && !precheckInfo && migration.canResume && (
            <button type="button" className="button" disabled={controlsBusy || !remoteReady} onClick={runStart}>继续断点迁移</button>
          )}
        </div>
      )}

      {showProgress && migration && (
        <div className="migration-progress" aria-live="polite">
          <p className="settings-hint">{PHASE_LABELS[migration.phase]}（{migration.percent}%）</p>
          <progress value={migration.percent} max={100} aria-label="迁移进度" />
          <p className="settings-hint">分片 {migration.uploadedChunks}/{migration.totalChunks} · 图片 {migration.uploadedImages}/{migration.expectedImageCount}</p>
        </div>
      )}

      {running && <p className="settings-hint" role="status">迁移进行中，请保持网络连接。未完成期间数据源切换已锁定；关闭设置页面不会中断迁移。</p>}

      {migration?.batchId && !running && (
        <div className="migration-actions">
          <button
            type="button"
            className="button"
            disabled={controlsBusy || !remoteReady}
            onClick={() => setConfirm({ kind: 'cancel' })}
          >
            取消本次迁移
          </button>
        </div>
      )}

      {errorText && <p className="settings-form-error" role="alert">{errorText}</p>}

      {confirm?.kind === 'cancel' && (
        <ConfirmDialog
          title="取消本次迁移"
          message="确定取消尚未提交的迁移批次吗？远端暂存批次将被清理，本地数据不受影响；如已提交完成则只会同步完成结果。"
          confirmLabel="取消迁移"
          danger
          onConfirm={() => {
            setConfirm(null)
            void runAction('cancel', async () => {
              const ok = applyResult(await adapter.business.migration?.cancel())
              if (ok) setPrecheckInfo(null)
              return ok
            })
          }}
          onClose={() => setConfirm(null)}
        />
      )}
      {confirm?.kind === 'abandon' && (
        <ConfirmDialog
          title="取消远端未完成批次"
          message="该操作只清理远端未提交的暂存迁移批次，不会删除远端正式数据或本地数据。确定继续吗？"
          confirmLabel="取消远端批次"
          danger
          onConfirm={() => {
            const batchId = confirm.batchId
            setConfirm(null)
            void runAction('abandon', async () => {
              const result = await adapter.business.migration?.abandonBatch(batchId)
              if (!result) { setErrorText('迁移通道不可用'); return false }
              if (!result.ok) { setErrorText(result.message); return false }
              setMigration(result.value)
              return true
            }).then(() => {
              // 取消完成后重新拉取预检查状态，更新远端是否已清空可迁移
              void runPrecheckAsync()
            })
          }}
          onClose={() => setConfirm(null)}
        />
      )}
    </div>
  )

  async function runPrecheckAsync(): Promise<void> {
    const result = await adapter.business.migration?.precheck()
    if (result?.ok) setPrecheckInfo(result.value)
  }
}
