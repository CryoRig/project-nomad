import logger from '@adonisjs/core/services/logger'
import type { ApplicationService } from '@adonisjs/core/types'

/**
 * On a box that was just provisioned by another NOMAD (Replicate), the installer
 * leaves storage/.replication-import.json behind. Start (or resume, after a
 * restart) the content import whenever it is still there.
 */
export default class ReplicationImportProvider {
  constructor(protected app: ApplicationService) {}

  async boot() {
    if (this.app.getEnvironment() !== 'web') return

    setImmediate(async () => {
      try {
        const { ReplicationService } = await import('#services/replication_service')
        const request = await ReplicationService.readImportRequest()
        if (!request) return
        const { ReplicationImportJob } = await import('#jobs/replication_import_job')
        await ReplicationImportJob.dispatch()
        logger.info(`[ReplicationImportProvider] Content import from ${request.source} queued`)
      } catch (err: any) {
        logger.warn(
          `[ReplicationImportProvider] Could not queue the replication import: ${err?.message ?? err}`
        )
      }
    })
  }
}
