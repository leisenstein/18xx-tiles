import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { getSiteSettings } from '@/api/site'
import TurnstileWidget from '@/components/TurnstileWidget'

export interface HumanCheck {
  // The widget to place in the form, or null when the check is off.
  widget: ReactNode
  // The token to send with the request (null until the check passes, and always null when it is off).
  token: string | null
  // True once the form may be sent: the check passed, or it is off.
  ready: boolean
  // Draw a fresh widget. Call after every attempt that was sent: a token works only once.
  reset: () => void
}

// The person check (Turnstile) for a form that sends email: register, forgot password, resend confirmation. Asks the API whether the check is on.
export function useHumanCheck(): HumanCheck {
  const [siteKey, setSiteKey] = useState<string | null | undefined>(undefined) // undefined: still asking the API
  const [token, setToken] = useState<string | null>(null)
  const [round, setRound] = useState(0)

  useEffect(() => {
    let live = true
    void getSiteSettings().then((settings) => {
      if (live) setSiteKey(settings.turnstileSiteKey)
    })
    return () => {
      live = false
    }
  }, [])

  const reset = useCallback(() => {
    setToken(null)
    setRound((r) => r + 1) // a new key mounts a new widget
  }, [])

  return {
    widget: siteKey ? <TurnstileWidget key={round} siteKey={siteKey} onToken={setToken} /> : null,
    token,
    ready: siteKey === null || token !== null,
    reset,
  }
}
