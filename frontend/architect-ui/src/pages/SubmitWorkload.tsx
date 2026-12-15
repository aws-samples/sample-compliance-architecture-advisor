import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { getArchitecture, listRequests, submitWorkload } from '../api/client'

export default function SubmitWorkload() {
  const navigate = useNavigate()
  const [form, setForm] = useState({ customerName: '', workloadName: '', workloadDescription: '' })
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [requests, setRequests] = useState<any[]>([])
  const [requestsLoading, setRequestsLoading] = useState(true)
  const [requestsError, setRequestsError] = useState('')
  // When a previous workload is loaded into the form, holds its requestId.
  // The submit button then becomes "View Architecture" and navigates to the
  // review screen instead of generating a new architecture. Editing any
  // field clears this (the user is now composing a new workload).
  const [loadedRequestId, setLoadedRequestId] = useState<string | null>(null)
  const [loadingRequestId, setLoadingRequestId] = useState<string | null>(null)

  useEffect(() => {
    listRequests()
      .then(d => setRequests(d.requests || []))
      .catch((err: any) => setRequestsError(err.message))
      .finally(() => setRequestsLoading(false))
  }, [])

  // Reset to a blank, editable form for composing a new workload.
  const startNewWorkload = () => {
    setForm({ customerName: '', workloadName: '', workloadDescription: '' })
    setLoadedRequestId(null)
    setError('')
  }

  const loadRequest = async (requestId: string) => {
    setLoadingRequestId(requestId)
    setError('')
    try {
      const item = await getArchitecture(requestId)
      setForm({
        customerName: item.customerName || '',
        workloadName: item.workloadName || '',
        workloadDescription: item.workloadDescription || '',
      })
      setLoadedRequestId(requestId)
      window.scrollTo({ top: 0, behavior: 'smooth' })
    } catch (err: any) {
      setError(err.message)
    } finally {
      setLoadingRequestId(null)
    }
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    // A loaded workload already has an architecture, view it instead of
    // generating a new one.
    if (loadedRequestId) {
      navigate(`/architecture/${loadedRequestId}`)
      return
    }
    setLoading(true)
    setError('')
    try {
      const result = await submitWorkload(form)
      if (result.requestId) {
        navigate(`/architecture/${result.requestId}`)
      } else {
        setError(result.error || 'Submission failed')
      }
    } catch (err: any) {
      setError(err.message)
    } finally {
      setLoading(false)
    }
  }

  return (
    <>
      <div className="container">
        <div className="card">
          <h2>Submit Your Workload</h2>
          <p className="hint">
            {loadedRequestId
              ? 'Viewing a previously submitted workload. Fields are read-only, click "New Workload" to compose a new one.'
              : 'Describe the workload you want to deploy on AWS. Our AI advisor will analyze it against organizational policies and generate a reference architecture with compliance considerations to review, plus a CloudFormation template that you must review and test before use.'}
          </p>
          <form onSubmit={handleSubmit}>
            <label htmlFor="customerName">Customer / Team Name <span style={{ color: 'var(--muted)', fontWeight: 400 }}>(optional)</span></label>
            <input
              id="customerName"
              value={form.customerName}
              onChange={e => setForm({ ...form, customerName: e.target.value })}
              placeholder="e.g., Acme Corp Platform Team"
              readOnly={!!loadedRequestId}
            />

            <label htmlFor="workloadName">Workload Name <span style={{ color: 'var(--muted)', fontWeight: 400 }}>(optional)</span></label>
            <input
              id="workloadName"
              value={form.workloadName}
              onChange={e => setForm({ ...form, workloadName: e.target.value })}
              placeholder="e.g., Customer Portal API"
              readOnly={!!loadedRequestId}
            />

            <label htmlFor="workloadDescription">Workload Description</label>
            <textarea
              id="workloadDescription"
              value={form.workloadDescription}
              onChange={e => setForm({ ...form, workloadDescription: e.target.value })}
              placeholder={`Describe your workload in detail. Include:\n• What the application does\n• Expected traffic/scale\n• Data storage needs\n• Integration requirements\n• Compliance requirements (HIPAA, PCI, etc.)\n• Any specific AWS services you'd like to use`}
              required
              readOnly={!!loadedRequestId}
            />

            {error && <p style={{ color: 'var(--error)', marginBottom: 16 }}>{error}</p>}

            <div style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
              <button className="btn" type="submit" disabled={loading}>
                {loading && <span className="spinner" />}
                {loading ? 'Analyzing Workload...' : loadedRequestId ? 'View Architecture' : 'Generate Architecture'}
              </button>
              {loadedRequestId && (
                <button className="btn btn-secondary" type="button" onClick={startNewWorkload} disabled={loading}>
                  New Workload
                </button>
              )}
            </div>
          </form>
        </div>

        {/* NOTE: shows ALL users' submissions (shared workspace). We
            probably want to scope this to the signed-in user in the
            future, see the matching note in backend/architect/
            list_requests/index.py. */}
        <div className="card">
          <h2>Previously Submitted Workloads{!requestsLoading && ` (${requests.length})`}</h2>
          {requestsLoading && <p className="hint">Loading previous workloads...</p>}
          {requestsError && <p style={{ color: 'var(--error)' }}>{requestsError}</p>}
          {!requestsLoading && !requestsError && requests.length === 0 && (
            <p className="hint">No workloads submitted yet. Submissions will appear here.</p>
          )}
          {!requestsLoading && !requestsError && requests.length > 0 && (
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 14, marginTop: 12 }}>
              <thead>
                <tr style={{ borderBottom: '2px solid var(--border)', textAlign: 'left' }}>
                  <th style={{ padding: '8px 12px' }}>Request ID</th>
                  <th style={{ padding: '8px 12px' }}>Description</th>
                  <th style={{ padding: '8px 12px' }}>Status</th>
                  <th style={{ padding: '8px 12px' }}>CFN</th>
                  <th style={{ padding: '8px 12px' }}>Created</th>
                </tr>
              </thead>
              <tbody>
                {requests.map(r => (
                  <tr key={r.requestId} style={{ borderBottom: '1px solid var(--border)' }}>
                    <td style={{ padding: '8px 12px' }}>
                      <button
                        type="button"
                        onClick={() => loadRequest(r.requestId)}
                        disabled={loadingRequestId === r.requestId}
                        style={{
                          background: 'none', border: 'none', padding: 0,
                          color: '#fff', font: 'inherit', cursor: 'pointer',
                          textDecoration: 'underline',
                        }}
                      >
                        {loadingRequestId === r.requestId ? 'Loading…' : r.requestId?.slice(0, 8)}
                      </button>
                    </td>
                    <td style={{ padding: '8px 12px', maxWidth: 400, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {r.workloadDescription?.slice(0, 100) || '-'}
                    </td>
                    <td style={{ padding: '8px 12px' }}>
                      <span className={`status ${r.status === 'COMPLETED' ? 'status-completed' : r.status === 'FAILED' ? 'status-failed' : 'status-processing'}`}>
                        {r.status}
                      </span>
                    </td>
                    <td style={{ padding: '8px 12px', color: r.cfnStatus === 'COMPLETED' ? 'var(--success)' : 'var(--muted)' }}>
                      {r.cfnStatus || '-'}
                    </td>
                    <td style={{ padding: '8px 12px', color: 'var(--muted)', whiteSpace: 'nowrap' }}>
                      {r.createdAt ? new Date(r.createdAt * 1000).toLocaleString() : '-'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </>
  )
}
