import { useEffect, useState } from "react";

const SLOW_MS = 500;

/** True once `active` has lasted half a second, so quick work never flashes a spinner. */
export function useSlow(active: boolean, afterMs = SLOW_MS): boolean {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!active) return;
    const timer = setTimeout(() => setSlow(true), afterMs);
    return () => {
      clearTimeout(timer);
      setSlow(false);
    };
  }, [active, afterMs]);
  return active && slow;
}
