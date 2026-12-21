import React from 'react';

export class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false, error: null };
  }

  static getDerivedStateFromError(error) {
    return { hasError: true, error };
  }

  componentDidCatch(error, errorInfo) {
    console.error("Uncaught runtime error captured by ErrorBoundary:", error, errorInfo);
    const msg = String(error?.message || '');
    const isChunkError =
      error?.name === 'ChunkLoadError' ||
      msg.includes('Failed to fetch dynamically imported module') ||
      msg.includes('Importing a module script failed');

    // Auto-reload once on stale post-deploy lazy chunk errors without wiping localStorage
    if (isChunkError && typeof window !== 'undefined' && !sessionStorage.getItem('darji_chunk_reload')) {
      sessionStorage.setItem('darji_chunk_reload', '1');
      window.location.reload();
    }
  }

  render() {
    if (this.state.hasError) {
      return (
        <div style={{
          minHeight: '100vh',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          background: '#0f172a',
          color: '#f8fafc',
          padding: '24px',
          fontFamily: 'Inter, system-ui, sans-serif'
        }}>
          <div style={{
            background: '#1e293b',
            border: '1px solid #334155',
            borderRadius: '12px',
            padding: '32px',
            maxWidth: '520px',
            textAlign: 'center',
            boxShadow: '0 20px 25px -5px rgba(0,0,0,0.5)'
          }}>
            <div style={{ fontSize: '40px', marginBottom: '16px' }}>⚠️</div>
            <h2 style={{ fontSize: '20px', fontWeight: '700', marginBottom: '12px' }}>DARJI App Protection</h2>
            <p style={{ fontSize: '13px', color: '#94a3b8', marginBottom: '20px' }}>
              A temporary runtime glitch occurred. Reload the page safely—your saved data and login stay intact.
            </p>
            <div style={{
              background: '#090d16',
              padding: '12px',
              borderRadius: '8px',
              fontSize: '12px',
              color: '#f87171',
              fontFamily: 'monospace',
              marginBottom: '24px',
              wordBreak: 'break-all'
            }}>
              {this.state.error?.toString()}
            </div>
            <div style={{ display: 'flex', gap: '10px', justifyContent: 'center', flexWrap: 'wrap' }}>
              <button
                onClick={() => {
                  sessionStorage.removeItem('darji_chunk_reload');
                  window.location.reload();
                }}
                style={{
                  background: '#c9a24b',
                  color: '#090d16',
                  fontWeight: '700',
                  padding: '12px 24px',
                  border: 'none',
                  borderRadius: '8px',
                  cursor: 'pointer',
                  fontSize: '14px'
                }}
              >
                Reload Page
              </button>
              <button
                onClick={() => {
                  localStorage.clear();
                  window.location.href = '/login';
                }}
                style={{
                  background: 'transparent',
                  color: '#cbd5e1',
                  fontWeight: '600',
                  padding: '12px 18px',
                  border: '1px solid #475569',
                  borderRadius: '8px',
                  cursor: 'pointer',
                  fontSize: '13px'
                }}
              >
                Reset Session & Login
              </button>
            </div>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}
