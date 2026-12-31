import { Head } from '@inertiajs/react'
import { useEffect, useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import SettingsLayout from '~/layouts/SettingsLayout'
import StyledButton from '~/components/StyledButton'
import StyledSectionHeader from '~/components/StyledSectionHeader'
import Alert from '~/components/Alert'
import Input from '~/components/inputs/Input'
import Switch from '~/components/inputs/Switch'
import Select from '~/components/inputs/Select'
import { useNotifications } from '~/context/NotificationContext'
import { formatBytes } from '~/lib/util'
import api from '~/lib/api'
import TargetsTable from '~/components/replication/TargetsTable'
import type {
  ProvisionerState,
  ReplicationCategoryId,
  ReplicationFinishAction,
  ReplicationMode,
  ReplicationSettings,
  ReplicationStatusResponse,
} from '../../../types/replication'

const STATE_ALERT: Record<ProvisionerState, 'info' | 'success' | 'warning' | 'error'> = {
  SIDECAR_MISSING: 'error',
  DISABLED: 'info',
  PREPARING: 'info',
  NO_SPARE_PORT: 'warning',
  KIT_MISSING: 'warning',
  NO_LINK: 'info',
  PROBING: 'info',
  FOREIGN_DHCP: 'warning',
  SERVING: 'success',
  ARMED_WAITING_UNPLUG: 'warning',
  ARMED_WAITING_LINK: 'info',
  ARM_EXPIRED: 'warning',
  DISARMED_RETURNED: 'info',
  ERROR: 'error',
}

const STATE_TITLE: Record<ProvisionerState, string> = {
  SIDECAR_MISSING: 'Provisioner not running',
  DISABLED: 'Off',
  PREPARING: 'Getting ready',
  NO_SPARE_PORT: 'No spare network port',
  KIT_MISSING: 'Replication kit missing',
  NO_LINK: 'Waiting for a cable',
  PROBING: 'Checking the port',
  FOREIGN_DHCP: 'Another network detected - staying quiet',
  SERVING: 'Ready for new boxes',
  ARMED_WAITING_UNPLUG: 'Armed - unplug the network cable',
  ARMED_WAITING_LINK: 'Armed - connect the new box',
  ARM_EXPIRED: 'Arming expired',
  DISARMED_RETURNED: 'Back on the normal network',
  ERROR: 'Provisioner error',
}

function formatDuration(seconds: number | null): string {
  if (!seconds) return '-'
  const h = Math.floor(seconds / 3600)
  const m = Math.round((seconds % 3600) / 60)
  return h > 0 ? `about ${h} h ${m} min` : `about ${m} min`
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : 'Something went wrong.'
}

export default function ReplicatePage() {
  const { addNotification } = useNotifications()
  const queryClient = useQueryClient()

  const { data: status, isLoading } = useQuery({
    queryKey: ['replication-status'],
    queryFn: () => api.getReplicationStatus(),
    refetchInterval: 3000,
  })
  const { data: sessions } = useQuery({
    queryKey: ['replication-sessions'],
    queryFn: () => api.getReplicationSessions(),
    refetchInterval: 15000,
  })

  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: ['replication-status'] })
    queryClient.invalidateQueries({ queryKey: ['replication-sessions'] })
  }
  const onError = (error: unknown) => addNotification({ message: errorMessage(error), type: 'error' })

  const start = useMutation({
    mutationFn: (mode: ReplicationMode) => api.startReplication(mode),
    onSuccess: refresh,
    onError,
  })
  const stop = useMutation({ mutationFn: () => api.stopReplication(), onSuccess: refresh, onError })
  const saveSettings = useMutation({
    mutationFn: (patch: Partial<ReplicationSettings>) => api.updateReplicationSettings(patch),
    onSuccess: () => {
      refresh()
      addNotification({ message: 'Replication settings saved.', type: 'success' })
    },
    onError,
  })
  const buildKit = useMutation({
    mutationFn: () => api.buildReplicationKit(),
    onSuccess: () => {
      refresh()
      addNotification({ message: 'Downloading the replication kit. This can take a while.', type: 'success' })
    },
    onError,
  })
  const fetchKit = useMutation({
    mutationFn: (url: string) => api.fetchReplicationKit(url),
    onSuccess: refresh,
    onError,
  })
  const removeTarget = useMutation({
    mutationFn: (id: number) => api.deleteReplicationTarget(id),
    onSuccess: refresh,
    onError,
  })

  if (isLoading || !status) {
    return (
      <SettingsLayout>
        <Head title="Replicate | Project NOMAD" />
        <div className="xl:pl-72 w-full">
          <main className="px-12 py-6">
            <h1 className="text-4xl font-semibold mb-4">Replicate</h1>
            <p className="text-text-muted">Loading...</p>
          </main>
        </div>
      </SettingsLayout>
    )
  }

  return (
    <SettingsLayout>
      <Head title="Replicate | Project NOMAD" />
      <div className="xl:pl-72 w-full">
        <main className="px-12 py-6">
          <h1 className="text-4xl font-semibold mb-4">Replicate</h1>
          <p className="text-text-muted mb-4">
            Set up new NOMAD boxes from this one over a network cable. No internet needed: the new box gets Ubuntu,
            NOMAD and a copy of the content on this box. Its disk is erased.
          </p>

          <ImportBanner status={status} />
          <StatusCard
            status={status}
            onStart={(mode) => start.mutate(mode)}
            onStop={() => stop.mutate()}
            starting={start.isPending}
            stopping={stop.isPending}
            onRemoveTarget={(id) => removeTarget.mutate(id)}
          />
          <ContentCard status={status} onSave={(patch) => saveSettings.mutate(patch)} saving={saveSettings.isPending} />
          <LoginCard settings={status.settings} onSave={(patch) => saveSettings.mutate(patch)} saving={saveSettings.isPending} />
          <OptionsCard status={status} onSave={(patch) => saveSettings.mutate(patch)} saving={saveSettings.isPending} />
          <KitCard
            status={status}
            onBuild={() => buildKit.mutate()}
            building={buildKit.isPending}
            onFetch={(url) => fetchKit.mutate(url)}
            fetching={fetchKit.isPending}
          />
          <HowItWorks />

          <StyledSectionHeader title="History" className="mt-8 mb-4" />
          <div className="bg-surface-primary rounded-lg border-2 border-border-subtle p-6">
            {(sessions ?? []).filter((s) => s.status === 'ended').length === 0 ? (
              <p className="text-sm text-text-muted">No finished sessions yet.</p>
            ) : (
              <div className="space-y-6">
                {(sessions ?? [])
                  .filter((s) => s.status === 'ended')
                  .map((s) => (
                    <div key={s.id}>
                      <div className="text-sm font-semibold">
                        {new Date(s.startedAt).toLocaleString()} - {s.mode === 'armed' ? 'Armed' : 'Spare port'} -{' '}
                        {s.targets.filter((t) => t.stage === 'done').length} of {s.targets.length} box(es) done
                      </div>
                      {s.endReason && <div className="text-xs text-text-muted mb-2">{s.endReason}</div>}
                      <TargetsTable targets={s.targets} onRemove={(id) => removeTarget.mutate(id)} />
                    </div>
                  ))}
              </div>
            )}
          </div>
        </main>
      </div>
    </SettingsLayout>
  )
}

function ImportBanner({ status }: { status: ReplicationStatusResponse }) {
  const result = status.importStatus
  if (!result || result.status === 'done') return null
  return (
    <Alert
      type={result.status === 'error' ? 'error' : 'info'}
      variant="bordered"
      title={result.status === 'error' ? 'Copying content from the source NOMAD failed' : 'Copying content from the source NOMAD'}
      message={result.message}
      className="!mb-6"
    />
  )
}

function StatusCard({
  status,
  onStart,
  onStop,
  starting,
  stopping,
  onRemoveTarget,
}: {
  status: ReplicationStatusResponse
  onStart: (mode: ReplicationMode) => void
  onStop: () => void
  starting: boolean
  stopping: boolean
  onRemoveTarget: (id: number) => void
}) {
  const { provisioner, session, kit } = status
  const running = !!session
  const blocked = provisioner.state === 'SIDECAR_MISSING' || !kit.valid
  const singlePort = provisioner.candidates.length === 0

  return (
    <>
      <StyledSectionHeader title="Status" className="mt-8 mb-4" />
      <div className="bg-surface-primary rounded-lg border-2 border-border-subtle p-6 space-y-4">
        <Alert
          type={STATE_ALERT[provisioner.state] ?? 'info'}
          variant="bordered"
          title={STATE_TITLE[provisioner.state] ?? provisioner.state}
          message={
            provisioner.state === 'FOREIGN_DHCP' && provisioner.foreignDhcpServer
              ? `${provisioner.reason} (DHCP server ${provisioner.foreignDhcpServer})`
              : provisioner.reason
          }
        />

        {session?.status === 'preparing' && (
          <div>
            <div className="text-sm mb-1">{session.preflightMessage ?? 'Preparing...'}</div>
            <div className="relative w-full h-2 bg-border-subtle rounded">
              <div
                className="absolute top-0 left-0 h-full bg-desert-green rounded"
                style={{ width: `${session.preflightProgress}%` }}
              />
            </div>
          </div>
        )}

        <div className="text-sm text-text-secondary grid grid-cols-1 md:grid-cols-3 gap-2">
          <div>
            Port: <b>{provisioner.interface ?? (singlePort ? 'none spare' : provisioner.candidates.join(', '))}</b>
          </div>
          <div>
            Address: <b>{provisioner.address ?? '-'}</b>
          </div>
          <div>
            Time per box: <b>{formatDuration(status.estimatedSecondsPerTarget)}</b>
          </div>
        </div>

        <div className="flex flex-wrap gap-3">
          {!running ? (
            <>
              <StyledButton
                variant="primary"
                onClick={() => onStart('spare')}
                loading={starting}
                disabled={blocked || singlePort}
              >
                Start (spare port)
              </StyledButton>
              <StyledButton variant="secondary" onClick={() => onStart('armed')} loading={starting} disabled={blocked}>
                Arm (borrow the network port)
              </StyledButton>
            </>
          ) : (
            <StyledButton variant="danger" onClick={onStop} loading={stopping}>
              Stop
            </StyledButton>
          )}
        </div>
        {!running && singlePort && provisioner.state !== 'SIDECAR_MISSING' && (
          <p className="text-xs text-text-muted">
            This box has no free Ethernet port, so use Arm: it waits until you unplug the network cable, serves the new
            box on that port, and stops by itself when you plug the network back in.
          </p>
        )}

        {session && (
          <div className="pt-2">
            <h3 className="font-semibold mb-2">New boxes</h3>
            <TargetsTable targets={session.targets} onRemove={onRemoveTarget} />
          </div>
        )}
      </div>
    </>
  )
}

function ContentCard({
  status,
  onSave,
  saving,
}: {
  status: ReplicationStatusResponse
  onSave: (patch: Partial<ReplicationSettings>) => void
  saving: boolean
}) {
  const selected = new Set(status.settings.categories)
  const total = status.categorySizes.filter((c) => selected.has(c.id)).reduce((s, c) => s + c.bytes, 0)
  const locked = !!status.session

  const toggle = (id: ReplicationCategoryId, on: boolean) => {
    const next = new Set(selected)
    if (on) next.add(id)
    else next.delete(id)
    onSave({ categories: [...next] })
  }

  return (
    <>
      <StyledSectionHeader title="What to copy" className="mt-8 mb-4" />
      <div className="bg-surface-primary rounded-lg border-2 border-border-subtle p-6">
        <p className="text-sm text-text-secondary mb-2">
          Notes, chats, passwords and other personal data are never copied. Total selected:{' '}
          <b>{formatBytes(total, 1)}</b>.
        </p>
        {locked && <p className="text-xs text-text-muted mb-2">Stop replication to change this.</p>}
        <div className="divide-y divide-border-subtle">
          {status.categorySizes.map((c) => (
            <Switch
              key={c.id}
              checked={selected.has(c.id)}
              disabled={locked || saving}
              onChange={(on) => toggle(c.id, on)}
              label={`${c.label}${c.bytes > 0 ? ` (${formatBytes(c.bytes, 1)})` : ''}${c.available ? '' : ' - nothing on this box'}`}
              description={c.description}
            />
          ))}
        </div>
      </div>
    </>
  )
}

function LoginCard({
  settings,
  onSave,
  saving,
}: {
  settings: ReplicationSettings
  onSave: (patch: Partial<ReplicationSettings>) => void
  saving: boolean
}) {
  const [username, setUsername] = useState(settings.username)
  const [password, setPassword] = useState(settings.password)
  const [show, setShow] = useState(false)
  useEffect(() => {
    setUsername(settings.username)
    setPassword(settings.password)
  }, [settings.username, settings.password])

  const dirty = username !== settings.username || password !== settings.password
  return (
    <>
      <StyledSectionHeader title="Login on new boxes" className="mt-8 mb-4" />
      <div className="bg-surface-primary rounded-lg border-2 border-border-subtle p-6">
        <p className="text-sm text-text-secondary mb-4">
          Every new box gets this Linux account (for SSH or the console). Write it down. Each box is named
          nomad- plus a random number from 100 to 999 (for example nomad-487); the name is shown in the list above.
        </p>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 items-end">
          <Input name="replicationUsername" label="Username" value={username} onChange={(e) => setUsername(e.target.value)} />
          <Input
            name="replicationPassword"
            label="Password"
            type={show ? 'text' : 'password'}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            helpText="At least 8 characters."
          />
        </div>
        <div className="flex gap-3 mt-4">
          <StyledButton variant="ghost" onClick={() => setShow(!show)}>
            {show ? 'Hide password' : 'Show password'}
          </StyledButton>
          <StyledButton variant="primary" disabled={!dirty} loading={saving} onClick={() => onSave({ username, password })}>
            Save
          </StyledButton>
        </div>
      </div>
    </>
  )
}

function OptionsCard({
  status,
  onSave,
  saving,
}: {
  status: ReplicationStatusResponse
  onSave: (patch: Partial<ReplicationSettings>) => void
  saving: boolean
}) {
  const { settings, provisioner } = status
  const interfaceOptions = useMemo(() => {
    const names = new Set([...provisioner.candidates, ...(provisioner.uplink ? [provisioner.uplink] : [])])
    if (settings.interface !== 'auto') names.add(settings.interface)
    return [
      { value: 'auto', label: 'Automatic (first free port)' },
      ...[...names].map((n) => ({ value: n, label: n === provisioner.uplink ? `${n} (network port)` : n })),
    ]
  }, [provisioner.candidates, provisioner.uplink, settings.interface])

  return (
    <>
      <StyledSectionHeader title="Options" className="mt-8 mb-4" />
      <div className="bg-surface-primary rounded-lg border-2 border-border-subtle p-6 space-y-4">
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <Select
            name="replicationInterface"
            label="Replication port"
            value={settings.interface}
            disabled={saving}
            onChange={(value) => onSave({ interface: value })}
            options={interfaceOptions}
          />
          <Select
            name="replicationParallel"
            label="Boxes copying at once"
            value={String(settings.maxParallel)}
            disabled={saving}
            onChange={(value) => onSave({ maxParallel: Number(value) })}
            options={[1, 2, 3, 4, 6, 8].map((n) => ({ value: String(n), label: String(n) }))}
          />
          <Select
            name="replicationFinish"
            label="When a box is done"
            value={settings.finishAction}
            disabled={saving}
            onChange={(value) => onSave({ finishAction: value as ReplicationFinishAction })}
            options={[
              { value: 'poweroff', label: 'Beep and power off' },
              { value: 'reboot', label: 'Beep and restart' },
              { value: 'stay', label: 'Beep and stay on' },
            ]}
          />
        </div>
        <Switch
          checked={settings.countdown}
          disabled={saving}
          onChange={(on) => onSave({ countdown: on })}
          label="Show a 10 second countdown before erasing"
          description="Gives you a chance to stop a machine that was booted from the network by mistake."
        />
      </div>
    </>
  )
}

function KitCard({
  status,
  onBuild,
  building,
  onFetch,
  fetching,
}: {
  status: ReplicationStatusResponse
  onBuild: () => void
  building: boolean
  onFetch: (url: string) => void
  fetching: boolean
}) {
  const { kit, provisioner } = status
  const kitBuild = provisioner.kitBuild
  const kitFetch = status.kitFetch
  const [peerUrl, setPeerUrl] = useState('')
  const buildRunning = kitBuild.stage === 'running'
  const fetchRunning = !!kitFetch && ['active', 'waiting', 'delayed'].includes(kitFetch.state)

  return (
    <>
      <StyledSectionHeader title="Replication kit" className="mt-8 mb-4" />
      <div className="bg-surface-primary rounded-lg border-2 border-border-subtle p-6 space-y-4">
        <p className="text-sm text-text-secondary">
          The kit is the Ubuntu Server installer and the Docker packages new boxes are set up with. Download it once
          while this box is online, or copy it from another NOMAD on your network.
        </p>
        {kit.present ? (
          <Alert
            type={kit.valid ? (kit.matchesHost ? 'success' : 'info') : 'warning'}
            variant="bordered"
            title={kit.valid ? `Ubuntu ${kit.ubuntuVersionId} (${kit.ubuntuCodename}) - ${formatBytes(kit.sizeBytes, 1)}` : 'The kit is incomplete'}
            message={
              kit.valid
                ? kit.matchesHost
                  ? `Same Ubuntu release as this box. ${kit.builtAt ? `Built ${new Date(kit.builtAt).toLocaleDateString()}.` : ''}`
                  : `This box runs ${provisioner.host.prettyName ?? 'a different system'}; new boxes will get Ubuntu ${kit.ubuntuVersionId}.`
                : kit.problems.join(' - ')
            }
          />
        ) : (
          <Alert type="warning" variant="bordered" title="No kit yet" message="Download it or copy it from another NOMAD." />
        )}

        {(buildRunning || kitBuild.stage === 'error') && (
          <div className={`text-sm ${kitBuild.stage === 'error' ? 'text-red-600' : ''}`}>
            {kitBuild.message}
            {buildRunning && (
              <div className="relative w-full h-2 bg-border-subtle rounded mt-1">
                <div className="absolute top-0 left-0 h-full bg-desert-green rounded" style={{ width: `${kitBuild.progress}%` }} />
              </div>
            )}
          </div>
        )}
        <StyledButton
          variant="secondary"
          onClick={onBuild}
          loading={building || buildRunning}
          disabled={provisioner.state === 'SIDECAR_MISSING' || buildRunning || !!status.session}
        >
          {kit.present ? 'Download again (needs internet)' : 'Download kit (needs internet, about 3.5 GB)'}
        </StyledButton>

        <div className="flex items-end gap-3">
          <div className="flex-1">
            <Input
              name="replicationPeerUrl"
              label="Copy from another NOMAD"
              placeholder="http://192.168.1.20:8080"
              value={peerUrl}
              onChange={(e) => setPeerUrl(e.target.value)}
            />
          </div>
          <StyledButton
            variant="secondary"
            onClick={() => onFetch(peerUrl.trim())}
            loading={fetching || fetchRunning}
            disabled={!peerUrl.trim() || fetchRunning || !!status.session}
            className="mb-0.5"
          >
            Copy kit
          </StyledButton>
        </div>
        {kitFetch && (fetchRunning || kitFetch.state === 'failed') && (
          <div className={`text-sm ${kitFetch.state === 'failed' ? 'text-red-600' : ''}`}>
            {kitFetch.state === 'failed' ? `Copy failed: ${kitFetch.error ?? 'unknown error'}` : kitFetch.message || 'Starting...'}
            {fetchRunning && (
              <div className="relative w-full h-2 bg-border-subtle rounded mt-1">
                <div className="absolute top-0 left-0 h-full bg-desert-green rounded" style={{ width: `${kitFetch.progress}%` }} />
              </div>
            )}
          </div>
        )}
      </div>
    </>
  )
}

function HowItWorks() {
  return (
    <>
      <StyledSectionHeader title="How it works" className="mt-8 mb-4" />
      <div className="bg-surface-primary rounded-lg border-2 border-border-subtle p-6 text-sm text-text-secondary space-y-4">
        <div>
          <h3 className="font-semibold text-text-primary mb-1">With a spare network port (recommended)</h3>
          <ol className="list-decimal ml-5 space-y-1">
            <li>Connect the spare port of this box to the new machine, or to a switch with several new machines. Keep them off your regular network.</li>
            <li>Press <b>Start (spare port)</b>.</li>
            <li>Power on the new machines and pick network boot (often F12). They must boot in UEFI mode and have at least 8 GB of RAM.</li>
            <li>Wait. Each box beeps when done and powers off. A box that beeps every 30 seconds has a problem; check the list above.</li>
          </ol>
        </div>
        <div>
          <h3 className="font-semibold text-text-primary mb-1">With only one network port (Arm)</h3>
          <ol className="list-decimal ml-5 space-y-1">
            <li>Press <b>Arm</b>. You have 10 minutes for the next step.</li>
            <li>Unplug the network cable from this box and connect the new machine (or a switch with new machines) instead.</li>
            <li>Network-boot the new machines. While they install, this box is offline for everyone else.</li>
            <li>When they are done, plug the normal network back in. Replication stops by itself.</li>
          </ol>
        </div>
        <p>
          Safety: this box never hands out addresses on a cable where another network is present. If it sees another
          DHCP server it stays quiet. Viewers who plug a laptop into the replication cable are sent to a read-only
          progress page.
        </p>
      </div>
    </>
  )
}
