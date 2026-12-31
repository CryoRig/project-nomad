// Offline NOMAD-to-NOMAD provisioning ("Replicate"). See admin/docs/replication.md.

export const REPLICATION_CATEGORY_IDS = [
  'library',
  'maps',
  'courses',
  'ai-models',
  'books',
  'knowledge-base',
  'translation',
  'apps',
  'settings',
  'replication-kit',
] as const

export type ReplicationCategoryId = (typeof REPLICATION_CATEGORY_IDS)[number]

export type ReplicationFinishAction = 'poweroff' | 'reboot' | 'stay'

export type ReplicationMode = 'spare' | 'armed'

export interface ReplicationSettings {
  /** 'auto' or a host interface name (e.g. "enp3s0"). */
  interface: string
  username: string
  password: string
  countdown: boolean
  finishAction: ReplicationFinishAction
  categories: ReplicationCategoryId[]
  /** How many targets may copy content at the same time. */
  maxParallel: number
}

/**
 * States reported by the provisioner sidecar, plus the ones the admin overlays
 * (SIDECAR_MISSING, PREPARING) before the sidecar is involved.
 */
export type ProvisionerState =
  | 'SIDECAR_MISSING'
  | 'DISABLED'
  | 'PREPARING'
  | 'NO_SPARE_PORT'
  | 'KIT_MISSING'
  | 'NO_LINK'
  | 'PROBING'
  | 'FOREIGN_DHCP'
  | 'SERVING'
  | 'ARMED_WAITING_UNPLUG'
  | 'ARMED_WAITING_LINK'
  | 'ARM_EXPIRED'
  | 'DISARMED_RETURNED'
  | 'ERROR'

export interface HostOsInfo {
  id: string | null
  versionId: string | null
  codename: string | null
  prettyName: string | null
}

export interface KitBuildStatus {
  stage: 'idle' | 'running' | 'done' | 'error'
  progress: number
  message: string
  timestamp: string | null
}

/** Written by the sidecar to <shared>/status.json. */
export interface ProvisionerStatus {
  state: ProvisionerState
  reason: string
  interface: string | null
  candidates: string[]
  uplink: string | null
  address: string | null
  linkUp: boolean | null
  foreignDhcpServer: string | null
  host: HostOsInfo
  kitBuild: KitBuildStatus
  timestamp: string
}

/** Written by the admin to <shared>/config.json and read by the sidecar. */
export interface ProvisionerConfig {
  enabled: boolean
  mode: ReplicationMode
  interface: string
  armExpiresAt: string | null
  sessionId: string | null
  token: string | null
  countdownSeconds: number
  adminPort: number
  updatedAt: string
}

export interface ReplicationKitInfo {
  present: boolean
  valid: boolean
  problems: string[]
  ubuntuVersionId: string | null
  ubuntuCodename: string | null
  isoFile: string | null
  sizeBytes: number
  builtAt: string | null
  matchesHost: boolean
}

export type ReplicationTargetStage =
  | 'booting'
  | 'installing-os'
  | 'installing-nomad'
  | 'waiting-slot'
  | 'copying'
  | 'finalizing'
  | 'done'
  | 'error'
  | 'rejected'

export interface ReplicationTargetInfo {
  id: number
  sessionId: string
  mac: string
  hostname: string
  ip: string | null
  stage: ReplicationTargetStage
  message: string | null
  bytesDone: number
  bytesTotal: number
  diskBytes: number | null
  ramBytes: number | null
  startedAt: string | null
  lastSeenAt: string | null
  finishedAt: string | null
}

export interface ReplicationSessionInfo {
  id: string
  mode: ReplicationMode
  status: 'preparing' | 'active' | 'ended'
  categories: ReplicationCategoryId[]
  preflightStage: 'pending' | 'running' | 'done' | 'error'
  preflightProgress: number
  preflightMessage: string | null
  totalBytes: number
  startedAt: string
  endedAt: string | null
  endReason: string | null
  targets: ReplicationTargetInfo[]
}

export interface ReplicationCategorySize {
  id: ReplicationCategoryId
  label: string
  description: string
  bytes: number
  files: number
  available: boolean
}

export interface ReplicationStatusResponse {
  provisioner: ProvisionerStatus
  settings: ReplicationSettings
  kit: ReplicationKitInfo
  categorySizes: ReplicationCategorySize[]
  session: ReplicationSessionInfo | null
  estimatedSecondsPerTarget: number | null
  /** Status of a replication import on THIS box when it was itself provisioned. */
  importStatus: ReplicationImportResult | null
  /** Copying the kit from another NOMAD (filled in by the controller). */
  kitFetch?: ReplicationKitFetchStatus | null
}

export interface ReplicationKitFetchStatus {
  state: string
  progress: number
  message: string
  error: string | null
}

/** Read-only view for the public /replicate/status page (no credentials). */
export interface ReplicationPublicStatus {
  active: boolean
  mode: ReplicationMode | null
  provisionerState: ProvisionerState
  reason: string
  targets: ReplicationTargetInfo[]
}

export interface ReplicationManifestFile {
  category: ReplicationCategoryId
  /** Path relative to the storage root, always forward-slash separated. */
  path: string
  size: number
}

export interface ReplicationManifestImage {
  ref: string
  file: string
  size: number
}

/**
 * Only the image travels: the new box keeps its own seeded container config so
 * hardware-specific bits (GPU passthrough) are worked out on the new hardware.
 */
export interface ReplicationServiceExport {
  service_name: string
  container_image: string
}

export interface ReplicationManifest {
  version: 1
  sourceVersion: string
  createdAt: string
  categories: ReplicationCategoryId[]
  totalBytes: number
  files: ReplicationManifestFile[]
  images: ReplicationManifestImage[]
  services: ReplicationServiceExport[]
  records: {
    installed_resources: Record<string, unknown>[]
    wikipedia_selections: Record<string, unknown>[]
    collection_manifests: Record<string, unknown>[]
    custom_library_sources: Record<string, unknown>[]
  }
  settings: Record<string, string>
}

/** storage/.replication-import.json on a freshly provisioned box. */
export interface ReplicationImportRequest {
  source: string
  token: string
  mac: string
  hostname: string
}

/** storage/.replication-import-result.json, read by the target's firstboot script. */
export interface ReplicationImportResult {
  status: 'running' | 'done' | 'error'
  message: string
  updatedAt: string
}
