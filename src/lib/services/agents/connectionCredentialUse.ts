/**
 * Who may decide where a provider's stored credentials are sent by a connected agent.
 *
 * A connected (external) agent that names a provider (`config.connection.credentialProviderKey`) sends that
 * provider's secret with every call to its endpoint (`config.connection.url`). Naming the provider, or moving the
 * endpoint to another origin while a provider is named, decides where the provider's credentials go, so it is asked
 * of the people who may decide that for the provider itself (see `providers-permission.ts`). Every writer of an
 * agent config (create, update, and the manifest import in both its forms) asks it through this module.
 */

import type { IAgentConfig } from '@/lib/database';

/**
 * The origin (scheme, host and port) of an endpoint URL, or null when it does not parse. Two URLs with the same
 * origin reach the same server; a path change stays on it.
 */
export function endpointOrigin(url: unknown): string | null {
    if (typeof url !== 'string' || !url.trim()) return null;
    try {
        return new URL(url.trim()).origin;
    } catch {
        return null;
    }
}

/** True when both URLs parse and share one origin. */
export function sameEndpointOrigin(a: unknown, b: unknown): boolean {
    const left = endpointOrigin(a);
    return left !== null && left === endpointOrigin(b);
}

/**
 * The provider reference of a connected agent's config: `undefined` when it names none, the trimmed key when it
 * is a string, and `null` when a value is present but is not a string (a raw import spec): such a value is never
 * treated as "no provider".
 */
function credentialReference(config: IAgentConfig | undefined): string | null | undefined {
    if (!config || config.kind !== 'external') return undefined;
    const connection = (config as { connection?: unknown }).connection;
    if (!connection || typeof connection !== 'object') return undefined;
    const raw = (connection as Record<string, unknown>).credentialProviderKey;
    if (raw === undefined || raw === null || raw === '') return undefined;
    if (typeof raw !== 'string') return null;
    return raw.trim() || undefined;
}

function connectionUrl(config: IAgentConfig | undefined): unknown {
    const connection = (config as { connection?: unknown } | undefined)?.connection;
    return connection && typeof connection === 'object' ? (connection as Record<string, unknown>).url : undefined;
}

/**
 * The field whose write decides where a provider's credentials are sent, else null: the config names a provider
 * the stored config did not (a new or different key, or a config that becomes a connected agent), or it keeps the
 * provider while the endpoint moves to another origin. Re-saving the stored connection, a path change on the same
 * server, or a connection without a provider asks nothing.
 */
export function providerCredentialChange(
    next: IAgentConfig | undefined,
    previous: IAgentConfig | undefined,
): string | null {
    const wanted = credentialReference(next);
    if (wanted === undefined) return null;
    if (wanted === null) return 'config.connection.credentialProviderKey';
    if (credentialReference(previous) !== wanted) return 'config.connection.credentialProviderKey';
    if (!sameEndpointOrigin(connectionUrl(next), connectionUrl(previous))) return 'config.connection.url';
    return null;
}

/** Why a write that decides where a provider's credentials go was refused. */
export const PROVIDER_CREDENTIAL_USE_MESSAGE =
    'Using a provider\'s stored credentials for a connected agent\'s endpoint needs admin access to Providers in this project. '
    + 'Ask a Providers administrator to set the endpoint and the credential provider, or enter an API key instead.';

/** Thrown by a writer that is not a route (the manifest import) when the caller may not make that decision. */
export class ProviderCredentialUseForbiddenError extends Error {
    readonly field: string;

    constructor(field: string) {
        super(PROVIDER_CREDENTIAL_USE_MESSAGE);
        this.name = 'ProviderCredentialUseForbiddenError';
        this.field = field;
    }
}

/** The 403 body for such a write. */
export function providerCredentialUseForbiddenBody(field: string): Record<string, unknown> {
    return {
        error: PROVIDER_CREDENTIAL_USE_MESSAGE,
        type: 'providers_admin_required',
        code: 'providers_admin_required',
        field,
    };
}

/**
 * `providerCredentialChange`, asked of the caller: the refused field when the write is such a decision and
 * `canUseProviderCredentials` is absent (fails closed) or answers no, else null.
 */
export async function providerCredentialRefusal(
    next: IAgentConfig | undefined,
    previous: IAgentConfig | undefined,
    canUseProviderCredentials: (() => Promise<boolean>) | undefined,
): Promise<string | null> {
    const field = providerCredentialChange(next, previous);
    if (!field) return null;
    if (canUseProviderCredentials && await canUseProviderCredentials()) return null;
    return field;
}

/** `providerCredentialRefusal` for writers that throw: `ProviderCredentialUseForbiddenError` on a refusal. */
export async function assertMayUseProviderCredentials(
    next: IAgentConfig | undefined,
    previous: IAgentConfig | undefined,
    canUseProviderCredentials: (() => Promise<boolean>) | undefined,
): Promise<void> {
    const field = await providerCredentialRefusal(next, previous, canUseProviderCredentials);
    if (field) throw new ProviderCredentialUseForbiddenError(field);
}

// ── Workload authorization grants ────────────────────────────────────────

/**
 * A connected agent set to `workload_grant` makes Console sign a grant for the calling agent and hand the access token
 * its authorization server issues to the agent's endpoint. Choosing that endpoint for it (turning it on, changing the
 * grant settings, or moving the endpoint while it is on) is asked of Agents administrators, through the same writers.
 */
function connectionField(config: IAgentConfig | undefined, field: string): unknown {
    const connection = (config as { connection?: unknown } | undefined)?.connection;
    return connection && typeof connection === 'object' ? (connection as Record<string, unknown>)[field] : undefined;
}

const usesWorkloadGrant = (config: IAgentConfig | undefined): boolean =>
    Boolean(config && config.kind === 'external' && connectionField(config, 'authType') === 'workload_grant');

function stableJson(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
    if (value && typeof value === 'object') {
        const entries = Object.keys(value as Record<string, unknown>)
            .sort()
            .filter((key) => (value as Record<string, unknown>)[key] !== undefined && (value as Record<string, unknown>)[key] !== '')
            .map((key) => `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`);
        return `{${entries.join(',')}}`;
    }
    return JSON.stringify(value ?? null);
}

/** The field whose write chooses where Console's workload grants go, else null. */
export function workloadGrantChange(next: IAgentConfig | undefined, previous: IAgentConfig | undefined): string | null {
    if (!usesWorkloadGrant(next)) return null;
    if (!usesWorkloadGrant(previous)) return 'config.connection.authType';
    const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
    if (text(connectionUrl(next)) !== text(connectionUrl(previous))) return 'config.connection.url';
    if (stableJson(connectionField(next, 'workloadGrant') ?? {}) !== stableJson(connectionField(previous, 'workloadGrant') ?? {})) {
        return 'config.connection.workloadGrant';
    }
    return null;
}

export const WORKLOAD_GRANT_USE_MESSAGE =
    'Choosing where Console sends workload authorization grants (a connected agent set to "Workload grant", its grant '
    + 'settings, or its endpoint while it uses them) needs admin access to Agents in this project: Console signs grants '
    + 'for the workspace\'s agents and hands the access tokens to that endpoint.';

export class WorkloadGrantUseForbiddenError extends Error {
    readonly field: string;

    constructor(field: string) {
        super(WORKLOAD_GRANT_USE_MESSAGE);
        this.name = 'WorkloadGrantUseForbiddenError';
        this.field = field;
    }
}

export function workloadGrantUseForbiddenBody(field: string): Record<string, unknown> {
    return { error: WORKLOAD_GRANT_USE_MESSAGE, type: 'agents_admin_required', code: 'agents_admin_required', field };
}

/** `workloadGrantChange`, asked of the caller: the refused field, else null. Absent `canUseWorkloadGrant` = refused. */
export async function workloadGrantRefusal(
    next: IAgentConfig | undefined,
    previous: IAgentConfig | undefined,
    canUseWorkloadGrant: (() => Promise<boolean>) | undefined,
): Promise<string | null> {
    const field = workloadGrantChange(next, previous);
    if (!field) return null;
    if (canUseWorkloadGrant && await canUseWorkloadGrant()) return null;
    return field;
}

/** `workloadGrantRefusal` for writers that throw: `WorkloadGrantUseForbiddenError` on a refusal. */
export async function assertMayUseWorkloadGrant(
    next: IAgentConfig | undefined,
    previous: IAgentConfig | undefined,
    canUseWorkloadGrant: (() => Promise<boolean>) | undefined,
): Promise<void> {
    const field = await workloadGrantRefusal(next, previous, canUseWorkloadGrant);
    if (field) throw new WorkloadGrantUseForbiddenError(field);
}
