'use client';

/**
 * Whether this workspace's agents may use Cowork, and one agent's state in each portal it is in
 * (`GET /api/cowork/status?agentId=`, the enterprise `cowork` module). Read once per page load and agent, and again
 * after Cowork settings are saved or the agent is published (`resetCoworkStatusCache`). The agent's Cowork section
 * shows its switches and the portals, or a locked state that says why Cowork is off.
 *
 *  - `loading` : the answer is on its way;
 *  - `ready`   : `available`, `reason` (why not: the package or the platform); with an agent, what its published
 *                version asks for (`declared`), its state in each of its portals (`portals`) and the workspace's
 *                internet lists its commands may be given (`networkLists`);
 *  - `missing` : the route does not exist (the community edition has no Cowork module): the section is left out;
 *  - `unknown` : the server could not answer (asked again on the next page load). The switches stay usable: a run
 *                checks everything itself.
 */

import { useEffect, useState } from 'react';

export type CoworkToolGroupView = 'read' | 'write' | 'shell';

const GROUPS: readonly CoworkToolGroupView[] = ['read', 'write', 'shell'];

/** The agent's state in one portal: on (with groups), off in the portal, off on its row, or no group left. */
export interface CoworkPortalStatusView {
    id: string;
    key: string;
    name: string;
    state: 'on' | 'portal_off' | 'row_off' | 'no_groups';
    groups: CoworkToolGroupView[];
    awaiting: CoworkToolGroupView[];
}

/** One of the workspace's internet lists, as the agent's commands may be given it. */
export interface CoworkNetworkListView {
    id: string;
    name: string;
    hostCount: number;
}

export type CoworkStatusView =
    | { state: 'loading' }
    | { state: 'missing' }
    | { state: 'unknown' }
    | {
        state: 'ready';
        available: boolean;
        reason?: 'package' | 'platform';
        /** With an agent: the groups its published version asks for. */
        declared?: CoworkToolGroupView[];
        portals: CoworkPortalStatusView[];
        /** With an agent: the workspace's internet lists (absent when they could not be read). */
        networkLists?: CoworkNetworkListView[];
    };

const cached = new Map<string, CoworkStatusView>();
const pending = new Map<string, Promise<CoworkStatusView>>();
/** Bumped by a reset: an answer to a request made before it is not kept. */
let generation = 0;
/** The mounted sections, asked to load again after a reset. */
const listeners = new Set<() => void>();

function groupsOf(value: unknown): CoworkToolGroupView[] {
    return Array.isArray(value) ? GROUPS.filter((group) => value.includes(group)) : [];
}

const PORTAL_STATES: ReadonlyArray<CoworkPortalStatusView['state']> = ['on', 'portal_off', 'row_off', 'no_groups'];

function portalOf(value: unknown): CoworkPortalStatusView | null {
    if (!value || typeof value !== 'object') return null;
    const data = value as Record<string, unknown>;
    if (typeof data.id !== 'string' || typeof data.name !== 'string') return null;
    const state = PORTAL_STATES.find((known) => known === data.state) ?? 'portal_off';
    return {
        id: data.id,
        key: typeof data.key === 'string' ? data.key : '',
        name: data.name,
        state,
        groups: groupsOf(data.groups),
        awaiting: groupsOf(data.awaiting),
    };
}

function networkListOf(value: unknown): CoworkNetworkListView | null {
    if (!value || typeof value !== 'object') return null;
    const data = value as Record<string, unknown>;
    if (typeof data.id !== 'string' || typeof data.name !== 'string') return null;
    return { id: data.id, name: data.name, hostCount: typeof data.hostCount === 'number' ? data.hostCount : 0 };
}

/** The answer's body, as the section reads it (exported for the tests). */
export function coworkStatusFromBody(body: unknown): CoworkStatusView {
    const data = (body && typeof body === 'object' ? body : {}) as { available?: unknown; detail?: unknown; declared?: unknown; portals?: unknown; networkLists?: unknown };
    const available = data.available === true;
    if (!available) return { state: 'ready', available, reason: data.detail === 'platform' ? 'platform' : 'package', portals: [] };
    return {
        state: 'ready',
        available,
        ...(Array.isArray(data.declared) ? { declared: groupsOf(data.declared) } : {}),
        portals: Array.isArray(data.portals) ? data.portals.map(portalOf).filter((portal): portal is CoworkPortalStatusView => portal !== null) : [],
        ...(Array.isArray(data.networkLists)
            ? { networkLists: data.networkLists.map(networkListOf).filter((list): list is CoworkNetworkListView => list !== null) }
            : {}),
    };
}

function statusUrl(agentId: string): string {
    return agentId ? `/api/cowork/status?agentId=${encodeURIComponent(agentId)}` : '/api/cowork/status';
}

function loadCoworkStatus(agentId: string): Promise<CoworkStatusView> {
    const known = cached.get(agentId);
    if (known) return Promise.resolve(known);
    const inFlight = pending.get(agentId);
    if (inFlight) return inFlight;
    const asked = generation;
    const keep = (view: CoworkStatusView): CoworkStatusView => {
        if (asked === generation) cached.set(agentId, view);
        return view;
    };
    const request: Promise<CoworkStatusView> = fetch(statusUrl(agentId), { cache: 'no-store' })
        .then(async (res): Promise<CoworkStatusView> => {
            if (res.status === 404) return keep({ state: 'missing' });
            // 402 / 403: the module is not this tenant's (a guard refused before the handler could answer).
            if (res.status === 402 || res.status === 403) return keep({ state: 'ready', available: false, reason: 'package', portals: [] });
            if (!res.ok) return { state: 'unknown' };
            return keep(coworkStatusFromBody(await res.json().catch(() => ({}))));
        })
        .catch((): CoworkStatusView => ({ state: 'unknown' }))
        .finally(() => {
            if (pending.get(agentId) === request) pending.delete(agentId);
        });
    pending.set(agentId, request);
    return request;
}

/**
 * Forget every answer, and have every mounted Cowork section ask again: Cowork settings were saved (or found changed),
 * an agent was published, or the license changed. Also for the tests.
 */
export function resetCoworkStatusCache(): void {
    generation += 1;
    cached.clear();
    pending.clear();
    for (const reload of [...listeners]) reload();
}

/** The status, and with `agentId` that agent's state in its portals. */
export function useCoworkStatus(agentId?: string): CoworkStatusView {
    const key = agentId ?? '';
    const [status, setStatus] = useState<CoworkStatusView>(cached.get(key) ?? { state: 'loading' });
    useEffect(() => {
        let cancelled = false;
        let latest = 0;
        const load = () => {
            const mine = ++latest;
            void loadCoworkStatus(key).then((next) => {
                // Only the answer to the newest question counts (one asked before a reset may come back last).
                if (!cancelled && mine === latest) setStatus(next);
            });
        };
        load();
        listeners.add(load);
        return () => {
            cancelled = true;
            listeners.delete(load);
        };
    }, [key]);
    return status;
}
