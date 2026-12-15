'use client';

import type { ReactNode } from 'react';
import { MantineProvider } from '@mantine/core';
import { theme } from '@/theme/theme';

/**
 * The app's MantineProvider. The theme is imported here, on the client side, because it carries functions
 * (the default chart `valueFormatter`) that cannot be passed as props from the server layout.
 */
export function AppMantineProvider({ children }: { children: ReactNode }) {
  return (
    <MantineProvider theme={theme} defaultColorScheme="light">
      {children}
    </MantineProvider>
  );
}
