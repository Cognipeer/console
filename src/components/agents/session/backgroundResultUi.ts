/** One task a background result message reports: who it was and how it ended. */
export interface BackgroundResultView {
    runId: string;
    name: string;
    status: 'succeeded' | 'failed' | 'canceled';
}

const asRecord = (value: unknown): Record<string, unknown> =>
    value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

/**
 * The tasks a message reports when the server wrote it for background sub-agents' results (`origin:
 * 'background_subagent'`, `backgroundResults`: a stored message's metadata, or a live `user.message`'s data), or null
 * for any other message. Malformed entries are dropped; a status other than `succeeded` / `canceled` reads as `failed`.
 */
export function backgroundResultsOf(source: { origin?: unknown; backgroundResults?: unknown } | null | undefined): BackgroundResultView[] | null {
    if (source?.origin !== 'background_subagent' || !Array.isArray(source.backgroundResults)) return null;
    const out: BackgroundResultView[] = [];
    for (const item of source.backgroundResults) {
        const entry = asRecord(item);
        if (typeof entry.runId !== 'string' || !entry.runId) continue;
        out.push({
            runId: entry.runId,
            name: typeof entry.name === 'string' && entry.name ? entry.name : 'sub-agent',
            status: entry.status === 'succeeded' || entry.status === 'canceled' ? entry.status : 'failed',
        });
    }
    return out.length > 0 ? out : null;
}
