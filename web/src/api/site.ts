import { getJson } from './client'

// Public site settings (GET /api/site/settings, SiteController). turnstileSiteKey: the person check's site key, or null while the check is off.
export interface SiteSettings {
  turnstileSiteKey: string | null
}

let loading: Promise<SiteSettings> | null = null

// Loaded once per visit; later calls get the same answer. If the settings cannot be loaded, the person check counts as off: the forms still work,
// and if the API does require the check it says so in its answer.
export function getSiteSettings(): Promise<SiteSettings> {
  loading ??= getJson<SiteSettings>('/api/site/settings').catch(() => ({ turnstileSiteKey: null }))
  return loading
}
