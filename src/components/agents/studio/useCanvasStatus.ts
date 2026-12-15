'use client';

/**
 * Whether this workspace's agents may open canvases (`GET /api/canvas/status`, the enterprise `canvas` module), read
 * once per page load. The agent's Kanvas tab shows its switch, or a locked state that says why canvases are off.
 *
 *  - `loading`  : the answer is on its way;
 *  - `ready`    : `available`, `reason` (why not) and the platform `limits`;
 *  - `missing`  : the route does not exist (the community edition has no canvas module): the tab is left out;
 *  - `unknown`  : the server could not answer (asked again on the next page load). The switch stays usable: a run
 *                 checks the service itself.
 */

import { useEffect, useState } from 'react';

export interface CanvasLimitsView {
    maxContentBytes: number;
    maxPerConversation: number;
    maxVersions: number;
    maxBytesPerOwner: number;
}

export type CanvasStatusView =
    | { state: 'loading' }
    | { state: 'missing' }
    | { state: 'unknown' }
    | { state: 'ready'; available: boolean; reason?: 'platform' | 'package'; limits?: CanvasLimitsView };

let cached: CanvasStatusView | undefined;
let pending: Promise<CanvasStatusView> | null = null;

function positive(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** The answer's body, as the tab reads it (exported for the tests). */
export function canvasStatusFromBody(body: unknown): CanvasStatusView {
    const data = (body && typeof body === 'object' ? body : {}) as { available?: unknown; reason?: unknown; limits?: Record<string, unknown> };
    const limits = data.limits && typeof data.limits === 'object' ? data.limits : undefined;
    const maxContentBytes = positive(limits?.maxContentBytes);
    const maxPerConversation = positive(limits?.maxPerConversation);
    const maxVersions = positive(limits?.maxVersions);
    const maxBytesPerOwner = positive(limits?.maxBytesPerOwner);
    const available = data.available === true;
    return {
        state: 'ready',
        available,
        ...(!available ? { reason: data.reason === 'platform' ? 'platform' as const : 'package' as const } : {}),
        ...(maxContentBytes && maxPerConversation && maxVersions && maxBytesPerOwner
            ? { limits: { maxContentBytes, maxPerConversation, maxVersions, maxBytesPerOwner } }
            : {}),
    };
}

function loadCanvasStatus(): Promise<CanvasStatusView> {
    if (cached) return Promise.resolve(cached);
    if (!pending) {
        pending = fetch('/api/canvas/status', { cache: 'no-store' })
            .then(async (res): Promise<CanvasStatusView> => {
                if (res.status === 404) {
                    cached = { state: 'missing' };
                    return cached;
                }
                // 402 / 403: the module is not this tenant's (a guard refused before the handler could answer).
                if (res.status === 402 || res.status === 403) {
                    cached = { state: 'ready', available: false, reason: 'package' };
                    return cached;
                }
                if (!res.ok) return { state: 'unknown' };
                cached = canvasStatusFromBody(await res.json().catch(() => ({})));
                return cached;
            })
            .catch((): CanvasStatusView => ({ state: 'unknown' }))
            .finally(() => { pending = null; });
    }
    return pending;
}

/** Forget the answer (tests; a page that changed the license). */
export function resetCanvasStatusCache(): void {
    cached = undefined;
    pending = null;
}

export function useCanvasStatus(): CanvasStatusView {
    const [status, setStatus] = useState<CanvasStatusView>(cached ?? { state: 'loading' });
    useEffect(() => {
        let cancelled = false;
        void loadCanvasStatus().then((next) => {
            if (!cancelled) setStatus(next);
        });
        return () => { cancelled = true; };
    }, []);
    return status;
}
