import { Head } from '@inertiajs/react'
import { useQuery } from '@tanstack/react-query'
import AppLayout from '~/layouts/AppLayout'
import TargetsTable from '~/components/replication/TargetsTable'
import api from '~/lib/api'

/**
 * Read-only progress page. The provisioner's captive DNS sends anyone who plugs
 * a laptop into the replication cable here.
 */
export default function ReplicateStatusPage() {
  const { data } = useQuery({
    queryKey: ['replication-public-status'],
    queryFn: () => api.getReplicationPublicStatus(),
    refetchInterval: 3000,
  })

  const targets = data?.targets ?? []
  const done = targets.filter((t) => t.stage === 'done').length

  return (
    <AppLayout>
      <Head title="Replication progress | Project NOMAD" />
      <div className="max-w-5xl mx-auto px-6 py-8">
        <h1 className="text-3xl font-semibold mb-2">Setting up new NOMAD boxes</h1>
        {!data ? (
          <p className="text-text-muted">Loading...</p>
        ) : !data.active ? (
          <p className="text-text-muted">Replication is not running on this NOMAD.</p>
        ) : (
          <>
            <p className="text-text-secondary mb-1">{data.reason}</p>
            <p className="text-sm text-text-muted mb-6">
              {done} of {targets.length} box(es) done. This page updates by itself.
            </p>
            <div className="bg-surface-primary rounded-lg border-2 border-border-subtle p-6">
              <TargetsTable targets={targets} />
            </div>
          </>
        )}
      </div>
    </AppLayout>
  )
}
