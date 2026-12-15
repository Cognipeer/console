/**
 * The OAuth apps the deployment offers every workspace (`OAUTH_APP_<PROVIDER>_CLIENT_ID` / `_CLIENT_SECRET`, see
 * `AppConfig.oauthApps`). Each workspace keeps its own record of such an app (`registration: 'deployment'`, key
 * `cognipeer-<provider>`, made by `syncDeploymentApps` in apps.ts), so its connections, limits and audit stay the
 * workspace's own. The record holds the client id; the secret is read from the environment at each use and only while
 * the environment still offers that very client (same provider, directory and client id), so a record never signs in
 * with a client it was not made for.
 */
import { getConfig, type DeploymentOAuthClient } from '@/lib/core/config';
import type { IOAuthApp } from '@/lib/database';
import { clientFingerprintOf, openAppSecret, type OAuthAppSecret } from './seal';

/** The keys of deployment apps; a workspace's own app cannot take one. */
export const DEPLOYMENT_APP_KEY_PREFIX = 'cognipeer-';

export function deploymentAppKey(provider: string): string {
  return `${DEPLOYMENT_APP_KEY_PREFIX}${provider}`;
}

/** The provider settings of the deployment's client (the Microsoft directory). */
export function deploymentSettingsOf(client: DeploymentOAuthClient): IOAuthApp['providerSettings'] | undefined {
  return client.directory ? { directory: client.directory } : undefined;
}

export function deploymentFingerprintOf(client: DeploymentOAuthClient): string {
  return clientFingerprintOf({ provider: client.provider, providerSettings: deploymentSettingsOf(client), clientId: client.clientId });
}

type DeploymentRecord = Pick<IOAuthApp, 'registration' | 'provider' | 'clientFingerprint'>;

function offeredClientOf(app: DeploymentRecord): DeploymentOAuthClient | null {
  if (app.registration !== 'deployment') return null;
  const client = getConfig().oauthApps.deployment.find((c) => c.provider === app.provider);
  return client && deploymentFingerprintOf(client) === app.clientFingerprint ? client : null;
}

/** False for a deployment app whose client the deployment no longer offers; true for every other app. */
export function deploymentOffers(app: DeploymentRecord): boolean {
  return app.registration !== 'deployment' || offeredClientOf(app) !== null;
}

/**
 * The app's client secret: a workspace app's sealed one, a deployment app's from the environment. Null when there is
 * none, it does not open for the app as it is now, or the deployment no longer offers the client.
 */
export function appSecretOf(app: DeploymentRecord & Pick<IOAuthApp, 'tenantId' | 'key' | 'clientRevision' | 'sealedSecret'>): OAuthAppSecret | null {
  if (app.registration !== 'deployment') return openAppSecret(app);
  const client = offeredClientOf(app);
  return client ? { clientSecret: client.clientSecret } : null;
}

/** An app something may sign in with or renew with now: turned on, and (a deployment app) still offered. */
export function appUsable(app: DeploymentRecord & Pick<IOAuthApp, 'status'>): boolean {
  return app.status === 'active' && deploymentOffers(app);
}
