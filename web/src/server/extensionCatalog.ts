type Rpc = { rpc(method: string, params: unknown): Promise<unknown> }
type Snapshot = { plugins: unknown; skills: unknown }
type Entry = { loadedAt: number | null; pending: Promise<Snapshot> }

const INSTALLED_TTL_MS = 60_000
const MIN_REFRESH_INTERVAL_MS = 5_000

export class ExtensionCatalog {
  private snapshots = new Map<string, Entry>()

  constructor(private server: Rpc) {}

  invalidate(): void {
    this.snapshots.clear()
  }

  read(cwd?: string, refresh = false): Promise<Snapshot> {
    const key = cwd || ''
    const cached = this.snapshots.get(key)
    const maxAge = refresh ? MIN_REFRESH_INTERVAL_MS : INSTALLED_TTL_MS
    if (cached && (cached.loadedAt === null || Date.now() - cached.loadedAt < maxAge)) {
      return cached.pending
    }

    // plugin/list can download the entire marketplace. The composer and the
    // installed directory only need plugin/installed and local skills.
    const params = cwd ? { cwds: [cwd] } : {}
    const entry: Entry = {
      loadedAt: null,
      pending: Promise.all([
        this.server.rpc('plugin/installed', params),
        this.server.rpc('skills/list', { ...params, forceReload: true }),
      ]).then(([plugins, skills]) => {
        entry.loadedAt = Date.now()
        return { plugins, skills }
      }).catch(error => {
        if (this.snapshots.get(key) === entry) this.snapshots.delete(key)
        throw error
      }),
    }

    this.snapshots.delete(key)
    if (this.snapshots.size >= 8) this.snapshots.delete(this.snapshots.keys().next().value!)
    this.snapshots.set(key, entry)
    return entry.pending
  }
}

export function localPluginListParams(params: Record<string, unknown> | null): Record<string, unknown> {
  // Old clients still have the generic RPC route. Keep it local even when an
  // already open tab sends the former forced global refresh.
  return { ...params, marketplaceKinds: ['local'], forceRefetch: false }
}
