import { Job } from 'bullmq'
import logger from '@adonisjs/core/services/logger'
import { QueueService } from '#services/queue_service'
import { ReplicationService } from '#services/replication_service'

/** Source side: packs the Docker images and lists the content before targets may boot. */
export class ReplicationPreflightJob {
  static get queue() {
    return 'replication'
  }

  static get key() {
    return 'replication-preflight'
  }

  async handle(job: Job) {
    const { sessionId } = job.data as { sessionId: string }
    logger.info(`[ReplicationPreflightJob] Preparing replication session ${sessionId}`)
    await new ReplicationService().runPreflight(sessionId, async (progress, message) => {
      await job.updateProgress({ progress, message })
    })
  }

  static async dispatch(sessionId: string) {
    const queue = QueueService.getInstance().getQueue(this.queue)
    return queue.add(
      this.key,
      { sessionId },
      {
        jobId: `${this.key}-${sessionId}`,
        attempts: 1,
        removeOnComplete: { count: 5 },
        removeOnFail: { count: 5 },
      }
    )
  }
}
