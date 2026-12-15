import { notFound, redirect } from 'next/navigation';
import { getCurrentIdentity } from '@/lib/auth/serverIdentity';

/**
 * OAuth apps are for owners and admins (the API checks the `oauth-apps` permission again). The role is the account's
 * current one, as for Providers.
 */
export default async function OAuthAppsLayout({ children }: { children: React.ReactNode }) {
  const identity = await getCurrentIdentity();
  if (!identity || identity.state !== 'active') redirect('/login');
  if (identity.role !== 'owner' && identity.role !== 'admin') notFound();
  return children;
}
