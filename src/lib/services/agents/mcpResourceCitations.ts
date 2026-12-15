/**
 * MCP tool results and citations: a `resource_link` content item is a thing the tool points the model at (a document,
 * a page), so in a turn that cites it is a source. Only that item type counts; an address in free text never does.
 */

import { citeSource } from './citations';

/**
 * The result with each `resource_link` item labelled (`[source N] ` in front of its `text`), or the very same value
 * when the turn does not cite or the result holds no such item.
 */
export function labelMcpResourceLinks(result: unknown, tool: string): unknown {
    if (!result || typeof result !== 'object') return result;
    const content = (result as { content?: unknown }).content;
    if (!Array.isArray(content)) return result;
    let changed = false;
    const labelled = content.map((item: unknown) => {
        if (!item || typeof item !== 'object') return item;
        const link = item as { type?: unknown; uri?: unknown; name?: unknown; title?: unknown; text?: unknown };
        if (link.type !== 'resource_link' || typeof link.uri !== 'string' || !link.uri) return item;
        const title = [link.title, link.name, link.uri].find((v): v is string => typeof v === 'string' && v.trim().length > 0) ?? link.uri;
        const label = citeSource({ kind: /^https?:/i.test(link.uri) ? 'url' : 'file', title, url: link.uri, tool, retrieval: { from: 'mcp' } });
        if (!label) return item;
        changed = true;
        const text = typeof link.text === 'string' && link.text ? link.text : title;
        return { ...link, text: `${label}${text}` };
    });
    return changed ? { ...(result as Record<string, unknown>), content: labelled } : result;
}
