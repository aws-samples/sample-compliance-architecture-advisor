import React, { useState } from 'react'
import ReactDOM from 'react-dom/client'
import { BrowserRouter, Routes, Route } from 'react-router-dom'
import SubmitWorkload from './pages/SubmitWorkload'
import ViewArchitecture from './pages/ViewArchitecture'
import Admin from './pages/Admin'
import Login from './pages/Login'
import AppHeader from './components/AppHeader'
import ErrorBoundary from './components/ErrorBoundary'
import { getCurrentUser, signOut } from './auth'
import './index.css'

function App() {
  const [user, setUser] = useState(getCurrentUser())

  if (!user) return <Login onLogin={setUser} />

  return (
    <BrowserRouter basename="/architect">
      <AppHeader
        user={user}
        onSignOut={() => {
          signOut()
          setUser(null)
        }}
      />
      <Routes>
        <Route path="/" element={<SubmitWorkload />} />
        <Route
          path="/architecture/:requestId"
          element={
            <ErrorBoundary boundary="architecture">
              <ViewArchitecture />
            </ErrorBoundary>
          }
        />
        <Route path="/admin" element={<Admin />} />
      </Routes>
    </BrowserRouter>
  )
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ErrorBoundary boundary="root">
      <App />
    </ErrorBoundary>
  </React.StrictMode>
)
