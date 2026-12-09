import { useState, useEffect } from 'react'
import { Link } from 'react-router-dom'
import { listRequests } from '../api/client'

export default function Admin() {
  const [requests, setRequests] = useState<any[]>([])
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    listRequests().then(d => { setRequests(d.requests || []); setLoading(false) })
  }, [])

  return (
    <>
      <div className="container">
        <Link to="/" className="back-link">← Home</Link>
        <div className="card">
          <h2>All Requests ({requests.length})</h2>
          {loading && <p>Loading...</p>}
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 14, marginTop: 12 }}>
            <thead>
              <tr style={{ borderBottom: '2px solid var(--border)', textAlign: 'left' }}>
                <th style={{ padding: '8px 12px' }}>Request ID</th>
                <th style={{ padding: '8px 12px' }}>Requested By</th>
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
                    <Link to={`/architecture/${r.requestId}`} style={{ color: 'var(--primary)' }}>
                      {r.requestId?.slice(0, 8)}
                    </Link>
                  </td>
                  <td style={{ padding: '8px 12px' }}>{r.requestedBy || '—'}</td>
                  <td style={{ padding: '8px 12px', maxWidth: 400, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {r.workloadDescription?.slice(0, 100) || '—'}
                  </td>
                  <td style={{ padding: '8px 12px' }}>
                    <span className={`status ${r.status === 'COMPLETED' ? 'status-completed' : r.status === 'FAILED' ? 'status-failed' : 'status-processing'}`}>
                      {r.status}
                    </span>
                  </td>
                  <td style={{ padding: '8px 12px', color: r.cfnStatus === 'COMPLETED' ? '#4caf50' : '#999' }}>
                    {r.cfnStatus || '—'}
                  </td>
                  <td style={{ padding: '8px 12px', color: '#999', whiteSpace: 'nowrap' }}>
                    {r.createdAt ? new Date(r.createdAt * 1000).toLocaleString() : '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </>
  )
}
