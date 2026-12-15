import { describe, expect, it } from 'vitest';
import {
    BUILD_SECTION_ORDER,
    CONFIG_SECTION_KEYS,
    changedConfigSections,
    configSectionTitle,
    unsetConfigSections,
} from '@/components/agents/studio/configSections';

describe('changedConfigSections', () => {
    const published = {
        modelKey: 'gpt',
        systemPrompt: 'You help.',
        toolBindings: [{ source: 'mcp', sourceKey: 'jira', toolNames: ['search'] }],
        sandbox: { enabled: true, mode: 'ephemeral' },
    };

    it('flags nothing when there is no published version', () => {
        expect(changedConfigSections(published, null).size).toBe(0);
    });

    it('flags nothing for an identical draft, key order and empty values aside', () => {
        const draft = {
            sandbox: { mode: 'ephemeral', enabled: true },
            systemPrompt: 'You help.',
            modelKey: 'gpt',
            toolBindings: [{ toolNames: ['search'], sourceKey: 'jira', source: 'mcp' }],
            skills: [],
            memory: null,
        };
        expect([...changedConfigSections(draft, published)]).toEqual([]);
    });

    it('flags exactly the sections whose keys changed', () => {
        const draft = {
            ...published,
            systemPrompt: 'You help. Share preview links.',
            sandbox: { enabled: true, mode: 'ephemeral', preview: { enabled: true } },
        };
        expect([...changedConfigSections(draft, published)].sort()).toEqual(['prompt', 'sandbox']);
    });
});

describe('knowledge bases count as a change to General', () => {
    it('flags General when a knowledge base was attached or removed since the published version', () => {
        const published = { modelKey: 'gpt' };
        expect(changedConfigSections({ modelKey: 'gpt', knowledgeBindings: [{ key: 'docs' }] }, published).has('basic')).toBe(true);
        expect(changedConfigSections({ modelKey: 'gpt' }, { modelKey: 'gpt', knowledgeBindings: [{ key: 'docs' }] }).has('basic')).toBe(true);
    });
});

describe('Build order and the sections that fold while unset', () => {
    it('lists every section exactly once', () => {
        expect([...BUILD_SECTION_ORDER].sort()).toEqual(Object.keys(CONFIG_SECTION_KEYS).sort());
    });

    it('folds a capability the agent does not use, never General, Prompt, Approvals or Runtime', () => {
        const unset = unsetConfigSections({ modelKey: 'gpt', systemPrompt: 'Hi', skills: [], memory: undefined });
        expect([...unset].sort()).toEqual([
            'browser', 'callback', 'clienttools', 'files', 'media', 'memory', 'output', 'sandbox', 'session', 'skills', 'subagents',
            'variables', 'webfetch', 'websearch',
        ]);
        expect(unset.has('basic') || unset.has('prompt') || unset.has('hitl') || unset.has('advanced')).toBe(false);
    });

    it('keeps a section open once anything in it is set, even when switched off', () => {
        const unset = unsetConfigSections({
            memory: { enabled: true, memoryStoreKey: 'facts' },
            sandbox: { enabled: false, template: 'python' },
            variables: [{ name: 'customer' }],
        });
        expect(unset.has('memory')).toBe(false);
        expect(unset.has('sandbox')).toBe(false);
        expect(unset.has('variables')).toBe(false);
        expect(unset.has('skills')).toBe(true);
    });

    it('counts where client tools are offered as part of Client tools', () => {
        expect(unsetConfigSections({ clientToolSurfaces: { api: false } }).has('clienttools')).toBe(false);
        expect([...changedConfigSections({ clientToolSurfaces: { api: false } }, {})]).toEqual(['clienttools']);
    });

    it('a field the agent no longer has never makes a section differ from the published version', () => {
        // ("Add people" and the embedded-portal surface are the portal's settings now; a version published before keeps them)
        const published = { session: { scope: 'workspace', convert: true }, clientToolSurfaces: { portal: false, api: false } };
        expect([...changedConfigSections({ session: { scope: 'workspace' }, clientToolSurfaces: { api: false } }, published)]).toEqual([]);
        expect([...changedConfigSections({}, { session: { convert: true }, clientToolSurfaces: { portal: false } })]).toEqual([]);
        expect([...changedConfigSections({ session: { scope: 'user' } }, published)]).toEqual(['session', 'clienttools']);
    });
});

describe('built-in capabilities are their own sections, kept in toolBindings', () => {
    const webSearch = { source: 'system', sourceKey: 'web_search', toolNames: ['web_search'], config: { providerKey: 'brave' } };
    const crawler = { source: 'system', sourceKey: 'crawler', toolNames: ['crawler'], config: { crawlerKey: 'docs' } };
    const jira = { source: 'mcp', sourceKey: 'jira', toolNames: ['search'] };

    it('a capability binding opens its own section only; a tool binding opens none of them', () => {
        const unset = unsetConfigSections({ toolBindings: [webSearch] });
        expect(unset.has('websearch')).toBe(false);
        expect(unset.has('webfetch')).toBe(true);
        expect(unset.has('browser')).toBe(true);
        const toolsOnly = unsetConfigSections({ toolBindings: [jira] });
        expect(['websearch', 'webfetch', 'browser'].every((id) => toolsOnly.has(id))).toBe(true);
    });

    it('changing a capability flags only its section; changing a tool flags only Tools', () => {
        const published = { toolBindings: [jira, webSearch] };
        const searchChanged = { toolBindings: [jira, { ...webSearch, config: { providerKey: 'brave', safeSearch: 'strict' } }] };
        expect([...changedConfigSections(searchChanged, published)]).toEqual(['websearch']);
        expect([...changedConfigSections({ toolBindings: [jira, webSearch, crawler] }, published)]).toEqual(['webfetch']);
        expect([...changedConfigSections({ toolBindings: [webSearch] }, published)]).toEqual(['tools']);
    });
});

describe('Canvas is a capability section of its own', () => {
    it('sits with the capabilities, after Files, and owns `canvas` (Runtime no longer does)', () => {
        expect(BUILD_SECTION_ORDER.indexOf('canvas')).toBe(BUILD_SECTION_ORDER.indexOf('files') + 1);
        expect(CONFIG_SECTION_KEYS.canvas).toEqual(['canvas']);
        expect(CONFIG_SECTION_KEYS.advanced).not.toContain('canvas');
    });

    it('switching it on or off flags Canvas only', () => {
        expect([...changedConfigSections({ modelKey: 'gpt', canvas: { enabled: true } }, { modelKey: 'gpt' })]).toEqual(['canvas']);
        expect([...changedConfigSections({ modelKey: 'gpt' }, { modelKey: 'gpt', canvas: { enabled: true } })]).toEqual(['canvas']);
    });

    it('never folds: the switch and whether the package has canvases stay in view', () => {
        expect(unsetConfigSections({}).has('canvas')).toBe(false);
    });
});

describe('Cowork is a capability section of its own', () => {
    it('sits with the capabilities, after Canvas, owns `cowork` and is named the same in every language', () => {
        expect(BUILD_SECTION_ORDER.indexOf('cowork')).toBe(BUILD_SECTION_ORDER.indexOf('canvas') + 1);
        expect(CONFIG_SECTION_KEYS.cowork).toEqual(['cowork']);
        expect(configSectionTitle('cowork', (key) => `t:${key}`)).toBe('Cowork');
    });

    it('switching it on, or changing its tool groups, flags Cowork only', () => {
        expect([...changedConfigSections({ modelKey: 'gpt', cowork: { enabled: true } }, { modelKey: 'gpt' })]).toEqual(['cowork']);
        expect([...changedConfigSections(
            { modelKey: 'gpt', cowork: { enabled: true, tools: { shell: true } } },
            { modelKey: 'gpt', cowork: { enabled: true } },
        )]).toEqual(['cowork']);
    });

    it('never folds: the switch and whether the workspace has Cowork stay in view', () => {
        expect(unsetConfigSections({}).has('cowork')).toBe(false);
    });
});
