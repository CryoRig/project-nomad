import { Job } from 'bullmq'
import logger from '@adonisjs/core/services/logger'
import { QueueService } from '#services/queue_service'
import { ReplicationService } from '#services/replication_service'
import type { ReplicationKitFetchStatus } from '../../types/replication.js'

/** Copies the replication kit from another NOMAD on the local network. */
export class ReplicationKitFetchJob {
  static get queue() {
    return 'replication'
  }

  static get key() {
    return 'replication-kit-fetch'
  }

  async handle(job: Job) {
    const { peerUrl } = job.data as { peerUrl: string }
    logger.info(`[ReplicationKitFetchJob] Copying the replication kit from ${peerUrl}`)
    await new ReplicationService().fetchKitFromPeer(peerUrl, async (progress, message) => {
      await job.updateProgress({ progress, message })
    })
  }

  static async getActive(): Promise<ReplicationKitFetchStatus | null> {
    const queue = QueueService.getInstance().getQueue(this.queue)
    const job = await queue.getJob(this.key)
    if (!job) return null
    const state = await job.getState()
    const progress = (job.progress ?? {}) as { progress?: number; message?: string }
    return {
      state,
      progress: progress.progress ?? 0,
      message: progress.message ?? '',
      error: job.failedReason ?? null,
    }
  }

  static async dispatch(peerUrl: string) {
    const queue = QueueService.getInstance().getQueue(this.queue)
    const existing = await queue.getJob(this.key)
    if (existing) {
      const state = await existing.getState()
      if (['active', 'waiting', 'delayed'].includes(state))
        throw new Error('A kit copy is already running.')
      await existing.remove().catch(() => undefined)
    }
    return queue.add(
      this.key,
      { peerUrl },
      { jobId: this.key, attempts: 1, removeOnComplete: false, removeOnFail: false }
    )
  }
}
