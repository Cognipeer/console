import type { ReactNode } from 'react';
import { LoginSupportProvider } from '@/components/auth/LoginSupportLink';
import { getConfig } from '@/lib/core/config';

// The Support address is runtime configuration: read per request, not baked into the build.
export const dynamic = 'force-dynamic';

export default function LoginLayout({ children }: { children: ReactNode }) {
  return <LoginSupportProvider baseUrl={getConfig().support.baseUrl || null}>{children}</LoginSupportProvider>;
}
