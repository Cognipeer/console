/**
 * How a model-loop turn takes part in citations (see `citations.ts`): the registry it runs with, and what the
 * finished answer adds to the stored message.
 */

import type { IAgentConfig, IAgentConversationMessage } from '@/lib/database/provider/types.domain';
import { CitationRegistry, citationSeqOf, finalizeCitations, type MessageCitations } from './citations';
import { citationSettingsOf } from './citationSettings';

/**
 * The turn's registry: for an agent whose `config.citations` cites or lists its sources, numbered after what the
 * conversation issued. `registry.labels` says whether the model is told to cite (the system prompt and the stream
 * filter follow it).
 */
export function citationRegistryFor(
    config: Pick<IAgentConfig, 'citations'>,
    earlier: ReadonlyArray<{ citationSeq?: unknown }> | undefined,
): CitationRegistry | undefined {
    const settings = citationSettingsOf(config.citations);
    return settings.mode === 'off' ? undefined : new CitationRegistry(citationSeqOf(earlier), settings);
}

export type CitedAnswer = { text: string } & MessageCitations;

/** The raw answer without its markers, with the sources it cites or lists; `undefined` when the turn does neither. */
export function citeAnswer(raw: string, registry: CitationRegistry | undefined): CitedAnswer | undefined {
    return registry ? finalizeCitations(raw, registry) : undefined;
}

/**
 * The message fields a cited answer adds. `citations` / `citationMarks` / `retrievedSources` only when non-empty,
 * `citationSeq` whenever the turn had a registry (so the next turn keeps numbering). Without `keepMarks` (an output
 * guardrail changed the text, so the offsets no longer fit) the marks are left out.
 */
export function citationFieldsOf(
    cited: CitedAnswer | undefined,
    options: { keepMarks?: boolean } = {},
): Partial<Pick<IAgentConversationMessage, 'citations' | 'citationMarks' | 'citationSeq' | 'retrievedSources'>> {
    if (!cited) return {};
    return {
        ...(cited.citations.length > 0 ? { citations: cited.citations } : {}),
        ...(cited.citations.length > 0 && cited.citationMarks.length > 0 && options.keepMarks !== false ? { citationMarks: cited.citationMarks } : {}),
        ...(cited.retrievedSources?.length ? { retrievedSources: cited.retrievedSources } : {}),
        citationSeq: cited.citationSeq,
    };
}
