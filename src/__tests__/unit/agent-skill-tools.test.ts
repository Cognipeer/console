/**
 * A skill names the tools it uses in an `allowed-tools` frontmatter line of its body. It only ever
 * names tools the run already has; they stay in the always-on list, and `open_skill` names them.
 */
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createSmartAgent, createTool, type Skill } from '@cognipeer/agent-sdk';
import type { IAgentSkill } from '@/lib/database';
import { toSdkSkill } from '@/lib/services/agents/agentSkillService';
import { parseSkillBody, setSkillAllowedTools } from '@/lib/services/agents/skillFrontmatter';

const record = (body: string): IAgentSkill => ({
    tenantId: 't1', key: 'report-builder', title: 'Report builder', header: 'Builds a report.', body, status: 'active', createdBy: 'u1',
});

describe('skill frontmatter', () => {
    it('reads the tools in every accepted form and strips the block from the body', () => {
        for (const block of [
            'allowed-tools: sandbox_run_code, sandbox_write_file',
            'allowed-tools: sandbox_run_code sandbox_write_file',
            'allowed-tools: [sandbox_run_code, "sandbox_write_file"]',
            'name: report-builder\nallowed-tools:\n  - sandbox_run_code\n  - sandbox_write_file\ndescription: Builds a report.',
        ]) {
            expect(parseSkillBody(`---\n${block}\n---\n\n## Steps\n1. Load the data`)).toEqual({
                body: '## Steps\n1. Load the data',
                allowedTools: ['sandbox_run_code', 'sandbox_write_file'],
            });
        }
    });

    it('leaves a body without an allowed-tools line exactly as it is', () => {
        for (const body of [
            '## Steps\n1. Load the data',
            '---\nname: report-builder\n---\nSteps',
            // A markdown rule around prose is not frontmatter.
            '---\nRead the ticket first.\n---\nThen answer.',
            '  \n## Indented start',
        ]) {
            expect(parseSkillBody(body)).toEqual({ body, allowedTools: [] });
        }
    });

    it('writes the allowed-tools line, keeps the other lines, and drops an emptied block', () => {
        const added = setSkillAllowedTools('Steps', ['sandbox_run_code']);
        expect(added).toBe('---\nallowed-tools: sandbox_run_code\n---\n\nSteps');
        expect(parseSkillBody(added)).toEqual({ body: 'Steps', allowedTools: ['sandbox_run_code'] });
        expect(setSkillAllowedTools(added, [])).toBe('Steps');

        const named = '---\nname: r\nallowed-tools:\n  - a\n  - b\n---\nSteps';
        expect(setSkillAllowedTools(named, ['c'])).toBe('---\nname: r\nallowed-tools: c\n---\nSteps');
        expect(setSkillAllowedTools(named, [])).toBe('---\nname: r\n---\nSteps');
        expect(setSkillAllowedTools('Steps', [])).toBe('Steps');
    });
});

describe('the tools a skill gets in a run', () => {
    it('names only the tools the run has, and never binds one', () => {
        const skill = toSdkSkill(record('---\nallowed-tools: sandbox_run_code, mail_send\n---\nSteps'), new Set(['sandbox_run_code', 'knowledge_search']));
        expect(skill.prompt).toBe('Steps\n\nTools for this skill (already in your tool list): sandbox_run_code.');
        expect(skill.listToolIndex()).toEqual([]);
        expect(skill.bindTools()).toEqual([]);
    });

    it('gives nothing for a tool the agent lacks (sandbox off): the instructions alone', () => {
        expect(toSdkSkill(record('---\nallowed-tools: sandbox_run_code\n---\nSteps'), new Set(['knowledge_search'])).prompt).toBe('Steps');
        expect(toSdkSkill(record('---\nallowed-tools: sandbox_run_code\n---\nSteps')).prompt).toBe('Steps');
    });

    it('keeps a skill without frontmatter as it was', () => {
        const body = '## Steps\n1. Pull the ticket\n';
        expect(toSdkSkill(record(body), new Set(['sandbox_run_code'])).prompt).toBe(body);
    });
});

describe('a real run with a skill that names a sandbox tool', () => {
    function scriptedModel(script: Array<Record<string, unknown>>) {
        const menus: string[][] = [];
        const seen: unknown[][] = [];
        let turn = 0;
        const model = {
            bindTools(tools: Array<{ name: string }>) {
                menus.push(tools.map((tool) => tool.name));
                return model;
            },
            async invoke(messages: unknown[]) {
                seen.push(messages);
                return script[Math.min(turn++, script.length - 1)];
            },
        };
        return { model, menus, seen };
    }

    const runCode = (calls: unknown[]) => createTool({
        name: 'sandbox_run_code',
        description: 'Run code in the sandbox.',
        schema: z.object({ code: z.string() }),
        func: async (args: unknown) => { calls.push(args); return 'ran'; },
    });

    const script = [
        { role: 'assistant', content: '', tool_calls: [{ id: 'c1', name: 'open_skill', args: { skillKey: 'report-builder' } }] },
        { role: 'assistant', content: '', tool_calls: [{ id: 'c2', name: 'sandbox_run_code', args: { code: 'print(1)' } }] },
        { role: 'assistant', content: 'done' },
    ];

    it('opens the skill, is told its tool, calls it, and never lists a tool twice', async () => {
        const calls: unknown[] = [];
        const tool = runCode(calls);
        const { model, menus, seen } = scriptedModel(script);
        const skill = toSdkSkill(record('---\nallowed-tools: sandbox_run_code\n---\nRun the report script.'), new Set([tool.name]));
        const agent = createSmartAgent({ name: 'p', model: model as never, tools: [tool], skills: [skill] } as never);
        await agent.invoke({ messages: [{ role: 'user', content: 'build the report' }] } as never);

        expect(calls).toEqual([{ code: 'print(1)' }]);
        expect(JSON.stringify(seen[1])).toContain('Tools for this skill (already in your tool list): sandbox_run_code.');
        for (const menu of menus) expect(new Set(menu).size).toBe(menu.length);
    });

    it('(why nothing is bound) a skill binding an always-on tool lists it twice on the next turn in agent-sdk 0.26', async () => {
        const tool = runCode([]);
        const { model, menus } = scriptedModel([...script, { role: 'assistant', content: 'again' }]);
        const binding: Skill = { key: 'report-builder', title: 'R', header: 'H', prompt: 'P', listToolIndex: () => [{ name: tool.name }], bindTools: () => [tool] };
        const agent = createSmartAgent({ name: 'p', model: model as never, tools: [tool], skills: [binding] } as never);
        const first = await agent.invoke({ messages: [{ role: 'user', content: 'go' }] } as never) as { state?: { ctx?: Record<string, unknown> } };
        expect(menus.every((menu) => new Set(menu).size === menu.length)).toBe(true);
        // The next turn re-binds the opened skill's tools next to the always-on ones, without deduplicating names.
        await agent.invoke({ messages: [{ role: 'user', content: 'go on' }], ctx: { __skillState: first.state?.ctx?.__skillState } } as never);
        expect(menus.at(-1)?.filter((name) => name === tool.name)).toHaveLength(2);
    });
});
