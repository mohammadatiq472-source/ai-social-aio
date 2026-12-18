/** Deployment-owned destinations; keep unconfigured installations visually unchanged. */
function httpUrl(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null
  try {
    const url = new URL(value.trim())
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null
  } catch {
    return null
  }
}

const destinations = [
  { key: 'home', label: '回家', url: httpUrl(import.meta.env.VITE_WORLD_HOME_URL) },
  { key: 'city', label: '出门', url: httpUrl(import.meta.env.VITE_WORLD_CITY_URL) },
].filter((entry) => entry.url !== null)

export function WorldEntryButtons({ compact = false }: { compact?: boolean }) {
  if (!destinations.length) return null
  return (
    <nav className={`world-entry${compact ? ' world-entry--compact' : ''}`} aria-label="3D 世界入口">
      {destinations.map(({ key, label, url }) => (
        <a key={key} className="world-entry__link" href={url!} target="_blank" rel="noopener noreferrer" aria-label={`${label}（在新标签页打开）`}>
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            {key === 'home' ? <><path d="m3 10 9-7 9 7v11H3Z" /><path d="M9 21v-8h6v8" /></> : <><path d="m3 6 6-3 6 3 6-3v15l-6 3-6-3-6 3Z" /><path d="M9 3v15M15 6v15" /></>}
          </svg>
          <span>{label}</span>
        </a>
      ))}
    </nav>
  )
}
