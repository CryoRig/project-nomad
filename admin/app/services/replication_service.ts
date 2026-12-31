import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { Readable, Transform } from 'node:stream'
import { randomUUID, timingSafeEqual } from 'node:crypto'
import logger from '@adonisjs/core/services/logger'
import db from '@adonisjs/lucid/services/db'
import { DateTime } from 'luxon'
import KVStore from '#models/kv_store'
import Service from '#models/service'
import ReplicationSession from '#models/replication_session'
import ReplicationTarget from '#models/replication_target'
import { DockerService } from '#services/docker_service'
import { SystemService } from '#services/system_service'
import type { KVStoreKey } from '../../types/kv_store.js'
import type {
  HostOsInfo,
  ProvisionerConfig,
  ProvisionerStatus,
  ReplicationCategoryId,
  ReplicationCategorySize,
  ReplicationImportRequest,
  ReplicationImportResult,
  ReplicationKitInfo,
  ReplicationManifest,
  ReplicationManifestFile,
  ReplicationManifestImage,
  ReplicationMode,
  ReplicationPublicStatus,
  ReplicationSessionInfo,
  ReplicationSettings,
  ReplicationStatusResponse,
  ReplicationTargetInfo,
  ReplicationTargetStage,
} from '../../types/replication.js'
import {
  REPLICATION_CATEGORIES,
  REPLICATION_DEFAULTS,
  REPLICATION_KV_ALLOW_LIST,
  allocateHostname,
  categoryDirs,
  estimateSecondsPerTarget,
  generateToken,
  imageArchiveName,
  isSafeRelativePath,
  isTargetStage,
  normalizeMac,
  normalizeReplicationSettings,
  provisionerStateMessage,
  rewriteComposeForReplica,
  targetNeedsOsInstall,
} from '../utils/replication.js'
import { sha512Crypt, randomCryptSalt } from '../utils/sha512_crypt.js'
import {
  REPLICATION_ADMIN_PORT,
  injectScriptVars,
  peerBasePath,
  renderGrubConfig,
  renderGrubHostFile,
  renderMetaData,
  renderTargetEnv,
  renderUserData,
} from '../utils/replication_templates.js'

/** Shared volume with the provisioner sidecar (see install/sidecar-provisioner). */
const SHARED_DIR = process.env.REPLICATION_SHARED_DIR || '/app/replication-shared'
const STORAGE_ROOT = join(process.cwd(), 'storage')
const REPLICATION_DIR = join(STORAGE_ROOT, 'replication')
const KIT_DIR = join(REPLICATION_DIR, 'kit')
const IMAGES_DIR = join(REPLICATION_DIR, 'images')
const TFTP_GRUB_DIR = join(REPLICATION_DIR, 'tftp', 'grub')
const MANIFEST_FILE = join(REPLICATION_DIR, 'manifest.json')
const IMPORT_REQUEST_FILE = join(STORAGE_ROOT, '.replication-import.json')
const IMPORT_RESULT_FILE = join(STORAGE_ROOT, '.replication-import-result.json')
/** Installer, compose template and replica scripts baked into the admin image (see Dockerfile). */
const INSTALL_ASSETS_DIR = join(process.cwd(), 'assets', 'install')

const STATUS_STALE_MS = 30_000
const CATEGORY_SIZE_CACHE_MS = 60_000
/** Room the new box needs on top of the copied content: Ubuntu, Docker, logs. */
const TARGET_DISK_HEADROOM_BYTES = 25 * 1000 ** 3
const SKIPPED_FILE_PATTERN = /(\.tmp|\.part|\.partial|\.download|-partial(-\d+)?)$/
const FALLBACK_UBUNTU = { versionId: '24.04', codename: 'noble' }

const SERVED_SCRIPTS: Record<string, string> = {
  'early.sh': 'replication/early.sh',
  'late.sh': 'replication/late.sh',
  'firstboot.sh': 'replication/nomad-firstboot.sh',
  'install_nomad.sh': 'install_nomad.sh',
  'start_nomad.sh': 'start_nomad.sh',
  'stop_nomad.sh': 'stop_nomad.sh',
  'update_nomad.sh': 'update_nomad.sh',
}

interface KitFileEntry {
  path: string
  size: number
}

interface KitJson {
  version: number
  ubuntu: { versionId: string; codename: string; isoName?: string }
  builtAt: string
  files: KitFileEntry[]
}

type ExportedRecords = ReplicationManifest['records']

let categorySizeCache: { at: number; sizes: ReplicationCategorySize[] } | null = null

async function readJson<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as T
  } catch {
    return null
  }
}

async function writeJsonAtomic(path: string, value: unknown) {
  await mkdir(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.tmp`
  await writeFile(tmp, JSON.stringify(value, null, 2))
  await rename(tmp, path)
}

async function walkFiles(root: string, rel: string, out: Array<{ path: string; size: number }>) {
  let entries
  try {
    entries = await readdir(join(root, rel), { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const childRel = `${rel}/${entry.name}`
    if (entry.isDirectory()) {
      await walkFiles(root, childRel, out)
    } else if (entry.isFile() && !SKIPPED_FILE_PATTERN.test(entry.name)) {
      const info = await stat(join(root, childRel)).catch(() => null)
      if (info) out.push({ path: childRel, size: info.size })
    }
  }
}

function tokensEqual(a: string, b: string): boolean {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}

function toIso(value: DateTime | null | undefined): string | null {
  return value ? value.toISO() : null
}

export class ReplicationService {
  private dockerService: DockerService

  constructor(dockerService?: DockerService) {
    this.dockerService = dockerService ?? new DockerService()
  }

  static get paths() {
    return {
      SHARED_DIR,
      REPLICATION_DIR,
      KIT_DIR,
      IMAGES_DIR,
      IMPORT_REQUEST_FILE,
      IMPORT_RESULT_FILE,
    }
  }

  // ---------------------------------------------------------------- settings

  async getSettings(): Promise<ReplicationSettings> {
    const raw = (await KVStore.getValue('replication.settings')) as string | null
    let parsed: unknown = null
    try {
      parsed = raw ? JSON.parse(raw) : null
    } catch {
      parsed = null
    }
    const settings = normalizeReplicationSettings(parsed)
    // Persist a generated password right away so it doesn't change on every read.
    if (!parsed || (parsed as Record<string, unknown>).password !== settings.password) {
      await KVStore.setValue('replication.settings', JSON.stringify(settings))
    }
    return settings
  }

  async updateSettings(patch: Partial<ReplicationSettings>): Promise<ReplicationSettings> {
    const current = await this.getSettings()
    const next = normalizeReplicationSettings({ ...current, ...patch }, current.password)
    await KVStore.setValue('replication.settings', JSON.stringify(next))
    const session = await this.getCurrentSession()
    if (session) {
      await this.writeGrubConfig((await this.getToken()) ?? '', next)
      if (session.status === 'active') await this.writeProvisionerConfig(session, next)
    }
    return next
  }

  private async getToken(): Promise<string | null> {
    return ((await KVStore.getValue('replication.token')) as string | null) || null
  }

  // ------------------------------------------------------- sidecar file IPC

  async readProvisionerStatus(): Promise<ProvisionerStatus> {
    const status = await readJson<ProvisionerStatus>(join(SHARED_DIR, 'status.json'))
    const fresh = status && Date.now() - Date.parse(status.timestamp) < STATUS_STALE_MS
    if (!status || !fresh) {
      return {
        state: 'SIDECAR_MISSING',
        reason: provisionerStateMessage('SIDECAR_MISSING'),
        interface: null,
        candidates: [],
        uplink: null,
        address: null,
        linkUp: null,
        foreignDhcpServer: null,
        host: status?.host ?? { id: null, versionId: null, codename: null, prettyName: null },
        kitBuild: status?.kitBuild ?? { stage: 'idle', progress: 0, message: '', timestamp: null },
        timestamp: status?.timestamp ?? new Date(0).toISOString(),
      }
    }
    return { ...status, reason: status.reason || provisionerStateMessage(status.state) }
  }

  private async writeProvisionerConfig(
    session: ReplicationSession | null,
    settings: ReplicationSettings
  ) {
    const active = session?.status === 'active'
    const config: ProvisionerConfig = {
      enabled: active,
      mode: session?.mode ?? 'spare',
      interface: settings.interface,
      armExpiresAt:
        active && session?.mode === 'armed'
          ? DateTime.now().plus({ minutes: REPLICATION_DEFAULTS.armWindowMinutes }).toISO()
          : null,
      sessionId: active ? session!.id : null,
      token: active ? await this.getToken() : null,
      countdownSeconds: settings.countdown ? REPLICATION_DEFAULTS.countdownSeconds : 0,
      adminPort: REPLICATION_ADMIN_PORT,
      updatedAt: new Date().toISOString(),
    }
    await writeJsonAtomic(join(SHARED_DIR, 'config.json'), config)
  }

  private async writeGrubConfig(token: string, settings: ReplicationSettings) {
    await mkdir(join(TFTP_GRUB_DIR, 'hosts'), { recursive: true })
    await writeFile(
      join(TFTP_GRUB_DIR, 'grub.cfg'),
      renderGrubConfig({
        token,
        countdownSeconds: settings.countdown ? REPLICATION_DEFAULTS.countdownSeconds : 0,
      })
    )
  }

  // --------------------------------------------------------------------- kit

  async getKitInfo(host?: HostOsInfo): Promise<ReplicationKitInfo> {
    const kit = await readJson<KitJson>(join(KIT_DIR, 'kit.json'))
    if (!kit) {
      return {
        present: false,
        valid: false,
        problems: [],
        ubuntuVersionId: null,
        ubuntuCodename: null,
        isoFile: null,
        sizeBytes: 0,
        builtAt: null,
        matchesHost: false,
      }
    }

    const problems: string[] = []
    let sizeBytes = 0
    const files = Array.isArray(kit.files) ? kit.files : []
    for (const file of files) {
      if (!isSafeRelativePath(file.path)) {
        problems.push(`Invalid path in kit.json: ${file.path}`)
        continue
      }
      const info = await stat(join(KIT_DIR, file.path)).catch(() => null)
      if (!info) problems.push(`Missing: ${file.path}`)
      else if (info.size !== file.size) problems.push(`Incomplete: ${file.path}`)
      sizeBytes += file.size
    }
    for (const required of [
      'ubuntu.iso',
      'netboot/bootx64.efi',
      'netboot/grubx64.efi',
      'netboot/casper/vmlinuz',
      'netboot/casper/initrd',
      'apt/Packages',
    ]) {
      if (!files.some((f) => f.path === required)) problems.push(`Missing: ${required}`)
    }

    return {
      present: true,
      valid: problems.length === 0,
      problems: problems.slice(0, 10),
      ubuntuVersionId: kit.ubuntu?.versionId ?? null,
      ubuntuCodename: kit.ubuntu?.codename ?? null,
      isoFile: kit.ubuntu?.isoName ?? 'ubuntu.iso',
      sizeBytes,
      builtAt: kit.builtAt ?? null,
      matchesHost: !!host?.versionId && host.versionId === kit.ubuntu?.versionId,
    }
  }

  /** Asks the sidecar to download a kit for the Ubuntu release this box runs. */
  async requestKitBuild(): Promise<{ ubuntuVersionId: string; codename: string }> {
    const status = await this.readProvisionerStatus()
    if (status.state === 'SIDECAR_MISSING') throw new Error(status.reason)
    if (status.kitBuild.stage === 'running') throw new Error('A kit build is already running.')
    const isUbuntu = status.host.id === 'ubuntu' && status.host.versionId && status.host.codename
    const target = isUbuntu
      ? { versionId: status.host.versionId!, codename: status.host.codename! }
      : FALLBACK_UBUNTU
    await writeJsonAtomic(join(SHARED_DIR, 'kit-request.json'), {
      requestId: randomUUID(),
      versionId: target.versionId,
      codename: target.codename,
      requestedAt: new Date().toISOString(),
    })
    return { ubuntuVersionId: target.versionId, codename: target.codename }
  }

  async readKitJsonRaw(): Promise<KitJson | null> {
    return readJson<KitJson>(join(KIT_DIR, 'kit.json'))
  }

  /** Absolute path of a kit file listed in kit.json, for serving to peers. */
  async resolveKitFile(relPath: string): Promise<string | null> {
    if (!isSafeRelativePath(relPath)) return null
    const kit = await this.readKitJsonRaw()
    if (!kit?.files?.some((f) => f.path === relPath)) return null
    return join(KIT_DIR, relPath)
  }

  /** Copies a kit from another NOMAD's public kit endpoints. Used by ReplicationKitFetchJob. */
  async fetchKitFromPeer(
    peerUrl: string,
    onProgress: (pct: number, message: string) => Promise<void>
  ) {
    const base = peerUrl.replace(/\/+$/, '')
    const res = await fetch(`${base}/api/replication/kit/manifest`)
    if (!res.ok)
      throw new Error(`The other NOMAD answered ${res.status}. Does it have a replication kit?`)
    const kit = (await res.json()) as KitJson
    if (!Array.isArray(kit.files) || !kit.ubuntu?.versionId)
      throw new Error('The other NOMAD sent an invalid kit.')

    const total = kit.files.reduce((sum, f) => sum + f.size, 0)
    let done = 0
    let lastReport = 0
    await rm(join(KIT_DIR, 'kit.json'), { force: true })
    for (const file of kit.files) {
      if (!isSafeRelativePath(file.path)) throw new Error(`Invalid kit path: ${file.path}`)
      await downloadWithResume(
        `${base}/api/replication/kit/files/${file.path.split('/').map(encodeURIComponent).join('/')}`,
        join(KIT_DIR, file.path),
        file.size,
        (bytes) => {
          if (Date.now() - lastReport < 2000) return
          lastReport = Date.now()
          void onProgress(
            total ? Math.floor(((done + bytes) / total) * 100) : 0,
            `Copying ${file.path}`
          )
        }
      )
      done += file.size
    }
    await writeJsonAtomic(join(KIT_DIR, 'kit.json'), kit)
    await onProgress(100, 'Kit copied')
  }

  // ------------------------------------------------------------ categories

  async getCategorySizes(force = false): Promise<ReplicationCategorySize[]> {
    if (!force && categorySizeCache && Date.now() - categorySizeCache.at < CATEGORY_SIZE_CACHE_MS) {
      return categorySizeCache.sizes
    }
    const sizes: ReplicationCategorySize[] = []
    for (const category of REPLICATION_CATEGORIES) {
      const files: Array<{ path: string; size: number }> = []
      for (const dir of category.dirs) await walkFiles(STORAGE_ROOT, dir, files)
      const bytes = files.reduce((sum, f) => sum + f.size, 0)
      let available = files.length > 0
      if (category.id === 'apps') {
        const apps = await this.getAppsToReplicate()
        available = apps.length > 0
      }
      if (category.id === 'settings') available = true
      sizes.push({
        id: category.id,
        label: category.label,
        description: category.description,
        bytes,
        files: files.length,
        available,
      })
    }
    categorySizeCache = { at: Date.now(), sizes }
    return sizes
  }

  private async getAppsToReplicate(): Promise<Service[]> {
    return Service.query()
      .where('installed', true)
      .where('is_custom', false)
      .where('is_link_tile', false)
  }

  // --------------------------------------------------------------- sessions

  async getCurrentSession(): Promise<ReplicationSession | null> {
    return ReplicationSession.query()
      .whereIn('status', ['preparing', 'active'])
      .orderBy('started_at', 'desc')
      .first()
  }

  async getStatus(): Promise<ReplicationStatusResponse> {
    const [provisioner, settings] = await Promise.all([
      this.readProvisionerStatus(),
      this.getSettings(),
    ])
    let session = await this.getCurrentSession()

    // Armed mode ends itself on the sidecar side; record that here.
    if (
      session?.status === 'active' &&
      session.mode === 'armed' &&
      ['DISARMED_RETURNED', 'ARM_EXPIRED'].includes(provisioner.state)
    ) {
      await this.endSession(session, provisionerStateMessage(provisioner.state))
      session = null
    }

    const kit = await this.getKitInfo(provisioner.host)
    const categorySizes = await this.getCategorySizes()
    const selectedBytes = categorySizes
      .filter((c) => settings.categories.includes(c.id))
      .reduce((s, c) => s + c.bytes, 0)

    let state = provisioner.state
    if (session?.status === 'preparing') state = 'PREPARING'
    else if (!session && state !== 'SIDECAR_MISSING') state = 'DISABLED'

    return {
      provisioner: {
        ...provisioner,
        state,
        reason: state === provisioner.state ? provisioner.reason : provisionerStateMessage(state),
      },
      settings,
      kit,
      categorySizes,
      session: session ? await this.serializeSession(session) : null,
      estimatedSecondsPerTarget: estimateSecondsPerTarget(selectedBytes),
      importStatus: await readJson<ReplicationImportResult>(IMPORT_RESULT_FILE),
    }
  }

  async listSessions(limit = 10): Promise<ReplicationSessionInfo[]> {
    const sessions = await ReplicationSession.query().orderBy('started_at', 'desc').limit(limit)
    return Promise.all(sessions.map((s) => this.serializeSession(s)))
  }

  /** What a viewer on the provisioning cable (captive page) may see: no settings, no credentials. */
  async getPublicStatus(): Promise<ReplicationPublicStatus> {
    const status = await this.getStatus()
    return {
      active: status.session?.status === 'active',
      mode: status.session?.mode ?? null,
      provisionerState: status.provisioner.state,
      reason: status.provisioner.reason,
      targets: status.session?.targets ?? [],
    }
  }

  private async serializeSession(session: ReplicationSession): Promise<ReplicationSessionInfo> {
    const targets = await ReplicationTarget.query()
      .where('session_id', session.id)
      .orderBy('id', 'asc')
    return {
      id: session.id,
      mode: session.mode,
      status: session.status,
      categories: session.categories,
      preflightStage: session.preflight_stage,
      preflightProgress: session.preflight_progress,
      preflightMessage: session.preflight_message,
      totalBytes: session.total_bytes,
      startedAt: session.started_at.toISO()!,
      endedAt: toIso(session.ended_at),
      endReason: session.end_reason,
      targets: targets.map((t) => this.serializeTarget(t)),
    }
  }

  private serializeTarget(t: ReplicationTarget): ReplicationTargetInfo {
    return {
      id: t.id,
      sessionId: t.session_id,
      mac: t.mac,
      hostname: t.hostname,
      ip: t.ip,
      stage: t.stage,
      message: t.message,
      bytesDone: t.bytes_done,
      bytesTotal: t.bytes_total,
      diskBytes: t.disk_bytes,
      ramBytes: t.ram_bytes,
      startedAt: toIso(t.started_at),
      lastSeenAt: toIso(t.last_seen_at),
      finishedAt: toIso(t.finished_at),
    }
  }

  async startSession(mode: ReplicationMode): Promise<ReplicationSession> {
    if (await this.getCurrentSession()) throw new Error('Replication is already running.')
    const provisioner = await this.readProvisionerStatus()
    if (provisioner.state === 'SIDECAR_MISSING') throw new Error(provisioner.reason)
    const kit = await this.getKitInfo(provisioner.host)
    if (!kit.valid)
      throw new Error('The replication kit is missing or incomplete. Build or import it first.')

    const settings = await this.getSettings()
    const token = generateToken()
    await KVStore.setValue('replication.token', token)
    await this.writeGrubConfig(token, settings)

    const session = await ReplicationSession.create({
      id: randomUUID(),
      mode,
      status: 'preparing',
      categories: settings.categories,
      preflight_stage: 'pending',
      preflight_progress: 0,
      preflight_message: null,
      total_bytes: 0,
      end_reason: null,
      started_at: DateTime.now(),
      ended_at: null,
    })
    await this.writeProvisionerConfig(null, settings)

    const { ReplicationPreflightJob } = await import('#jobs/replication_preflight_job')
    await ReplicationPreflightJob.dispatch(session.id)
    return session
  }

  async stopSession(reason = 'Stopped from the Replicate page'): Promise<void> {
    const session = await this.getCurrentSession()
    if (session) await this.endSession(session, reason)
    else await this.writeProvisionerConfig(null, await this.getSettings())
  }

  private async endSession(session: ReplicationSession, reason: string) {
    session.status = 'ended'
    session.ended_at = DateTime.now()
    session.end_reason = reason
    await session.save()
    await KVStore.clearValue('replication.token')
    await this.writeProvisionerConfig(null, await this.getSettings())
    await rm(join(TFTP_GRUB_DIR, 'hosts'), { recursive: true, force: true })
  }

  async deleteTarget(id: number) {
    await ReplicationTarget.query().where('id', id).delete()
  }

  /**
   * Gets everything ready to send: packs the Docker images and lists the content.
   * Run by ReplicationPreflightJob; arms/enables the provisioner when done.
   */
  async runPreflight(
    sessionId: string,
    onProgress: (pct: number, message: string) => Promise<void>
  ) {
    const session = await ReplicationSession.findOrFail(sessionId)
    if (session.status !== 'preparing') return

    session.preflight_stage = 'running'
    await session.save()

    try {
      const settings = await this.getSettings()
      await onProgress(2, 'Listing content')
      const manifest = await this.buildManifest(session.categories, async (pct, msg) => {
        session.preflight_progress = pct
        session.preflight_message = msg
        await session.save()
        await onProgress(pct, msg)
      })
      await writeJsonAtomic(MANIFEST_FILE, manifest)

      const fresh = await ReplicationSession.findOrFail(sessionId)
      if (fresh.status !== 'preparing') return
      fresh.preflight_stage = 'done'
      fresh.preflight_progress = 100
      fresh.preflight_message = null
      fresh.total_bytes = manifest.totalBytes + manifest.images.reduce((s, i) => s + i.size, 0)
      fresh.status = 'active'
      await fresh.save()
      await this.writeProvisionerConfig(fresh, settings)
      await onProgress(100, 'Ready')
    } catch (error) {
      const fresh = await ReplicationSession.find(sessionId)
      if (fresh) {
        fresh.preflight_stage = 'error'
        fresh.preflight_message = error instanceof Error ? error.message : String(error)
        await fresh.save()
        await this.endSession(fresh, `Preparation failed: ${fresh.preflight_message}`)
      }
      throw error
    }
  }

  private async buildManifest(
    categories: ReplicationCategoryId[],
    onProgress: (pct: number, message: string) => Promise<void>
  ): Promise<ReplicationManifest> {
    const files: ReplicationManifestFile[] = []
    for (const { category, dir } of categoryDirs(categories)) {
      const found: Array<{ path: string; size: number }> = []
      await walkFiles(STORAGE_ROOT, dir, found)
      for (const f of found)
        files.push({ category, path: f.path.replace(/^\/+/, ''), size: f.size })
    }

    const { refs, byService } = await this.collectImageRefs(categories.includes('apps'))
    const images = await this.exportImages(refs, async (done, total, ref) => {
      await onProgress(
        5 + Math.floor((done / Math.max(1, total)) * 90),
        `Packing app image ${done + 1} of ${total}: ${ref}`
      )
    })

    const appsToReplicate = categories.includes('apps') ? await this.getAppsToReplicate() : []
    const services = categories.includes('apps')
      ? appsToReplicate
          .filter((s) => images.some((i) => i.ref === s.container_image))
          .map((s) => ({ service_name: s.service_name, container_image: s.container_image }))
      : []

    const manifest: ReplicationManifest = {
      version: 1,
      sourceVersion: SystemService.getAppVersion(),
      createdAt: new Date().toISOString(),
      categories,
      totalBytes: files.reduce((s, f) => s + f.size, 0),
      files,
      images,
      services,
      records: await this.exportRecords(categories),
      settings: categories.includes('settings') ? await this.exportSettings() : {},
    }
    await writeJsonAtomic(
      join(REPLICATION_DIR, 'compose-images.json'),
      Object.fromEntries(
        Object.entries(byService).filter(([, ref]) => images.some((i) => i.ref === ref))
      )
    )
    return manifest
  }

  /** Images of the running NOMAD core containers, plus installed apps when they are replicated. */
  private async collectImageRefs(includeApps: boolean) {
    const docker = this.dockerService.docker
    const containers = await docker.listContainers({
      all: true,
      filters: { label: ['com.docker.compose.project=project-nomad'] },
    })
    const byService: Record<string, string> = {}
    const refs = new Set<string>()
    for (const container of containers) {
      let ref = container.Image
      if (!ref || ref.startsWith('sha256:')) {
        const info = await docker
          .getImage(container.ImageID)
          .inspect()
          .catch(() => null)
        ref = info?.RepoTags?.[0] ?? ''
      }
      if (!ref) continue
      const service = container.Labels?.['com.docker.compose.service']
      if (service) byService[service] = ref
      refs.add(ref)
    }
    if (includeApps) {
      for (const app of await this.getAppsToReplicate()) refs.add(app.container_image)
    }
    return { refs: [...refs].sort(), byService }
  }

  /** `docker save`s each image once into storage/replication/images, reusing unchanged archives. */
  private async exportImages(
    refs: string[],
    onProgress: (done: number, total: number, ref: string) => Promise<void>
  ): Promise<ReplicationManifestImage[]> {
    await mkdir(IMAGES_DIR, { recursive: true })
    const docker = this.dockerService.docker
    const images: ReplicationManifestImage[] = []
    const keep = new Set<string>()

    for (const [index, ref] of refs.entries()) {
      await onProgress(index, refs.length, ref)
      const info = await docker
        .getImage(ref)
        .inspect()
        .catch(() => null)
      if (!info) {
        logger.warn(`[Replication] Image ${ref} is not present locally; replicas will not get it.`)
        continue
      }
      const file = imageArchiveName(ref)
      const archive = join(IMAGES_DIR, file)
      const idFile = `${archive}.id`
      keep.add(file).add(`${file}.id`)

      const cachedId = await readFile(idFile, 'utf8').catch(() => '')
      const cached = await stat(archive).catch(() => null)
      if (!cached || cachedId.trim() !== info.Id) {
        const tmp = `${archive}.tmp`
        const stream = (await docker.getImage(ref).get()) as NodeJS.ReadableStream
        await pipeline(stream, createWriteStream(tmp))
        await rename(tmp, archive)
        await writeFile(idFile, info.Id)
      }
      const { size } = await stat(archive)
      images.push({ ref, file, size })
    }

    for (const name of await readdir(IMAGES_DIR).catch(() => [] as string[])) {
      if (!keep.has(name)) await rm(join(IMAGES_DIR, name), { force: true })
    }
    return images
  }

  private async exportRecords(categories: ReplicationCategoryId[]): Promise<ExportedRecords> {
    const library = categories.includes('library')
    const maps = categories.includes('maps')
    const types = [...(library ? ['zim'] : []), ...(maps ? ['map'] : [])]
    return {
      installed_resources: types.length
        ? await db
            .from('installed_resources')
            .whereIn('resource_type', types)
            .select(
              'resource_id',
              'resource_type',
              'collection_ref',
              'version',
              'url',
              'file_path',
              'file_size_bytes',
              'installed_at'
            )
        : [],
      wikipedia_selections: library
        ? await db
            .from('wikipedia_selections')
            .where('status', 'installed')
            .select('option_id', 'url', 'filename', 'status')
        : [],
      collection_manifests:
        library || maps
          ? await db
              .from('collection_manifests')
              .select('type', 'spec_version', 'spec_data', 'fetched_at')
          : [],
      custom_library_sources: library
        ? await db
            .from('custom_library_sources')
            .where('is_default', false)
            .select('name', 'base_url')
        : [],
    }
  }

  private async exportSettings(): Promise<Record<string, string>> {
    const out: Record<string, string> = {}
    const rows = await db
      .from('kv_store')
      .whereIn('key', [...REPLICATION_KV_ALLOW_LIST])
      .select('key', 'value')
    for (const row of rows)
      if (row.value !== null && row.value !== undefined) out[row.key] = String(row.value)
    return out
  }

  async readManifest(): Promise<ReplicationManifest | null> {
    return readJson<ReplicationManifest>(MANIFEST_FILE)
  }

  // ---------------------------------------------------------- peer handlers

  /** The active session if the token matches it; null otherwise. */
  async authorizePeer(token: string | undefined): Promise<ReplicationSession | null> {
    if (!token) return null
    const current = await this.getToken()
    if (!current || !tokensEqual(current, token)) return null
    const session = await this.getCurrentSession()
    return session?.status === 'active' ? session : null
  }

  private async findTarget(session: ReplicationSession, mac: string) {
    return ReplicationTarget.query().where('session_id', session.id).where('mac', mac).first()
  }

  private async findOrCreateTarget(
    session: ReplicationSession,
    mac: string
  ): Promise<ReplicationTarget> {
    const existing = await this.findTarget(session, mac)
    if (existing) return existing
    const rows = await db.from('replication_targets').select('hostname')
    const used = rows.map((r) => r.hostname as string)
    return ReplicationTarget.create({
      session_id: session.id,
      mac,
      hostname: allocateHostname(used),
      ip: null,
      stage: 'booting',
      message: null,
      bytes_done: 0,
      bytes_total: 0,
      disk_bytes: null,
      ram_bytes: null,
      started_at: DateTime.now(),
      last_seen_at: DateTime.now(),
      finished_at: null,
    })
  }

  async renderUserDataFor(
    session: ReplicationSession,
    macParam: string,
    baseUrl: string
  ): Promise<string> {
    const settings = await this.getSettings()
    const mac = normalizeMac(macParam)
    const target = mac ? await this.findOrCreateTarget(session, mac) : null
    const hostname = target?.hostname ?? 'nomad'
    return renderUserData({
      baseUrl,
      hostname,
      username: settings.username,
      passwordHash: sha512Crypt(settings.password, randomCryptSalt()),
    })
  }

  async renderMetaDataFor(session: ReplicationSession, macParam: string): Promise<string> {
    const mac = normalizeMac(macParam)
    const target = mac ? await this.findOrCreateTarget(session, mac) : null
    return renderMetaData({
      instanceId: `nomad-${session.id.slice(0, 8)}-${(mac ?? 'unknown').replace(/:/g, '')}`,
      hostname: target?.hostname ?? 'nomad',
    })
  }

  /** early.sh: "OK <hostname>" to go ahead, "ABORT <reason>" to stop before the disk is touched. */
  async registerTarget(
    session: ReplicationSession,
    mac: string,
    info: { ip?: unknown; diskBytes?: unknown; ramBytes?: unknown }
  ): Promise<string> {
    const target = await this.findOrCreateTarget(session, mac)
    if (!targetNeedsOsInstall(target.stage)) {
      return `ABORT ${target.hostname} was already set up in this session. It will not be erased again.`
    }

    const disk = Number(info.diskBytes) || 0
    const manifest = await this.readManifest()
    const needed =
      (manifest?.totalBytes ?? 0) +
      (manifest?.images ?? []).reduce((s, i) => s + i.size, 0) +
      TARGET_DISK_HEADROOM_BYTES
    target.ip = typeof info.ip === 'string' && /^[\d.]{7,15}$/.test(info.ip) ? info.ip : target.ip
    target.disk_bytes = disk || null
    target.ram_bytes = Number(info.ramBytes) || null
    target.last_seen_at = DateTime.now()

    if (disk > 0 && disk < needed) {
      target.stage = 'rejected'
      target.message = `Disk too small: needs ${(needed / 1e9).toFixed(0)} GB, has ${(disk / 1e9).toFixed(0)} GB`
      await target.save()
      return `ABORT ${target.message}`
    }

    target.stage = 'installing-os'
    target.message = 'Installing Ubuntu'
    await target.save()
    return `OK ${target.hostname}`
  }

  async targetEnv(
    session: ReplicationSession,
    mac: string,
    sourceUrl: string,
    token: string
  ): Promise<string> {
    const target = await this.findOrCreateTarget(session, mac)
    const settings = await this.getSettings()
    return renderTargetEnv({
      sourceUrl,
      token,
      mac,
      hostname: target.hostname,
      finishAction: settings.finishAction,
    })
  }

  async updateTargetStatus(
    session: ReplicationSession,
    mac: string,
    body: {
      stage?: unknown
      message?: unknown
      bytesDone?: unknown
      bytesTotal?: unknown
      ip?: unknown
    }
  ) {
    const target = await this.findOrCreateTarget(session, mac)
    if (isTargetStage(body.stage)) target.stage = body.stage
    if (typeof body.message === 'string') target.message = body.message.slice(0, 500)
    if (Number.isFinite(Number(body.bytesDone))) target.bytes_done = Number(body.bytesDone)
    if (Number.isFinite(Number(body.bytesTotal)) && Number(body.bytesTotal) > 0)
      target.bytes_total = Number(body.bytesTotal)
    if (typeof body.ip === 'string' && /^[\d.]{7,15}$/.test(body.ip)) target.ip = body.ip
    target.last_seen_at = DateTime.now()
    if (target.stage === 'done' || target.stage === 'error') target.finished_at = DateTime.now()
    else target.finished_at = null
    await target.save()

    // Once Ubuntu is on disk, a network boot of this machine must not reinstall it.
    if (!targetNeedsOsInstall(target.stage)) {
      await mkdir(join(TFTP_GRUB_DIR, 'hosts'), { recursive: true })
      await writeFile(join(TFTP_GRUB_DIR, 'hosts', `${mac}.cfg`), renderGrubHostFile())
    }
  }

  /** Copy concurrency gate: at most maxParallel targets copy content at once. */
  async requestSlot(session: ReplicationSession, mac: string): Promise<boolean> {
    const settings = await this.getSettings()
    const target = await this.findOrCreateTarget(session, mac)
    target.last_seen_at = DateTime.now()
    if (target.stage === 'copying') {
      await target.save()
      return true
    }
    const staleBefore = DateTime.now().minus({ seconds: REPLICATION_DEFAULTS.slotStaleSeconds })
    const active = await ReplicationTarget.query()
      .where('session_id', session.id)
      .where('stage', 'copying')
      .where('last_seen_at', '>', staleBefore.toSQL({ includeOffset: false })!)
      .whereNot('id', target.id)
    if (active.length >= settings.maxParallel) {
      target.stage = 'waiting-slot'
      target.message = `Waiting: ${active.length} other box(es) are copying`
      await target.save()
      return false
    }
    target.stage = 'copying'
    target.message = 'Copying content'
    await target.save()
    return true
  }

  async renderScript(name: string, baseUrl: string): Promise<string | null> {
    const rel = SERVED_SCRIPTS[name]
    if (!rel) return null
    const script = await readFile(join(INSTALL_ASSETS_DIR, rel), 'utf8').catch(() => null)
    return script === null ? null : injectScriptVars(script, baseUrl)
  }

  async renderReplicaCompose(): Promise<string | null> {
    const template = await readFile(
      join(INSTALL_ASSETS_DIR, 'management_compose.yaml'),
      'utf8'
    ).catch(() => null)
    if (template === null) return null
    const byService =
      (await readJson<Record<string, string>>(join(REPLICATION_DIR, 'compose-images.json'))) ?? {}
    return rewriteComposeForReplica(template, byService)
  }

  async resolveImageArchive(file: string): Promise<string | null> {
    const manifest = await this.readManifest()
    if (!manifest?.images.some((i) => i.file === file)) return null
    return join(IMAGES_DIR, file)
  }

  async resolveContentFile(relPath: string): Promise<string | null> {
    if (!isSafeRelativePath(relPath)) return null
    const manifest = await this.readManifest()
    if (!manifest?.files.some((f) => f.path === relPath)) return null
    return join(STORAGE_ROOT, relPath)
  }

  /** Files under kit/ a PXE target needs: the ISO and the Docker apt repo. */
  async resolvePeerKitFile(relPath: string): Promise<string | null> {
    if (relPath === 'ubuntu.iso') return this.resolveKitFile('ubuntu.iso')
    if (!relPath.startsWith('apt/')) return null
    return this.resolveKitFile(relPath)
  }

  // --------------------------------------------------- target side (import)

  static async readImportRequest(): Promise<ReplicationImportRequest | null> {
    return readJson<ReplicationImportRequest>(IMPORT_REQUEST_FILE)
  }

  static async readImportResult(): Promise<ReplicationImportResult | null> {
    return readJson<ReplicationImportResult>(IMPORT_RESULT_FILE)
  }

  static async writeImportResult(status: ReplicationImportResult['status'], message: string) {
    await writeJsonAtomic(IMPORT_RESULT_FILE, {
      status,
      message,
      updatedAt: new Date().toISOString(),
    })
  }

  /**
   * Runs on a freshly provisioned box: copies the content from the source, then
   * recreates its library records, settings and apps. Safe to re-run; finished
   * files are skipped and records are upserted.
   */
  async runImport(request: ReplicationImportRequest) {
    const base = `${request.source}${peerBasePath(request.token)}`
    const mac = request.mac
    const report = async (
      stage: ReplicationTargetStage,
      message: string,
      extra: Record<string, unknown> = {}
    ) => {
      await ReplicationService.writeImportResult(
        stage === 'error' ? 'error' : stage === 'done' ? 'done' : 'running',
        message
      )
      await fetch(`${base}/targets/${encodeURIComponent(mac)}/status`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ stage, message, ...extra }),
        signal: AbortSignal.timeout(10_000),
      }).catch(() => undefined)
    }

    const manifestRes = await fetch(`${base}/manifest`)
    if (!manifestRes.ok)
      throw new Error(`The source NOMAD answered ${manifestRes.status} for the content list`)
    const manifest = (await manifestRes.json()) as ReplicationManifest

    // Wait for a copy slot so the source's network and disks aren't overwhelmed.
    for (;;) {
      const res = await fetch(`${base}/targets/${encodeURIComponent(mac)}/slot`, {
        method: 'POST',
      }).catch(() => null)
      const body = res?.ok ? ((await res.json()) as { granted?: boolean }) : null
      if (body?.granted) break
      await ReplicationService.writeImportResult(
        'running',
        'Waiting for a free copy slot on the source'
      )
      await new Promise((r) => setTimeout(r, 15_000))
    }

    const total = manifest.totalBytes
    let done = 0
    let lastReport = 0
    const progress = async (current: number, label: string, force = false) => {
      if (!force && Date.now() - lastReport < 5_000) return
      lastReport = Date.now()
      const pct = total ? Math.floor((current / total) * 100) : 100
      await report('copying', `Copying content ${pct}%: ${label}`, {
        bytesDone: current,
        bytesTotal: total,
      })
    }
    await progress(0, 'starting', true)

    for (const file of manifest.files) {
      if (!isSafeRelativePath(file.path))
        throw new Error(`Refusing unsafe path from source: ${file.path}`)
      const dest = join(STORAGE_ROOT, file.path)
      const existing = await stat(dest).catch(() => null)
      if (!existing || existing.size !== file.size) {
        const url = `${base}/files/${file.path.split('/').map(encodeURIComponent).join('/')}`
        await downloadWithResume(url, dest, file.size, (bytes) => {
          void progress(done + bytes, file.path)
        })
      }
      done += file.size
      await progress(done, file.path)
    }
    await progress(done, 'all files copied', true)

    await report('finalizing', 'Restoring library, settings and apps', {
      bytesDone: total,
      bytesTotal: total,
    })
    await applyRecords(manifest.records)
    await applySettings(manifest.settings)

    if (manifest.categories.includes('library')) {
      const { KiwixLibraryService } = await import('#services/kiwix_library_service')
      await new KiwixLibraryService().rebuildFromDisk().catch((err) => {
        logger.warn(`[Replication] Kiwix library rebuild failed: ${err?.message ?? err}`)
      })
    }

    const failedApps: string[] = []
    if (manifest.services.length > 0) {
      const order = await Service.query().whereIn(
        'service_name',
        manifest.services.map((s) => s.service_name)
      )
      // Dependencies (e.g. the vector database) go first.
      order.sort((a, b) => Number(b.is_dependency_service) - Number(a.is_dependency_service))
      for (const service of order) {
        const exported = manifest.services.find((s) => s.service_name === service.service_name)!
        await report('finalizing', `Installing ${service.friendly_name ?? service.service_name}`)
        if (service.installed) continue
        if (exported.container_image && service.container_image !== exported.container_image) {
          service.container_image = exported.container_image
          await service.save()
        }
        const ok = await this.installAndWait(service.service_name)
        if (!ok) failedApps.push(service.friendly_name ?? service.service_name)
      }
    }

    if (manifest.categories.includes('knowledge-base')) {
      try {
        const { RagService } = await import('#services/rag_service')
        const { OllamaService } = await import('#services/ollama_service')
        await new RagService(this.dockerService, new OllamaService()).scanAndSyncStorage()
      } catch (err: any) {
        logger.warn(`[Replication] Knowledge base re-index could not start: ${err?.message ?? err}`)
      }
    }

    if (failedApps.length > 0) {
      const message = `Content copied, but these apps failed to install: ${failedApps.join(', ')}. Install them from the Supply Depot.`
      await report('done', message)
    } else {
      await report('done', 'Done')
    }
    await rm(IMPORT_REQUEST_FILE, { force: true })
  }

  private async installAndWait(serviceName: string): Promise<boolean> {
    const result = await this.dockerService.createContainerPreflight(serviceName)
    if (!result.success) {
      logger.warn(`[Replication] ${serviceName}: ${result.message}`)
      return false
    }
    const deadline = Date.now() + 30 * 60_000
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 5_000))
      const service = await Service.query().where('service_name', serviceName).first()
      if (service?.installed) return true
      if (service && service.installation_status !== 'installing') return false
    }
    return false
  }
}

/** Plain HTTP download with Range resume into `<dest>.part`, renamed when complete. */
export async function downloadWithResume(
  url: string,
  dest: string,
  expectedSize: number,
  onBytes: (bytes: number) => void
) {
  await mkdir(dirname(dest), { recursive: true })
  const part = `${dest}.part`
  for (let attempt = 1; ; attempt++) {
    const partStat = await stat(part).catch(() => null)
    const have = partStat?.size ?? 0
    try {
      if (have < expectedSize || expectedSize === 0) {
        const res = await fetch(url, { headers: have > 0 ? { Range: `bytes=${have}-` } : {} })
        if (res.status === 416) {
          await rm(part, { force: true })
          throw new Error('Range not satisfiable, restarting file')
        }
        if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`)
        const append = res.status === 206 && have > 0
        let written = append ? have : 0
        const counter = new Transform({
          transform(chunk, _enc, cb) {
            written += chunk.length
            onBytes(written)
            cb(null, chunk)
          },
        })
        await pipeline(
          Readable.fromWeb(res.body as any),
          counter,
          createWriteStream(part, { flags: append ? 'a' : 'w' })
        )
      }
      const { size } = await stat(part)
      if (size !== expectedSize) {
        await rm(part, { force: true })
        throw new Error(`Size mismatch (${size} != ${expectedSize})`)
      }
      await rename(part, dest)
      return
    } catch (error) {
      if (attempt >= 5)
        throw new Error(
          `Downloading ${url} failed: ${error instanceof Error ? error.message : error}`
        )
      await new Promise((r) => setTimeout(r, attempt * 3_000))
    }
  }
}

const DATE_COLUMNS = new Set(['installed_at', 'fetched_at'])

function prepareRow(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(row)) {
    if (DATE_COLUMNS.has(key) && value) out[key] = new Date(value as string)
    else if (key === 'spec_data' && value !== null && typeof value === 'object')
      out[key] = JSON.stringify(value)
    else out[key] = value
  }
  return out
}

async function upsert(
  table: string,
  keys: string[],
  rows: Record<string, unknown>[],
  timestamps: boolean
) {
  for (const raw of rows) {
    const row = prepareRow(raw)
    if (timestamps) row.updated_at = new Date()
    const query = db.from(table)
    for (const key of keys) query.where(key, row[key] as any)
    const existing = await query.first()
    if (existing) {
      const update = db.from(table)
      for (const key of keys) update.where(key, row[key] as any)
      await update.update(row)
    } else {
      if (timestamps) row.created_at = new Date()
      await db.table(table).insert(row)
    }
  }
}

async function applyRecords(records: ExportedRecords) {
  await upsert(
    'installed_resources',
    ['resource_id', 'resource_type'],
    records.installed_resources ?? [],
    false
  )
  await upsert('wikipedia_selections', ['option_id'], records.wikipedia_selections ?? [], true)
  await upsert('collection_manifests', ['type'], records.collection_manifests ?? [], false)
  await upsert('custom_library_sources', ['base_url'], records.custom_library_sources ?? [], true)
}

async function applySettings(settings: Record<string, string>) {
  const allowed = new Set<string>(REPLICATION_KV_ALLOW_LIST)
  for (const [key, value] of Object.entries(settings ?? {})) {
    if (!allowed.has(key)) continue
    await KVStore.updateOrCreate({ key: key as KVStoreKey }, { value: String(value) })
  }
}

export function contentReadStream(path: string, start?: number, end?: number) {
  return createReadStream(path, start === undefined ? undefined : { start, end })
}
