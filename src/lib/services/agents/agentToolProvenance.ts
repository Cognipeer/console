/**
 * Which tools one turn has used, and whether any of them comes from an outside source.
 *
 * What a tool of a remote, stdio or OpenAPI source (or an MCP tool of the Tools service, or a web page the agent
 * read) hands back is text somebody else wrote. A fact the agent writes to memory after reading it can outlive the
 * session and be read by other people (user, workspace and tenant scope), so the memory tools record where a fact
 * came from (`turnProvenanceTags`) and a memory write that reaches beyond the session waits for a person while the
 * turn has used an outside tool (`turnUsedOutsideTool`, read by `agentMemoryTools.ts`).
 *
 * The record lives next to the turn's knowledge exposure (the one object every turn, resumed turn and evaluation
 * item already opens): the same turn, sub-agents included, sees one record. Outside a turn there is none and nothing
 * is recorded.
 *
 * Not carried across a pause: a turn that continues after an approval starts a new record.
 */

import type { McpSourceType } from '@/lib/database/provider/types.extended';
import { currentKnowledgeExposure } from '@/lib/services/rag/access/exposure';

/** `outside`: the output is text of a source Console does not control. */
export type ToolOutputTrust = 'inside' | 'outside';

/** At most this many tools are named in a fact's provenance. */
const MAX_TOOLS_RECORDED = 8;
const MAX_NAME_LENGTH = 64;

/** MCP server source types whose tool output is somebody else's text. A composite republishes members that may be remote. */
const OUTSIDE_MCP_SOURCES: ReadonlySet<string> = new Set<McpSourceType>(['remote', 'stdio', 'openapi', 'composite']);

/** Tools-service tool types whose output is somebody else's text (a connector has its own, first-party integration). */
const OUTSIDE_TOOL_TYPES: ReadonlySet<string> = new Set(['mcp', 'openapi']);

export function mcpOutputTrust(sourceType: string | undefined): ToolOutputTrust {
    return sourceType !== undefined && OUTSIDE_MCP_SOURCES.has(sourceType) ? 'outside' : 'inside';
}

export function toolOutputTrust(type: string | undefined): ToolOutputTrust {
    return type !== undefined && OUTSIDE_TOOL_TYPES.has(type) ? 'outside' : 'inside';
}

class TurnToolUse {
    private readonly used = new Map<string, ToolOutputTrust>();

    note(name: string, trust: ToolOutputTrust): void {
        const key = name.slice(0, MAX_NAME_LENGTH);
        // A tool seen from an outside source stays outside, whatever else shares its name.
        if (this.used.get(key) === 'outside') return;
        this.used.set(key, trust);
    }

    get usedOutsideTool(): boolean {
        for (const trust of this.used.values()) if (trust === 'outside') return true;
        return false;
    }

    /** The tools used, outside ones first (a fact names the ones that matter before the cut). */
    names(): string[] {
        const outside = [...this.used].filter(([, trust]) => trust === 'outside').map(([name]) => name);
        const inside = [...this.used].filter(([, trust]) => trust === 'inside').map(([name]) => name);
        return [...outside, ...inside];
    }
}

const records = new WeakMap<object, TurnToolUse>();

function currentRecord(create: boolean): TurnToolUse | undefined {
    const exposure = currentKnowledgeExposure();
    if (!exposure) return undefined;
    let record = records.get(exposure);
    if (!record && create) {
        record = new TurnToolUse();
        records.set(exposure, record);
    }
    return record;
}

/** The turn used this tool and its output reached the run. Nothing outside a turn. */
export function noteToolOutput(name: string, trust: ToolOutputTrust): void {
    if (!name) return;
    currentRecord(true)?.note(name, trust);
}

/** Whether the turn so far used a tool of an outside source. */
export function turnUsedOutsideTool(): boolean {
    return currentRecord(false)?.usedOutsideTool === true;
}

/** The tag of a memory fact for one tool used in the turn: only characters a tag may carry. */
function provenanceTag(name: string): string {
    return `tool:${name.replace(/[^A-Za-z0-9_.:/-]/g, '_')}`;
}

/** What a fact written now records about the turn: `tool:<name>` for each tool used, and `outside_source` when one was an outside one. */
export function turnProvenanceTags(): string[] {
    const record = currentRecord(false);
    if (!record) return [];
    const names = record.names();
    if (names.length === 0) return [];
    return [
        ...(record.usedOutsideTool ? ['outside_source'] : []),
        ...names.slice(0, MAX_TOOLS_RECORDED).map(provenanceTag),
    ];
}

/**
 * Runs `execute`, then records the tool as used: its output (or its error text) is what reaches the model.
 * A call that never starts (a guardrail refused it) records nothing.
 */
export async function recordingToolOutput<T>(name: string, trust: ToolOutputTrust, execute: () => Promise<T>): Promise<T> {
    try {
        return await execute();
    } finally {
        noteToolOutput(name, trust);
    }
}
