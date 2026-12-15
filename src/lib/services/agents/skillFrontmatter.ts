/**
 * The tools a skill uses, declared Claude-skill style in a frontmatter block at the top of its body:
 *
 *   ---
 *   allowed-tools: sandbox_run_code, sandbox_write_file
 *   ---
 *   <instructions>
 *
 * Names are runtime tool names, comma or space separated (a YAML list works too). The block is not
 * part of what the model reads. Pure and browser-safe: the skill editor reads and writes it as well.
 */

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;
const ALLOWED_TOOLS = /^allowed[-_]tools\s*:/i;
const LIST_ITEM = /^\s*-\s+/;
// Only `key: value` lines, list items and indented lines: a leading markdown rule (`---`) around prose is not frontmatter.
const YAML_LINE = /^(\s*$|\s|-\s|[A-Za-z0-9_-]+\s*:)/;

/** Tool names offered in the skill editor: the agent sandbox tools (agentSandboxTools.ts). Any other name can be typed. */
export const SUGGESTED_SKILL_TOOLS = ['sandbox_exec', 'sandbox_run_code', 'sandbox_write_file', 'sandbox_list_files', 'sandbox_preview_link', 'read'];

function frontmatter(body: string): { lines: string[]; rest: string } | null {
    const match = FRONTMATTER.exec(body);
    if (!match) return null;
    const lines = match[1].split(/\r?\n/);
    return lines.every((line) => YAML_LINE.test(line)) ? { lines, rest: body.slice(match[0].length) } : null;
}

/**
 * Splits a skill body into what the model reads and the tools its frontmatter names. A body whose
 * frontmatter has no `allowed-tools` line is returned exactly as it is, so existing skills read as before.
 */
export function parseSkillBody(body: string): { body: string; allowedTools: string[] } {
    const block = frontmatter(body);
    const at = block ? block.lines.findIndex((line) => ALLOWED_TOOLS.test(line)) : -1;
    if (!block || at < 0) return { body, allowedTools: [] };
    let value = block.lines[at].slice(block.lines[at].indexOf(':') + 1);
    for (let i = at + 1; i < block.lines.length && LIST_ITEM.test(block.lines[i]); i++) value += ` ${block.lines[i].replace(LIST_ITEM, '')}`;
    const allowedTools = [...new Set(value.replace(/[[\]"']/g, ' ').split(/[\s,]+/).filter(Boolean))];
    return { body: block.rest.trimStart(), allowedTools };
}

/** Rewrites the `allowed-tools` line of a body's frontmatter, keeping its other lines; no tools and nothing else left drops the block. */
export function setSkillAllowedTools(body: string, tools: string[]): string {
    const block = frontmatter(body);
    const lines = block?.lines ?? [];
    const kept: string[] = [];
    for (let i = 0; i < lines.length; i++) {
        if (!ALLOWED_TOOLS.test(lines[i])) { kept.push(lines[i]); continue; }
        while (i + 1 < lines.length && LIST_ITEM.test(lines[i + 1])) i++;
    }
    if (tools.length > 0) kept.push(`allowed-tools: ${tools.join(', ')}`);
    if (kept.every((line) => !line.trim())) return block ? block.rest.trimStart() : body;
    return `---\n${kept.join('\n')}\n---\n${block ? block.rest : `\n${body}`}`;
}
