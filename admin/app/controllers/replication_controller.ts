import type { HttpContext } from '@adonisjs/core/http'
import logger from '@adonisjs/core/services/logger'
import { stat } from 'node:fs/promises'
import { ReplicationService, contentReadStream } from '#services/replication_service'
import { ReplicationKitFetchJob } from '#jobs/replication_kit_fetch_job'
import type ReplicationSession from '#models/replication_session'
import { normalizeMac, parseRangeHeader } from '../utils/replication.js'
import { peerBasePath, sourceUrlFromHost } from '../utils/replication_templates.js'
import type { ReplicationSettings } from '../../types/replication.js'

const PEER_URL_PATTERN = /^https?:\/\/[A-Za-z0-9.-]+(:\d{1,5})?\/?$/

/**
 * Replicate: set up new NOMAD boxes from this one over a cable, with no internet.
 * Three audiences:
 *  - the admin UI (status/settings/start/stop),
 *  - other NOMADs copying the replication kit (public, read-only kit files),
 *  - PXE-booted targets (/peer/:token/..., only while a session is active).
 */
export default class ReplicationController {
  private service = new ReplicationService()

  // ------------------------------------------------------------------ admin UI

  async status({ response }: HttpContext) {
    const status = await this.service.getStatus()
    status.kitFetch = await ReplicationKitFetchJob.getActive().catch(() => null)
    return response.ok(status)
  }

  async publicStatus({ response }: HttpContext) {
    return response.ok(await this.service.getPublicStatus())
  }

  async updateSettings({ request, response }: HttpContext) {
    const body = request.body() as Partial<ReplicationSettings>
    const settings = await this.service.updateSettings(body ?? {})
    return response.ok({ success: true, settings })
  }

  async start({ request, response }: HttpContext) {
    const mode = request.input('mode')
    if (mode !== 'spare' && mode !== 'armed') {
      return response.badRequest({ success: false, message: 'mode must be "spare" or "armed"' })
    }
    try {
      const session = await this.service.startSession(mode)
      return response.ok({ success: true, sessionId: session.id })
    } catch (error) {
      return response.conflict({ success: false, message: (error as Error).message })
    }
  }

  async stop({ response }: HttpContext) {
    await this.service.stopSession()
    return response.ok({ success: true })
  }

  async buildKit({ response }: HttpContext) {
    try {
      const result = await this.service.requestKitBuild()
      return response.ok({ success: true, ...result })
    } catch (error) {
      return response.conflict({ success: false, message: (error as Error).message })
    }
  }

  async fetchKit({ request, response }: HttpContext) {
    const url = String(request.input('url') ?? '').trim()
    if (!PEER_URL_PATTERN.test(url)) {
      return response.badRequest({
        success: false,
        message: 'Enter the address of the other NOMAD, e.g. http://192.168.1.20:8080',
      })
    }
    try {
      await ReplicationKitFetchJob.dispatch(url)
      return response.ok({ success: true })
    } catch (error) {
      return response.conflict({ success: false, message: (error as Error).message })
    }
  }

  async sessions({ response }: HttpContext) {
    return response.ok(await this.service.listSessions())
  }

  async deleteTarget({ params, response }: HttpContext) {
    const id = Number(params.id)
    if (!Number.isInteger(id) || id <= 0)
      return response.badRequest({ success: false, message: 'Invalid id' })
    await this.service.deleteTarget(id)
    return response.ok({ success: true })
  }

  // ------------------------------------------------------- kit (other NOMADs)

  async kitManifest({ response }: HttpContext) {
    const kit = await this.service.readKitJsonRaw()
    if (!kit)
      return response.notFound({ success: false, message: 'This NOMAD has no replication kit.' })
    return response.ok(kit)
  }

  async kitFile(ctx: HttpContext) {
    const path = await this.service.resolveKitFile(wildcardPath(ctx))
    return this.sendFile(ctx, path)
  }

  // ------------------------------------------------------------ peer (targets)

  async peerPing(ctx: HttpContext) {
    if (!(await this.authorize(ctx))) return
    return ctx.response.type('text/plain').send('pong')
  }

  async peerAutoinstall(ctx: HttpContext) {
    const session = await this.authorize(ctx)
    if (!session) return
    const base = this.baseUrl(ctx)
    if (!base) return
    const { mac, file } = ctx.params
    ctx.response.type('text/plain')
    if (file === 'user-data')
      return ctx.response.send(await this.service.renderUserDataFor(session, mac, base))
    if (file === 'meta-data')
      return ctx.response.send(await this.service.renderMetaDataFor(session, mac))
    if (file === 'vendor-data') return ctx.response.send('')
    return ctx.response.notFound('')
  }

  async peerScript(ctx: HttpContext) {
    if (!(await this.authorize(ctx))) return
    const base = this.baseUrl(ctx)
    if (!base) return
    const script = await this.service.renderScript(ctx.params.name, base)
    if (script === null) return ctx.response.notFound('')
    return ctx.response.type('text/x-shellscript').send(script)
  }

  async peerCompose(ctx: HttpContext) {
    if (!(await this.authorize(ctx))) return
    const compose = await this.service.renderReplicaCompose()
    if (compose === null) return ctx.response.notFound('')
    return ctx.response.type('text/yaml').send(compose)
  }

  async peerImages(ctx: HttpContext) {
    if (!(await this.authorize(ctx))) return
    const manifest = await this.service.readManifest()
    if (!manifest) return ctx.response.serviceUnavailable('Not ready yet')
    return ctx.response
      .type('text/plain')
      .send(manifest.images.map((i) => i.file).join('\n') + '\n')
  }

  async peerImage(ctx: HttpContext) {
    if (!(await this.authorize(ctx))) return
    return this.sendFile(ctx, await this.service.resolveImageArchive(ctx.params.file))
  }

  async peerManifest(ctx: HttpContext) {
    if (!(await this.authorize(ctx))) return
    const manifest = await this.service.readManifest()
    if (!manifest) return ctx.response.serviceUnavailable({ message: 'Not ready yet' })
    return ctx.response.ok(manifest)
  }

  async peerContentFile(ctx: HttpContext) {
    if (!(await this.authorize(ctx))) return
    return this.sendFile(ctx, await this.service.resolveContentFile(wildcardPath(ctx)))
  }

  async peerKitFile(ctx: HttpContext) {
    if (!(await this.authorize(ctx))) return
    return this.sendFile(ctx, await this.service.resolvePeerKitFile(wildcardPath(ctx)))
  }

  async peerRegister(ctx: HttpContext) {
    const session = await this.authorize(ctx)
    if (!session) return
    const mac = this.mac(ctx)
    if (!mac) return
    const reply = await this.service.registerTarget(session, mac, ctx.request.body())
    return ctx.response.type('text/plain').send(reply + '\n')
  }

  async peerEnv(ctx: HttpContext) {
    const session = await this.authorize(ctx)
    if (!session) return
    const mac = this.mac(ctx)
    const base = this.baseUrl(ctx, false)
    if (!mac || !base) return
    return ctx.response
      .type('text/plain')
      .send(await this.service.targetEnv(session, mac, base, ctx.params.token))
  }

  async peerStatus(ctx: HttpContext) {
    const session = await this.authorize(ctx)
    if (!session) return
    const mac = this.mac(ctx)
    if (!mac) return
    await this.service.updateTargetStatus(session, mac, ctx.request.body())
    return ctx.response.ok({ success: true })
  }

  async peerSlot(ctx: HttpContext) {
    const session = await this.authorize(ctx)
    if (!session) return
    const mac = this.mac(ctx)
    if (!mac) return
    return ctx.response.ok({ granted: await this.service.requestSlot(session, mac) })
  }

  // ------------------------------------------------------------------ helpers

  /** The active session for the URL token. Unknown/expired tokens get a bare 404. */
  private async authorize({ params, response }: HttpContext): Promise<ReplicationSession | null> {
    const session = await this.service.authorizePeer(params.token)
    if (!session) {
      response.notFound('')
      return null
    }
    return session
  }

  /** http://<ip>:<port>[/api/replication/peer/<token>] as the target reached us. */
  private baseUrl({ request, response, params }: HttpContext, withPeerPath = true): string | null {
    const source = sourceUrlFromHost(request.header('host'))
    if (!source) {
      response.badRequest('Use the IP address of this NOMAD')
      return null
    }
    return withPeerPath ? `${source}${peerBasePath(params.token)}` : source
  }

  private mac({ params, response }: HttpContext): string | null {
    const mac = normalizeMac(params.mac)
    if (!mac) response.badRequest('Invalid MAC address')
    return mac
  }

  /** Streams a file with HTTP Range support so interrupted copies resume. */
  private async sendFile({ request, response }: HttpContext, path: string | null) {
    if (!path) return response.notFound('')
    const info = await stat(path).catch(() => null)
    if (!info?.isFile()) return response.notFound('')

    const size = info.size
    response.header('Accept-Ranges', 'bytes')
    response.header('Cache-Control', 'no-store, no-transform')
    response.type('application/octet-stream')

    const range = parseRangeHeader(request.header('range'), size)
    if (range === 'unsatisfiable') {
      response.header('Content-Range', `bytes */${size}`)
      return response.status(416).send('')
    }
    if (request.method() === 'HEAD') {
      response.header('Content-Length', String(size))
      return response.status(200).send('')
    }

    const stream = range ? contentReadStream(path, range.start, range.end) : contentReadStream(path)
    stream.on('error', (err) =>
      logger.warn(`[Replication] Stream of ${path} failed: ${err.message}`)
    )
    if (range) {
      response.status(206)
      response.header('Content-Range', `bytes ${range.start}-${range.end}/${size}`)
      response.header('Content-Length', String(range.end - range.start + 1))
    } else {
      response.status(200)
      response.header('Content-Length', String(size))
    }
    return response.stream(stream)
  }
}

function wildcardPath({ params }: HttpContext): string {
  const parts = params['*']
  return Array.isArray(parts) ? parts.join('/') : String(parts ?? '')
}
