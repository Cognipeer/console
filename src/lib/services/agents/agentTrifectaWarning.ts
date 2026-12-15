/**
 * The save-time warning for the lethal trifecta (`agentLethalTrifecta.ts`): the same classification the
 * agent builder shows, run on the stored config and the records its bindings resolved to. It only warns;
 * nothing is refused.
 */

import type { IAgentConfig } from '@/lib/database/provider/types.domain';
import { expandAllToolBindings } from '@/components/agents/toolBindingModel';
import { boundToolKinds, hitlToolRows, type KindSourceRecord } from '@/components/agents/studio/hitlSettings';
import type { AgentToolConfig } from '@/components/agents/session/sessionTools';
import { classifyLethalTrifecta, type TrifectaTool } from './agentLethalTrifecta';
import { trifectaToolFacts, type TrifectaMcpRecord, type TrifectaToolRecord } from './agentLethalTrifectaFacts';

export const LETHAL_TRIFECTA_CODE = 'lethal_trifecta';
/** The stronger warning for an agent with the three whose exits nothing asks about (approval off, or every exit "Never ask"). */
export const LETHAL_TRIFECTA_UNGUARDED_CODE = 'lethal_trifecta_unguarded';

export interface TrifectaWarningRecords {
    tools: Array<KindSourceRecord & TrifectaToolRecord>;
    mcp: Array<KindSourceRecord & TrifectaMcpRecord>;
}

const NAMES_SHOWN = 3;

function listNames(tools: readonly TrifectaTool[]): string {
    const unique = [...new Set(tools.map((tool) => tool.name))];
    const shown = unique.slice(0, NAMES_SHOWN).join(', ');
    return unique.length > NAMES_SHOWN ? `${shown} +${unique.length - NAMES_SHOWN} more` : shown;
}

type TrifectaIssue = { field: string; message: string; code: string };

/** What the save check says about this config: nothing, or the warning, or (when nothing asks before data leaves) a stronger one beside it. */
export function lethalTrifectaWarnings(config: IAgentConfig, records: TrifectaWarningRecords): TrifectaIssue[] {
    const toolConfig = config as unknown as AgentToolConfig;
    const bindings = expandAllToolBindings(config.toolBindings ?? [], records.tools, records.mcp);
    const kinds = boundToolKinds(bindings, records.tools, records.mcp);
    const rows = hitlToolRows({ ...toolConfig, toolBindings: bindings }, config.humanInTheLoop, config.clientTools, kinds);
    const result = classifyLethalTrifecta(rows, {
        facts: trifectaToolFacts(bindings, records.tools, records.mcp),
        approvalOff: config.humanInTheLoop?.toolApproval?.enabled === false,
    });
    if (!result.complete) return [];
    const unguarded = result.unguardedExits.length > 0
        ? ` ${listNames(result.unguardedExits)} runs without approval.`
        : '';
    const warnings: TrifectaIssue[] = [{
        field: 'toolBindings',
        code: LETHAL_TRIFECTA_CODE,
        message: `This agent has the lethal trifecta: it can read private data (${listNames(result.privateData)}), reads content from outside (${listNames(result.untrustedContent)}), and can send data out (${listNames(result.externalComms)}). Text hidden in that content can make it send your data out.${unguarded} Keep approval on for the tools that send data out, bind the "Injection in tool results" guardrail, or split the work between agents.`,
    }];
    // Approval off leaves every exit unguarded, so `allExitsUnguarded` covers it; `approvalOff` says which reason to give.
    if (result.allExitsUnguarded) {
        const reason = result.approvalOff
            ? 'Tool approval is switched off for this agent'
            : 'Every tool of this agent that sends data out is set to run without approval';
        warnings.push({
            field: result.approvalOff ? 'humanInTheLoop.toolApproval.enabled' : 'humanInTheLoop.toolApproval.tools',
            code: LETHAL_TRIFECTA_UNGUARDED_CODE,
            message: `${reason}, and the agent has the lethal trifecta, so nothing asks a person before ${listNames(result.externalComms)} sends data out: text hidden in content from outside can make it send private data (${listNames(result.privateData)}) out unasked. Turn tool approval on for the tools that send data out, bind a guardrail that checks tool results, or remove one of the three (private data, content from outside, a way to send data out).`,
        });
    }
    return warnings;
}

/** The warning for this config, or null when the agent does not have all three. */
export function lethalTrifectaWarning(
    config: IAgentConfig,
    records: TrifectaWarningRecords,
): { field: string; message: string; code: string } | null {
    return lethalTrifectaWarnings(config, records)[0] ?? null;
}
