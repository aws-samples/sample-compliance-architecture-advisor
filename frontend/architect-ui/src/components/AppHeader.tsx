import { getGroups } from '../auth'

interface AppHeaderProps {
  user: string | null
  onSignOut: () => void
}

const wrap: React.CSSProperties = {
  position: 'sticky',
  top: 0,
  zIndex: 50,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  padding: '12px 24px',
  background: '#0b1f3a',
  color: '#e9eef7',
  borderBottom: '1px solid rgba(255,255,255,0.08)',
}

const brand: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 12,
  textDecoration: 'none',
  color: 'inherit',
}

const logo: React.CSSProperties = {
  width: 28,
  height: 28,
  borderRadius: 6,
  background: '#f5b400',
  color: '#0b1f3a',
  display: 'grid',
  placeItems: 'center',
  fontWeight: 800,
  fontSize: 15,
}

const linkBtn: React.CSSProperties = {
  color: '#98a3b8',
  textDecoration: 'none',
  fontSize: 13,
  marginRight: 16,
}

const signOutBtn: React.CSSProperties = {
  padding: '4px 12px',
  fontSize: 12,
  cursor: 'pointer',
  background: 'transparent',
  color: '#e9eef7',
  border: '1px solid rgba(255,255,255,0.2)',
  borderRadius: 4,
}

export default function AppHeader({ user, onSignOut }: AppHeaderProps) {
  return (
    <div style={wrap}>
      <a href="/" style={brand}>
        <span style={logo}>F</span>
        <span>
          <span style={{ fontSize: 13, color: '#98a3b8' }}>FORGE / </span>
          <span style={{ fontWeight: 700 }}>ArchitectIQ</span>
        </span>
      </a>
      <div style={{ display: 'flex', alignItems: 'center' }}>
        {/* Only show the PACE link if this user is in forge-pace-admin;
            otherwise it dead-ends at a sign-in they can't pass. */}
        {getGroups().includes('forge-pace-admin') && (
          <a href="/evaluate/" style={linkBtn}>
            Open PACE →
          </a>
        )}
        {user && (
          <span style={{ fontSize: 13, color: '#98a3b8', marginRight: 12 }}>{user}</span>
        )}
        <button onClick={onSignOut} style={signOutBtn}>
          Sign Out
        </button>
      </div>
    </div>
  )
}
