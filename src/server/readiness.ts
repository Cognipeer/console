/**
 * Whether this process takes traffic (`/api/health/ready`, and the global API `onRequest` hook that answers 503 until
 * then). Two conditions:
 *
 * - bootstrap finished (`markApplicationReady`, the last step of bootstrap.ts): the providers are initialized;
 * - the tenant access check can answer (`isTenantAccessReady`): a hosted pod whose first read of the suspended tenants
 *   has not landed refuses every tenant, so it reports not ready and the load balancer keeps sending traffic to the
 *   pods that can answer. A later read that succeeds makes it ready; liveness is not affected, so it is not restarted.
 *
 * Small on purpose: bootstrap.ts re-exports `isApplicationReady`, and this module can be tested without booting.
 */
import { isTenantAccessReady } from '@/enterprise/tenant-access';

let applicationReady = false;

/** Called once, at the end of bootstrap. */
export function markApplicationReady(): void {
  applicationReady = true;
}

export function isApplicationReady(): boolean {
  return applicationReady && isTenantAccessReady();
}
