import { useLayoutEffect } from 'react';
import { acquireChatOverlayLock } from '../lib/theme';

/**
 * Holds a chat-overlay lock while `active` is true, synchronously cancelling any active
 * top-layer chat View Transition before the overlay paints and suppressing new chat
 * snapshots / wave overlays until the overlay closes.
 */
export function useChatOverlayGuard(active: boolean): void {
  useLayoutEffect(() => {
    if (!active) return;
    return acquireChatOverlayLock();
  }, [active]);
}
