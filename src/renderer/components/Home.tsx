import { useState } from 'react'
import { useRecentsStore } from '../state/recentsStore'
import { newProject, openProject, openRecent } from '../menuCommands'
import logoUrl from '../assets/logo.png'

function formatRelativeTime(ts: number): string {
  const minutes = Math.round((Date.now() - ts) / 60000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  const days = Math.round(hours / 24)
  if (days < 30) return `${days}d ago`
  return new Date(ts).toLocaleDateString()
}

export default function Home() {
  const recents = useRecentsStore((s) => s.recents)
  const removeRecent = useRecentsStore((s) => s.removeRecent)
  const [missing, setMissing] = useState<Set<string>>(new Set())

  async function handleOpenRecent(path: string) {
    if (!(await openRecent(path))) setMissing((s) => new Set(s).add(path))
  }

  return (
    <div className="home">
      <aside className="home-sidebar">
        <div className="home-logo">
          <img src={logoUrl} alt="" width={26} height={26} />
          anycut
        </div>
        <nav className="home-nav">
          <div className="home-nav-item active">
            <span className="home-nav-icon">⌂</span>
            Home
          </div>
          <button className="home-nav-action" onClick={() => void openProject()}>
            <span className="home-nav-icon">⤒</span>
            Open Project…
          </button>
        </nav>
      </aside>

      <main className="home-main">
        <button className="home-create-banner" onClick={newProject}>
          <span className="home-create-icon">+</span>
          Create project
        </button>

        <section className="home-section">
          <h2>Recent projects</h2>
          {recents.length === 0 ? (
            <div className="home-empty">No projects yet — create your first one above.</div>
          ) : (
            <div className="home-grid">
              {recents.map((r) => (
                <div
                  key={r.path}
                  className={`home-card${missing.has(r.path) ? ' missing' : ''}`}
                  onClick={() => handleOpenRecent(r.path)}
                >
                  <div className="home-card-thumb">{missing.has(r.path) ? '⚠' : '▶'}</div>
                  <button
                    className="home-card-remove"
                    title="Remove from recents"
                    onClick={(e) => {
                      e.stopPropagation()
                      removeRecent(r.path)
                    }}
                  >
                    ×
                  </button>
                  <div className="home-card-name">{r.name}</div>
                  <div className="home-card-meta">{missing.has(r.path) ? 'File not found' : formatRelativeTime(r.updatedAt)}</div>
                </div>
              ))}
            </div>
          )}
        </section>
      </main>
    </div>
  )
}
