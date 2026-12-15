/**
 * Reads an agent definition document in whichever envelope it arrives:
 * JSON, YAML, or Markdown with YAML front-matter (Claude Managed Agents'
 * CLI files: `---\n<yaml>\n---\n<system prompt>`).
 *
 * Returns the parsed object plus the Markdown body, if any — the importer
 * decides what the body means (for a Claude agent it is the system prompt).
 */

import YAML from 'yaml';
import { getConfig } from '@/lib/core/config';

export interface ParsedAgentDocument {
    data: Record<string, unknown>;
    /** Markdown after the front-matter block, trimmed; undefined for plain JSON/YAML. */
    body?: string;
    envelope: 'json' | 'yaml' | 'markdown';
}

export class AgentDocumentParseError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'AgentDocumentParseError';
    }
}

/**
 * Largest document accepted (`AGENT_IMPORT_MAX_DOCUMENT_BYTES`, 2 MiB by default): a guard
 * against a pasted or uploaded file too large to parse, not a measure of a real definition.
 */
export function maxAgentDocumentBytes(): number {
    return getConfig().agent.import.maxDocumentBytes;
}

function formatLimit(bytes: number): string {
    const mib = bytes / (1024 * 1024);
    return Number.isInteger(mib) ? `${mib} MB` : `${Math.floor(bytes / 1024)} KB`;
}

const FRONT_MATTER = /^﻿?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n([\s\S]*))?$/;

function asObject(value: unknown, envelope: string): Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new AgentDocumentParseError(`The ${envelope} document must be an object at the top level.`);
    }
    return value as Record<string, unknown>;
}

function parseOr(parse: (text: string) => unknown, text: string, failure: string): unknown {
    try {
        return parse(text);
    } catch (error) {
        throw new AgentDocumentParseError(`${failure}: ${(error as Error).message}`);
    }
}

/**
 * YAML, tolerating one thing: a plain value that starts with `@` or a backtick (`displayName: @odata.count`), which
 * Copilot Studio writes unquoted into its agent snapshots. Any other problem is still an error.
 */
/**
 * `key: **bold** text` or `- **bold** text`: Copilot Studio writes Markdown unquoted, and a leading `*` starts an alias
 * in YAML. `**…` (Markdown bold) or a `*` value with a space (an alias name has none) can only be text.
 */
const STAR_TEXT = /^([ \t]*(?:-[ \t]+[\w.@-]+:[ \t]+|-[ \t]+|[\w.@-]+:[ \t]+))(\*\*[^\r\n]*|\*[^\r\n]*?[ \t][^\r\n]*)$/gm;

function parseYaml(text: string): unknown {
    try {
        return YAML.parse(text);
    } catch (error) {
        const fixed = text.replace(STAR_TEXT, (_, lead: string, value: string) => `${lead}'${value.replace(/'/g, "''")}'`);
        const doc = YAML.parseDocument(fixed, { strict: false });
        if ((fixed === text && doc.errors.length === 0) || doc.errors.some((e) => e.code !== 'BAD_SCALAR_START')) throw error;
        return doc.toJS();
    }
}

export function parseAgentDocument(text: string): ParsedAgentDocument {
    if (typeof text !== 'string' || !text.trim()) {
        throw new AgentDocumentParseError('The document is empty.');
    }
    const maxBytes = maxAgentDocumentBytes();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
        throw new AgentDocumentParseError(`The document is larger than ${formatLimit(maxBytes)}.`);
    }
    const trimmed = text.trim();

    const frontMatter = FRONT_MATTER.exec(trimmed);
    if (frontMatter) {
        const data = parseOr(parseYaml, frontMatter[1], 'Front-matter is not valid YAML');
        const body = frontMatter[2]?.trim();
        return { data: asObject(data, 'front-matter'), ...(body ? { body } : {}), envelope: 'markdown' };
    }

    if (trimmed.startsWith('{')) {
        return { data: asObject(parseOr(JSON.parse, trimmed, 'Not valid JSON'), 'JSON'), envelope: 'json' };
    }

    return { data: asObject(parseOr(parseYaml, trimmed, 'Not valid YAML or JSON'), 'YAML'), envelope: 'yaml' };
}
