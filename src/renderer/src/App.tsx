function App() {
  const { electron, chrome, node } = window.runtime.versions

  return (
    <main className="app-shell">
      <section className="welcome-card">
        <span className="eyebrow">INVENTORY MANAGEMENT</span>
        <h1>IMS Local</h1>
        <p className="subtitle">Electron + React + TypeScript</p>
        <p className="description">本地桌面应用已准备就绪。</p>
        <dl className="version-grid">
          <div>
            <dt>Electron</dt>
            <dd>{electron}</dd>
          </div>
          <div>
            <dt>Chromium</dt>
            <dd>{chrome}</dd>
          </div>
          <div>
            <dt>Node.js</dt>
            <dd>{node}</dd>
          </div>
        </dl>
      </section>
    </main>
  )
}

export default App
