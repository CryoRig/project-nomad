import StyledButton from '~/components/StyledButton'
import { formatBytes } from '~/lib/util'
import type { ReplicationTargetInfo, ReplicationTargetStage } from '../../../types/replication'

const STAGE_LABELS: Record<ReplicationTargetStage, string> = {
  'booting': 'Booting',
  'installing-os': 'Installing Ubuntu',
  'installing-nomad': 'Installing NOMAD',
  'waiting-slot': 'Waiting for its turn',
  'copying': 'Copying content',
  'finalizing': 'Installing apps',
  'done': 'Done',
  'error': 'Error',
  'rejected': 'Refused',
}

function TargetProgress({ target }: { target: ReplicationTargetInfo }) {
  const pct = target.bytesTotal > 0 ? Math.min(100, Math.floor((target.bytesDone / target.bytesTotal) * 100)) : null
  return (
    <div className="min-w-40">
      <div className="text-sm font-medium">{STAGE_LABELS[target.stage] ?? target.stage}</div>
      {target.stage === 'copying' && pct !== null && (
        <>
          <div className="relative w-full h-2 bg-border-subtle rounded mt-1">
            <div className="absolute top-0 left-0 h-full bg-desert-green rounded" style={{ width: `${pct}%` }} />
          </div>
          <div className="text-xs text-text-muted mt-1">
            {formatBytes(target.bytesDone, 1)} of {formatBytes(target.bytesTotal, 1)} ({pct}%)
          </div>
        </>
      )}
    </div>
  )
}

export default function TargetsTable({
  targets,
  onRemove,
}: {
  targets: ReplicationTargetInfo[]
  onRemove?: (id: number) => void
}) {
  if (targets.length === 0) {
    return <p className="text-sm text-text-muted">No new boxes yet. Power one on and boot it from the network.</p>
  }
  return (
    <div className="overflow-x-auto">
      <table className="min-w-full text-sm">
        <thead>
          <tr className="text-left text-text-muted border-b border-border-subtle">
            <th className="py-2 pr-4">Box</th>
            <th className="py-2 pr-4">Network</th>
            <th className="py-2 pr-4">Progress</th>
            <th className="py-2 pr-4">Details</th>
            {onRemove && <th className="py-2" />}
          </tr>
        </thead>
        <tbody>
          {targets.map((t) => (
            <tr key={t.id} className="border-b border-border-subtle align-top">
              <td className="py-2 pr-4 font-semibold">{t.hostname}</td>
              <td className="py-2 pr-4">
                <div className="font-mono text-xs">{t.mac}</div>
                <div className="text-xs text-text-muted">{t.ip ?? ''}</div>
              </td>
              <td className="py-2 pr-4">
                <TargetProgress target={t} />
              </td>
              <td
                className={`py-2 pr-4 ${t.stage === 'error' || t.stage === 'rejected' ? 'text-red-600' : 'text-text-secondary'}`}
              >
                {t.message ?? ''}
              </td>
              {onRemove && (
                <td className="py-2">
                  {['done', 'error', 'rejected'].includes(t.stage) && (
                    <StyledButton variant="ghost" size="sm" onClick={() => onRemove(t.id)}>
                      Remove
                    </StyledButton>
                  )}
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
