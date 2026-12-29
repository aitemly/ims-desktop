import { randomUUID } from 'node:crypto'
import { DATA_SOURCE_CHANNELS } from '../ipc/channels'
import { isDataSource, type DataSource, type SwitchPrecheckOutcome, type SwitchPrecheckReply, type SwitchPrecheckRequest } from '@ims/contracts'

import { DEFAULT_PRECHECK_TIMEOUT_MS } from '@ims/adapter/router'
const MAX_BLOCKERS = 20
const MAX_BLOCKER_LENGTH = 200

export interface PrecheckParticipant {
  /** WebContents.id（与 IPC event.sender.id 一致） */
  readonly id: number
  isDestroyed(): boolean
  send(channel: string, payload: SwitchPrecheckRequest): void
  onceDestroyed?(listener: () => void): () => void
}

export interface SwitchPrecheckBrokerOptions {
  readonly getParticipants: () => readonly PrecheckParticipant[]
  readonly timeoutMs?: number
}

interface ActiveBatch {
  readonly switchRequestId: string
  readonly target: DataSource
  readonly remaining: Set<number>
  readonly collected: Map<number, string[]>
  readonly unsubscribes: Map<number, () => void>
  timer: ReturnType<typeof setTimeout> | null
  settled: boolean
  resolve: (outcome: SwitchPrecheckOutcome) => void
}

function sanitizeBlockers(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const blockers: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const text = item.trim().slice(0, MAX_BLOCKER_LENGTH)
    if (text) blockers.push(text)
    if (blockers.length >= MAX_BLOCKERS) break
  }
  return blockers
}

/**
 * 多窗口切换预检查协调器（不依赖 Electron，可独立单测）。
 *
 * 安全约束：
 * - switchRequestId 由主进程生成，只接受匹配窗口 ID、匹配 ID 且仍在进行中的回复；
 * - 窗口销毁视为无阻塞；超时视为取消切换，绝不默认视为“无脏数据”；
 * - 切换结束后到达的迟到回复一律忽略。
 */
export class SwitchPrecheckBroker {
  private readonly getParticipants: () => readonly PrecheckParticipant[]
  private readonly timeoutMs: number
  private readonly batchesByRequest = new Map<string, ActiveBatch>()
  private readonly batchIdByWindow = new Map<number, string>()

  constructor(options: SwitchPrecheckBrokerOptions) {
    this.getParticipants = options.getParticipants
    this.timeoutMs = options.timeoutMs ?? DEFAULT_PRECHECK_TIMEOUT_MS
    if (!Number.isFinite(this.timeoutMs) || this.timeoutMs <= 0) {
      throw new TypeError('precheck timeoutMs must be positive')
    }
  }

  collect(target: DataSource): Promise<SwitchPrecheckOutcome> {
    if (!isDataSource(target)) throw new TypeError('precheck target must be a valid data source')
    const switchRequestId = randomUUID()
    let participants: PrecheckParticipant[]
    try {
      const seen = new Set<number>()
      participants = this.getParticipants().filter((item) => {
        if (seen.has(item.id) || item.isDestroyed()) return false
        seen.add(item.id)
        return true
      })
    } catch {
      return Promise.resolve({ ok: false, reason: 'timeout' })
    }

    if (participants.length === 0) return Promise.resolve({ ok: true })
    return new Promise<SwitchPrecheckOutcome>((resolve) => {
      const batch: ActiveBatch = {
        switchRequestId,
        target,
        remaining: new Set(participants.map((item) => item.id)),
        collected: new Map(),
        unsubscribes: new Map(),
        timer: null,
        settled: false,
        resolve
      }
      this.batchesByRequest.set(switchRequestId, batch)
      for (const participant of participants) this.batchIdByWindow.set(participant.id, switchRequestId)

      batch.timer = setTimeout(() => {
        this.finish(batch, { ok: false, reason: 'timeout' })
      }, this.timeoutMs)
      batch.timer.unref?.()

      const settleWindow = (participantId: number, blockers: string[]) => {
        if (batch.settled || !batch.remaining.has(participantId)) return
        batch.remaining.delete(participantId)
        batch.collected.set(participantId, blockers)
        batch.unsubscribes.get(participantId)?.()
        batch.unsubscribes.delete(participantId)
        if (batch.remaining.size === 0) {
          const allBlockers = [...batch.collected.values()].flat()
          this.finish(
            batch,
            allBlockers.length === 0 ? { ok: true } : { ok: false, reason: 'blocked', blockers: allBlockers }
          )
        }
      }

      for (const participant of participants) {
        if (batch.settled) break
        if (participant.onceDestroyed) {
          try {
            batch.unsubscribes.set(participant.id, participant.onceDestroyed(() => settleWindow(participant.id, [])))
          } catch {
            // 窗口可能在订阅瞬间销毁，下面的 send 检查会兜底
          }
        }
        try {
          if (participant.isDestroyed()) settleWindow(participant.id, [])
          else participant.send(DATA_SOURCE_CHANNELS.precheck, { switchRequestId, target })
        } catch {
          settleWindow(participant.id, [])
        }
      }
    })
  }

  /** 处理来自某个窗口的回复；返回是否被当前预检查批次接受 */
  submit(participantId: number, payload: unknown): boolean {
    if (!payload || typeof payload !== 'object') return false
    const reply = payload as Partial<SwitchPrecheckReply>
    if (typeof reply.switchRequestId !== 'string') return false
    const batchId = this.batchIdByWindow.get(participantId)
    if (!batchId || batchId !== reply.switchRequestId) return false
    const batch = this.batchesByRequest.get(batchId)
    if (!batch || batch.settled || !batch.remaining.has(participantId)) return false

    const blockers = sanitizeBlockers(reply.blockers)
    batch.remaining.delete(participantId)
    batch.collected.set(participantId, blockers)
    batch.unsubscribes.get(participantId)?.()
    batch.unsubscribes.delete(participantId)
    if (batch.remaining.size === 0) {
      const allBlockers = [...batch.collected.values()].flat()
      this.finish(
        batch,
        allBlockers.length === 0 ? { ok: true } : { ok: false, reason: 'blocked', blockers: allBlockers }
      )
    }
    return true
  }

  dispose(): void {
    for (const batch of [...this.batchesByRequest.values()]) {
      this.cleanup(batch)
      for (const unsubscribe of batch.unsubscribes.values()) unsubscribe()
      batch.unsubscribes.clear()
    }
    this.batchesByRequest.clear()
    this.batchIdByWindow.clear()
  }

  private finish(batch: ActiveBatch, outcome: SwitchPrecheckOutcome): void {
    if (batch.settled) return
    batch.settled = true
    this.cleanup(batch)
    batch.resolve(outcome)
  }

  private cleanup(batch: ActiveBatch): void {
    if (batch.timer) {
      clearTimeout(batch.timer)
      batch.timer = null
    }
    for (const unsubscribe of batch.unsubscribes.values()) {
      try { unsubscribe() } catch { /* ignore */ }
    }
    batch.unsubscribes.clear()
    if (this.batchesByRequest.get(batch.switchRequestId) === batch) {
      this.batchesByRequest.delete(batch.switchRequestId)
    }
    for (const windowId of [...this.batchIdByWindow.keys()]) {
      if (this.batchIdByWindow.get(windowId) === batch.switchRequestId) this.batchIdByWindow.delete(windowId)
    }
  }
}
