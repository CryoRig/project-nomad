import { randomBytes, randomInt } from 'node:crypto'
import {
  REPLICATION_CATEGORY_IDS,
  type ProvisionerState,
  type ReplicationCategoryId,
  type ReplicationFinishAction,
  type ReplicationSettings,
  type ReplicationTargetStage,
} from '../../types/replication.js'

// Pure helpers for Replicate (offline NOMAD-to-NOMAD provisioning). Nothing in
// here touches the database, Docker or the network so it can be unit-tested.

export interface ReplicationCategoryDef {
  id: ReplicationCategoryId
  label: string
  description: string
  /** Storage-relative directories copied for this category. */
  dirs: string[]
}

export const REPLICATION_CATEGORIES: ReplicationCategoryDef[] = [
  {
    id: 'library',
    label: 'Information Library',
    description: 'Wikipedia and every other ZIM archive, with their library records.',
    dirs: ['zim'],
  },
  {
    id: 'maps',
    label: 'Maps',
    description: 'Downloaded map regions and base map assets.',
    dirs: ['maps'],
  },
  {
    id: 'courses',
    label: 'Courses',
    description:
      'Kolibri channels and their videos and exercises. Learner accounts are not copied.',
    dirs: ['kolibri-gen2/content'],
  },
  {
    id: 'ai-models',
    label: 'AI models',
    description: 'Downloaded Ollama models.',
    dirs: ['ollama/models'],
  },
  { id: 'books', label: 'Books', description: 'The ebook library.', dirs: ['books'] },
  {
    id: 'knowledge-base',
    label: 'Knowledge base',
    description: 'Uploaded knowledge base documents. They are re-indexed on the new box.',
    dirs: ['kb_uploads'],
  },
  {
    id: 'translation',
    label: 'Translation',
    description: 'Offline translation language models.',
    dirs: ['translate/models'],
  },
  {
    id: 'apps',
    label: 'Apps',
    description: 'Installs the same apps, at the same versions, as on this box.',
    dirs: [],
  },
  {
    id: 'settings',
    label: 'Settings',
    description: 'Theme, AI and knowledge base preferences. No passwords, notes or chats.',
    dirs: [],
  },
  {
    id: 'replication-kit',
    label: 'Replication kit',
    description: 'Lets the new box set up further boxes on its own.',
    dirs: ['replication/kit'],
  },
]

/**
 * Settings copied to a new box with the "settings" category. Deliberately an
 * allow-list: anything holding secrets, per-box state or user data stays put.
 */
export const REPLICATION_KV_ALLOW_LIST = [
  'ui.theme',
  'ui.librarySearchEnabled',
  'ui.hasVisitedEasySetup',
  'ai.assistantCustomName',
  'ai.contextWindow',
  'ai.keepAlive',
  'ai.responseStyle',
  'ai.autoThinking',
  'ai.tasksModel',
  'ai.ollamaFlashAttention',
  'chat.suggestionsEnabled',
  'rag.enabled',
  'rag.minRelevance',
  'rag.relevanceCheck',
  'rag.defaultIngestPolicy',
  'system.earlyAccess',
] as const

export const REPLICATION_DEFAULTS = {
  username: 'nomad',
  maxParallel: 3,
  finishAction: 'poweroff' as ReplicationFinishAction,
  countdownSeconds: 10,
  armWindowMinutes: 10,
  /** A target holding a copy slot that has not reported in this long loses it. */
  slotStaleSeconds: 120,
  /** Rough figures for the time estimate on the Replicate page. */
  osInstallSeconds: 15 * 60,
  copyBytesPerSecond: 100 * 1000 * 1000,
}

const FINISH_ACTIONS: ReplicationFinishAction[] = ['poweroff', 'reboot', 'stay']

export function generatePassword(length = 12): string {
  // No look-alike characters: this gets read off a screen and typed on a keyboard.
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789'
  let out = ''
  for (let i = 0; i < length; i++) out += alphabet[randomInt(alphabet.length)]
  return out
}

export function generateToken(): string {
  return randomBytes(24).toString('base64url')
}

export const USERNAME_PATTERN = /^[a-z_][a-z0-9_-]{0,31}$/
export const INTERFACE_PATTERN = /^[A-Za-z0-9_.:@-]{1,15}$/

/** Fills in defaults and drops anything invalid from stored or submitted settings. */
export function normalizeReplicationSettings(
  raw: unknown,
  fallbackPassword?: string
): ReplicationSettings {
  const value = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>

  const iface =
    typeof value.interface === 'string' &&
    (value.interface === 'auto' || INTERFACE_PATTERN.test(value.interface))
      ? value.interface
      : 'auto'

  const username =
    typeof value.username === 'string' && USERNAME_PATTERN.test(value.username)
      ? value.username
      : REPLICATION_DEFAULTS.username

  const password =
    typeof value.password === 'string' && value.password.length >= 4 && value.password.length <= 128
      ? value.password
      : (fallbackPassword ?? generatePassword())

  const finishAction = FINISH_ACTIONS.includes(value.finishAction as ReplicationFinishAction)
    ? (value.finishAction as ReplicationFinishAction)
    : REPLICATION_DEFAULTS.finishAction

  const categories = Array.isArray(value.categories)
    ? REPLICATION_CATEGORY_IDS.filter((id) => (value.categories as unknown[]).includes(id))
    : [...REPLICATION_CATEGORY_IDS]

  const parallel = Number(value.maxParallel)
  const maxParallel =
    Number.isInteger(parallel) && parallel >= 1 && parallel <= 16
      ? parallel
      : REPLICATION_DEFAULTS.maxParallel

  return {
    interface: iface,
    username,
    password,
    countdown: typeof value.countdown === 'boolean' ? value.countdown : true,
    finishAction,
    categories,
    maxParallel,
  }
}

/** "AA-BB-cc:dd:ee:ff" -> "aa:bb:cc:dd:ee:ff", or null if it isn't a MAC address. */
export function normalizeMac(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const hex = value.trim().toLowerCase().replace(/[:-]/g, '')
  if (!/^[0-9a-f]{12}$/.test(hex)) return null
  return hex.match(/../g)!.join(':')
}

/**
 * Picks a random hostname "nomad-NNN" (NNN in 100..999), preferring names no earlier
 * target used. Once all 900 are taken, any name in the range is allowed again.
 */
export function allocateHostname(
  used: Iterable<string>,
  random: (min: number, max: number) => number = randomInt
): string {
  const taken = new Set(used)
  const free: number[] = []
  for (let n = 100; n <= 999; n++) {
    if (!taken.has(`nomad-${n}`)) free.push(n)
  }
  if (free.length > 0) return `nomad-${free[random(0, free.length)]}`
  return `nomad-${random(100, 1000)}`
}

export interface ByteRange {
  start: number
  end: number
}

/**
 * Parses a single-range HTTP Range header against a file size. Returns null for
 * no/unsupported header (serve the whole file) and 'unsatisfiable' for 416.
 */
export function parseRangeHeader(
  header: string | undefined | null,
  size: number
): ByteRange | null | 'unsatisfiable' {
  if (!header) return null
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!match) return null
  const [, startRaw, endRaw] = match
  if (startRaw === '' && endRaw === '') return null

  let start: number
  let end: number
  if (startRaw === '') {
    const suffix = Number(endRaw)
    if (suffix === 0) return 'unsatisfiable'
    start = Math.max(0, size - suffix)
    end = size - 1
  } else {
    start = Number(startRaw)
    end = endRaw === '' ? size - 1 : Math.min(Number(endRaw), size - 1)
  }
  if (start >= size || start > end) return 'unsatisfiable'
  return { start, end }
}

/** Rough time for one target from power-on to done, assuming a gigabit link. */
export function estimateSecondsPerTarget(totalBytes: number): number {
  return Math.round(
    REPLICATION_DEFAULTS.osInstallSeconds + totalBytes / REPLICATION_DEFAULTS.copyBytesPerSecond
  )
}

/** Storage-relative path check for files a peer asks for. */
export function isSafeRelativePath(path: string): boolean {
  if (!path || path.length > 1024) return false
  if (path.startsWith('/') || path.includes('\\') || path.includes('\0')) return false
  return path.split('/').every((part) => part !== '' && part !== '.' && part !== '..')
}

/** File name used for the cached `docker save` tarball of an image. */
export function imageArchiveName(ref: string): string {
  return `${ref.replace(/[^A-Za-z0-9._-]+/g, '_')}.tar`
}

/**
 * Rewrites the management compose template for a new box: every image is pinned
 * to exactly what this box is running, and nothing is pulled when it is already
 * present (it was loaded from this box), so the new box never needs the internet.
 * Services this box doesn't run (e.g. Dozzle removed by the user) are dropped:
 * their image can't be fetched offline and would make `compose up` fail.
 * "replaceme" placeholders are kept; the installer fills them with fresh secrets.
 */
export function rewriteComposeForReplica(
  template: string,
  imageByService: Record<string, string>
): string {
  const lines = template.split(/\r?\n/)
  const dropMissing = Object.keys(imageByService).length > 0
  let inServices = false
  let current: string | null = null
  let skipping = false
  const out: string[] = []

  for (const line of lines) {
    if (/^#/.test(line)) {
      if (!skipping) out.push(line)
      continue
    }
    if (/^\S/.test(line)) {
      inServices = /^services:\s*$/.test(line)
      current = null
      skipping = false
      out.push(line)
      continue
    }
    if (!inServices) {
      out.push(line)
      continue
    }

    const service = /^ {2}([A-Za-z0-9_.-]+):\s*$/.exec(line)
    if (service) {
      current = service[1]
      skipping = dropMissing && !imageByService[current]
      if (!skipping) out.push(line)
      continue
    }
    if (skipping) continue

    const image = /^( {4})image:\s*\S+(.*)$/.exec(line)
    if (image && current && imageByService[current]) {
      out.push(
        `${image[1]}image: ${imageByService[current]}${image[2].trimEnd() ? ` ${image[2].trim()}` : ''}`
      )
      continue
    }

    const pull = /^( {4})pull_policy:\s*always\b/.exec(line)
    out.push(pull ? `${pull[1]}pull_policy: missing` : line)
  }
  return out.join('\n')
}

const STATE_MESSAGES: Record<ProvisionerState, string> = {
  SIDECAR_MISSING:
    'The provisioner service is not running. Add it to your compose.yml (see the Replicate docs) and restart NOMAD.',
  DISABLED: 'Replication is off.',
  PREPARING: 'Getting everything ready to send (packing app images and listing content)...',
  NO_SPARE_PORT:
    'No free Ethernet port found. Plug a cable into a spare port, or use "Arm" to borrow the network port.',
  KIT_MISSING:
    'The replication kit is missing. Build it while online, or copy it from another NOMAD.',
  NO_LINK: 'Ready. Plug a switch or a new machine into the replication port.',
  PROBING: 'Checking the replication port for an existing network...',
  FOREIGN_DHCP:
    'Another network (DHCP server) was found on the replication port, so this box is staying quiet. Unplug that cable or use a different port.',
  SERVING:
    'Ready. Power on new machines connected to the replication port and boot them from the network (PXE).',
  ARMED_WAITING_UNPLUG: 'Armed. Unplug the network cable from this box now.',
  ARMED_WAITING_LINK:
    'Armed. Now connect the new machine (or a switch with the new machines) to this port.',
  ARM_EXPIRED: 'Arming expired because the network cable was not unplugged in time.',
  DISARMED_RETURNED: 'The normal network came back on the port, so replication stopped.',
  ERROR: 'The provisioner reported an error.',
}

export function provisionerStateMessage(state: ProvisionerState): string {
  return STATE_MESSAGES[state] ?? state
}

const TARGET_STAGES: ReplicationTargetStage[] = [
  'booting',
  'installing-os',
  'installing-nomad',
  'waiting-slot',
  'copying',
  'finalizing',
  'done',
  'error',
  'rejected',
]

export function isTargetStage(value: unknown): value is ReplicationTargetStage {
  return TARGET_STAGES.includes(value as ReplicationTargetStage)
}

/** Whether a target in this stage still has its OS install ahead of it (safe to wipe). */
export function targetNeedsOsInstall(stage: ReplicationTargetStage | null | undefined): boolean {
  return (
    !stage ||
    stage === 'booting' ||
    stage === 'installing-os' ||
    stage === 'error' ||
    stage === 'rejected'
  )
}

export function categoryDirs(
  categories: ReplicationCategoryId[]
): Array<{ category: ReplicationCategoryId; dir: string }> {
  return REPLICATION_CATEGORIES.filter((c) => categories.includes(c.id)).flatMap((c) =>
    c.dirs.map((dir) => ({ category: c.id, dir }))
  )
}
