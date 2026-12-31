import { Job } from 'bullmq'
import logger from '@adonisjs/core/services/logger'
import { QueueService } from '#services/queue_service'
import { ReplicationService } from '#services/replication_service'

/**
 * Target side: copies content, records, settings and apps from the NOMAD this
 * box was provisioned from. Dispatched at boot by ReplicationImportProvider while
 * storage/.replication-import.json exists; nomad-firstboot.sh waits for the result.
 */
export class ReplicationImportJob {
  static get queue() {
    return 'replication'
  }

  static get key() {
    return 'replication-import'
  }

  async handle(_job: Job) {
    const request = await ReplicationService.readImportRequest()
    if (!request) return
    logger.info(`[ReplicationImportJob] Importing from ${request.source}`)
    try {
      await new ReplicationService().runImport(request)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      logger.error(`[ReplicationImportJob] Import failed: ${message}`)
      await ReplicationService.writeImportResult('error', message)
      await fetch(
        `${request.source}/api/replication/peer/${request.token}/targets/${encodeURIComponent(request.mac)}/status`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ stage: 'error', message }),
          signal: AbortSignal.timeout(10_000),
        }
      ).catch(() => undefined)
      throw error
    }
  }

  static async dispatch() {
    const queue = QueueService.getInstance().getQueue(this.queue)
    const existing = await queue.getJob(this.key)
    if (existing && ['active', 'waiting', 'delayed'].includes(await existing.getState()))
      return existing
    if (existing) await existing.remove().catch(() => undefined)
    return queue.add(
      this.key,
      {},
      { jobId: this.key, attempts: 1, removeOnComplete: true, removeOnFail: { count: 3 } }
    )
  }
}
