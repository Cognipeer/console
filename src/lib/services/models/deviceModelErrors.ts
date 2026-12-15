/**
 * Errors of personal-device models (provider driver `device`), community side of the seam
 * (`@/enterprise/device-models`).
 */
import { DEVICE_MODEL_DRIVER } from '@/enterprise/device-models';

/** A device model was called but nothing in this edition / process answers for it: a clean 400, never a crash. */
export class DeviceModelUnavailableError extends Error {
  readonly status = 400;

  readonly code = 'model_unavailable';

  readonly type = 'invalid_request_error';

  constructor(modelKey: string) {
    super(`Model "${modelKey}" is served by personal devices and is not available in this deployment.`);
    this.name = 'DeviceModelUnavailableError';
  }
}

/** Passed to the Model Hub services by the Personal Devices module itself, the only writer of device models and providers. */
export interface ManagedByOption {
  managedBy?: 'device-models';
}

/**
 * The Personal Devices module (`device-models`) publishes and owns the models and providers of personal-device models
 * (driver `device`): through the Model Hub services they are read-only (409 `managed_by_personal_devices`) unless the
 * caller is that module itself.
 */
export function assertNotDeviceManaged(
  record: { driver?: string } | null | undefined,
  options?: ManagedByOption,
  subject: 'model' | 'provider' = 'model',
): void {
  if (record?.driver === DEVICE_MODEL_DRIVER && options?.managedBy !== 'device-models') {
    throw new ManagedByPersonalDevicesError(
      subject === 'provider' ? 'This provider is managed by Personal Devices and cannot be changed in Model Hub.' : undefined,
    );
  }
}

/** A device model / provider was changed through Model Hub: only Personal Devices manages them (HTTP 409). */
export class ManagedByPersonalDevicesError extends Error {
  readonly status = 409;

  readonly code = 'managed_by_personal_devices';

  constructor(message = 'This model is managed by Personal Devices and cannot be changed in Model Hub.') {
    super(message);
    this.name = 'ManagedByPersonalDevicesError';
  }
}
