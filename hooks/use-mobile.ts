import * as React from "react"

const MOBILE_BREAKPOINT = 768

// Media-query sync via useSyncExternalStore — no setState-in-effect cascade;
// the client snapshot reads the live viewport, the server snapshot defaults
// to desktop (belay is a desktop-first instrument).
export function useIsMobile() {
  const subscribe = React.useCallback((onChange: () => void) => {
    const mql = window.matchMedia(`(max-width: ${MOBILE_BREAKPOINT - 1}px)`)
    mql.addEventListener("change", onChange)
    return () => mql.removeEventListener("change", onChange)
  }, [])

  return React.useSyncExternalStore(
    subscribe,
    () => window.innerWidth < MOBILE_BREAKPOINT,
    () => false,
  )
}
