import type { FastifyReply } from 'fastify';
import { ProviderInUseError, ProviderKeyExistsError, ProviderSettingsError } from '@/lib/providers/errors';
import { ManagedProviderError, ManagedProviderReadOnlyError, PlatformRecordReadOnlyError } from '@/lib/services/providers/managedProviderErrors';
import { ManagedByPersonalDevicesError } from '@/lib/services/models/deviceModelErrors';
import { ProviderEndpointError } from '@/lib/services/providers/providerEndpointGuard';
import { ModelHubRowInUseError } from '@/enterprise/model-hub-deletions';

/** A provider configuration the console refuses: an endpoint the outbound guard does not allow, or a setting the driver cannot work with. */
export function isProviderConfigError(error: unknown): error is ProviderEndpointError | ProviderSettingsError {
  return error instanceof ProviderEndpointError || error instanceof ProviderSettingsError;
}

/**
 * The one HTTP mapping of a provider configuration the console refuses, shared by every route that creates, updates
 * or tests a provider (dashboard and client API alike): an endpoint the outbound guard does not allow
 * (`ProviderEndpointError`) and a setting the driver cannot work with (`ProviderSettingsError`) are the caller's to fix,
 * so both answer 400 `{ error, code, field }` - `field` names the form field, `code` tells the two apart. A key the
 * tenant already has (`ProviderKeyExistsError`) is a conflict: 409 `{ error, code: 'duplicate_key' }`.
 *
 * Returns true when it answered; any other error is left to the route.
 */
export function sendProviderConfigError(reply: FastifyReply, error: unknown): boolean {
  if (isProviderConfigError(error)) {
    void reply.code(400).send({ error: error.message, code: error.code, field: error.field });
    return true;
  }
  if (error instanceof ManagedProviderReadOnlyError) {
    void reply.code(403).send({ error: error.message });
    return true;
  }
  if (error instanceof PlatformRecordReadOnlyError) {
    void reply.code(403).send({ error: error.message, code: error.code });
    return true;
  }
  if (error instanceof ManagedByPersonalDevicesError) {
    void reply.code(409).send({ error: error.message, code: error.code });
    return true;
  }
  if (error instanceof ModelHubRowInUseError) {
    void reply.code(409).send({ ...error.details, error: error.message, code: error.code });
    return true;
  }
  if (error instanceof ManagedProviderError) {
    void reply.code(400).send({ error: error.message, code: error.code });
    return true;
  }
  if (error instanceof ProviderInUseError) {
    void reply.code(409).send({ error: error.message, code: error.code, instances: error.instanceKeys });
    return true;
  }
  if (error instanceof ProviderKeyExistsError) {
    void reply.code(409).send({ error: error.message, code: error.code });
    return true;
  }
  return false;
}
