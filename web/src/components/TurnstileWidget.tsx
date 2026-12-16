import { useEffect, useRef, useState } from 'react'

// Cloudflare Turnstile, the "are you a person?" check (docs/SECURITY.md section 5). Shown on the forms that send email when the API has a site key
// (useHumanCheck). Cloudflare's script draws the widget; when it is satisfied it hands over a one-time token, which the form sends to the API.
// Most visitors only see a short "Verifying..." and never click anything.

interface TurnstileOptions {
  sitekey: string
  theme: 'auto' | 'light' | 'dark'
  callback: (token: string) => void
  'expired-callback': () => void
  'error-callback': () => void
}

interface TurnstileApi {
  render(element: HTMLElement, options: TurnstileOptions): string
  remove(widgetId: string): void
}

declare global {
  interface Window {
    turnstile?: TurnstileApi
  }
}

const SCRIPT_URL = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'

let scriptLoading: Promise<void> | null = null

// Adds Cloudflare's script to the page once. A failed load can be tried again (for example after a blocker is turned off).
function loadScript(): Promise<void> {
  scriptLoading ??= new Promise<void>((resolve, reject) => {
    const script = document.createElement('script')
    script.src = SCRIPT_URL
    script.async = true
    script.onload = () => resolve()
    script.onerror = () => {
      scriptLoading = null
      script.remove()
      reject(new Error('The person check could not load.'))
    }
    document.head.appendChild(script)
  })
  return scriptLoading
}

interface TurnstileWidgetProps {
  siteKey: string
  // Called with the token when the check passes, and with null when it expires or fails (the form must wait for a new one).
  onToken: (token: string | null) => void
}

export default function TurnstileWidget({ siteKey, onToken }: TurnstileWidgetProps) {
  const holder = useRef<HTMLDivElement>(null)
  const [failed, setFailed] = useState(false)
  // The latest onToken, so a new function from the parent does not redraw the widget.
  const latestOnToken = useRef(onToken)
  useEffect(() => {
    latestOnToken.current = onToken
  })

  useEffect(() => {
    let widgetId: string | undefined
    let cancelled = false
    loadScript()
      .then(() => {
        if (cancelled || !holder.current || !window.turnstile) return
        widgetId = window.turnstile.render(holder.current, {
          sitekey: siteKey,
          theme: 'auto',
          callback: (token) => latestOnToken.current(token),
          'expired-callback': () => latestOnToken.current(null),
          'error-callback': () => latestOnToken.current(null),
        })
      })
      .catch(() => {
        if (!cancelled) setFailed(true)
      })
    return () => {
      cancelled = true
      if (widgetId !== undefined) window.turnstile?.remove(widgetId)
    }
  }, [siteKey])

  return (
    <div className="space-y-1">
      <div ref={holder} className="min-h-[65px]" />
      {failed && (
        <p className="text-sm text-destructive">
          The &quot;are you a person&quot; check could not load. Check your connection, or allow challenges.cloudflare.com in any blocker, then reload the page.
        </p>
      )}
    </div>
  )
}
