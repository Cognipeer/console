import type { CSSProperties } from 'react';

/**
 * The look of a button that is switched off for this viewer (the approval buttons and "Mark read-only" without the
 * admin level). The app shell restyles every button variant (`globals.css`, "Buttons"), which paints a disabled button
 * exactly like an enabled one; these buttons explain themselves in a hint beside them, so the disabled state is put
 * back here, on those buttons only (the shell's rules are not changed).
 */
export function disabledButtonLook(disabled: boolean): CSSProperties | undefined {
  return disabled ? { opacity: 0.45, cursor: 'not-allowed', filter: 'grayscale(0.6)' } : undefined;
}
