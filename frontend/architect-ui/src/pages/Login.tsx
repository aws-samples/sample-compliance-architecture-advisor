import { useState } from 'react'
import { signIn } from '../auth'

export default function Login({ onLogin }: { onLogin: (user: string) => void }) {
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const expired = new URLSearchParams(window.location.search).get('expired') === '1'
  const [error, setError] = useState(expired ? 'Your session has expired. Please sign in again.' : '')
  const [loading, setLoading] = useState(false)

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    setError('')
    setLoading(true)
    try {
      const authUser = await signIn(username, password)
      onLogin(authUser.username)
    } catch (err: any) {
      setError(typeof err === 'string' ? err : err.message || 'Login failed')
    } finally {
      setLoading(false)
    }
  }

  return (
    <div style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24 }}>
      <div className="card" style={{ width: 420 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 12, marginBottom: 8 }}>
          <span style={{
            width: 36, height: 36, borderRadius: 8,
            background: 'var(--accent)', color: 'var(--primary)',
            display: 'grid', placeItems: 'center',
            fontWeight: 800, fontSize: 20,
          }}>F</span>
          <span style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
            <span style={{ color: 'var(--muted)', letterSpacing: 0.5, fontSize: 14 }}>FORGE</span>
            <span style={{ color: 'rgba(255,255,255,0.3)' }}>/</span>
            <span style={{ fontWeight: 700, fontSize: 18 }}>ArchitectIQ</span>
          </span>
        </div>
        <p style={{ textAlign: 'center', color: 'var(--muted)', marginBottom: 24, fontSize: 13 }}>
          Sign in with your organization credentials
        </p>
        <form onSubmit={handleSubmit}>
          <div className="form-group">
            <label>Username</label>
            <input type="text" value={username} onChange={e => setUsername(e.target.value)}
              placeholder="AD username" required autoFocus />
          </div>
          <div className="form-group">
            <label>Password</label>
            <input type="password" value={password} onChange={e => setPassword(e.target.value)}
              placeholder="Password" required />
          </div>
          {error && <p style={{ color: 'var(--error)', fontSize: 14, marginBottom: 12 }}>{error}</p>}
          <button type="submit" disabled={loading} style={{ width: '100%' }}>
            {loading ? 'Signing in...' : 'Sign In'}
          </button>
        </form>
      </div>
    </div>
  )
}
