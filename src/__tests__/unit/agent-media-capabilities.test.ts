/**
 * Build › Media's kind list (`mediaCapabilities.ts`): the one `media` system binding the section stores, the save
 * check of its shape, which models fit a kind, what a kind needs, and the section's place in Build.
 */

import { createElement as h, type ReactNode } from 'react';
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MantineProvider } from '@mantine/core';
import { I18nProvider } from '@/lib/i18n';
import AgentMediaPanel from '@/components/agents/studio/AgentMediaPanel';
import {
    MEDIA_KINDS,
    everyModelSeesImages,
    checkMediaBindingShape,
    mediaBinding,
    mediaBindingOf,
    mediaKindDef,
    mediaModelProblem,
    mediaRequirementMet,
    mediaSettingSupported,
    mediaSettingValue,
    mediaUsesBucket,
    mediaMaxFileBytes,
    runnableMediaKinds,
    withMediaBinding,
} from '@/lib/services/agents/mediaCapabilities';
import { isCapabilityBinding } from '@/lib/services/agents/agentCapabilities';
import { validateAgentConfigShape } from '@/lib/services/agents/agentConfigValidation';
import { BUILD_SECTION_GROUPS, changedConfigSections, unsetConfigSections } from '@/components/agents/studio/configSections';
import { isReadOnlyTool } from '@/lib/services/agents/agentHumanInTheLoop';

const generate = mediaKindDef('image.generate')!;
const edit = mediaKindDef('image.edit')!;

describe('the kind list', () => {
    it('has the three image kinds, each with a tool of its own', () => {
        expect(MEDIA_KINDS.map((def) => def.id)).toEqual(['image.generate', 'image.edit', 'image.describe']);
        expect(MEDIA_KINDS.map((def) => def.tool)).toEqual(['generate_image', 'edit_image', 'describe_image']);
        expect(generate).toMatchObject({ tool: 'generate_image', modelCategory: 'image', maxFileMb: 10 });
    });

    it('cuts a kind’s file limit to the platform’s upload ceiling', () => {
        expect(mediaMaxFileBytes(generate, 50)).toBe(10 * 1024 * 1024);
        expect(mediaMaxFileBytes(generate, 4)).toBe(4 * 1024 * 1024);
    });
});

describe('the binding', () => {
    it('derives its tools from the kinds that are on and drops settings equal to their default', () => {
        const binding = mediaBinding({
            'image.generate': { modelKey: ' gpt-image-1 ', settings: {} },
            'image.edit': { modelKey: 'gpt-image-1', settings: { mask: false } },
        });
        expect(binding).toEqual({
            source: 'system',
            sourceKey: 'media',
            toolNames: ['generate_image', 'edit_image'],
            config: { kinds: { 'image.generate': { modelKey: 'gpt-image-1' }, 'image.edit': { modelKey: 'gpt-image-1' } } },
        });
    });

    it('keeps a kind switched on before its model is picked', () => {
        const binding = mediaBinding({ 'image.generate': {}, 'image.edit': { settings: { mask: true } } });
        expect(binding?.toolNames).toEqual(['generate_image', 'edit_image']);
        expect(binding?.config).toEqual({ kinds: { 'image.generate': {}, 'image.edit': { settings: { mask: true } } } });
        // The run gives no tool for a kind without a model.
        expect(runnableMediaKinds(binding)).toEqual([]);
    });

    it('is removed when no kind is on', () => {
        expect(mediaBinding({})).toBeUndefined();
    });

    it('replaces the agent’s Media binding in place and leaves the others', () => {
        const web = { source: 'system' as const, sourceKey: 'web_search', toolNames: ['web_search'] };
        const tool = { source: 'tool' as const, sourceKey: 'crm', toolNames: ['*'] };
        const media = mediaBinding({ 'image.generate': { modelKey: 'img' } })!;
        const added = withMediaBinding([web, tool], media);
        expect(added).toEqual([web, tool, media]);
        expect(mediaBindingOf(added)).toBe(media);
        expect(withMediaBinding([web, media, tool], undefined)).toEqual([web, tool]);
        expect(isCapabilityBinding(media)).toBe(true);
    });

    it('reads a setting as stored when it has the right type, else its default', () => {
        expect(mediaSettingValue(edit, { settings: { mask: true } }, 'mask')).toBe(true);
        expect(mediaSettingValue(edit, { settings: { mask: 'yes' as never } }, 'mask')).toBe(false);
        expect(mediaSettingValue(edit, undefined, 'mask')).toBe(false);
        expect(mediaSettingValue(edit, undefined, 'nope')).toBeUndefined();
    });

    it('uses the bucket while a kind that saves files is on', () => {
        expect(mediaUsesBucket(mediaBinding({ 'image.generate': { modelKey: 'img' } }))).toBe(true);
        expect(mediaUsesBucket(undefined)).toBe(false);
    });
});

describe('the save check of its shape', () => {
    const field = 'toolBindings[0]';
    const check = (config: Record<string, unknown>, toolNames: string[]) => checkMediaBindingShape(field, { config, toolNames });
    const fields = (config: Record<string, unknown>, toolNames: string[]) => check(config, toolNames).map((issue) => issue.field);

    it('passes a binding the section writes', () => {
        const binding = mediaBinding({ 'image.generate': { modelKey: 'img' } })!;
        expect(checkMediaBindingShape(field, binding)).toEqual([]);
    });

    it('asks for a model for each kind that is on', () => {
        expect(check({ kinds: { 'image.generate': {} } }, ['generate_image'])).toEqual([
            { field: `${field}.config.kinds.image.generate.modelKey`, message: 'Pick a model for image.generate' },
        ]);
    });

    it('refuses unknown kinds, settings it does not have and a switch that is not true or false', () => {
        expect(fields({ kinds: { 'image.upscale': { modelKey: 'x' } } }, [])).toEqual([`${field}.config.kinds.image.upscale`]);
        expect(fields({ kinds: { 'image.generate': { modelKey: 'img', settings: { style: 'x' } } } }, ['generate_image']))
            .toEqual([`${field}.config.kinds.image.generate.settings.style`]);
        expect(fields({ kinds: { 'image.edit': { modelKey: 'img', settings: { mask: 'yes' } } } }, ['edit_image']))
            .toEqual([`${field}.config.kinds.image.edit.settings.mask`]);
        expect(fields({ kinds: 'everything' }, [])).toEqual([`${field}.config.kinds`]);
    });

    it('refuses a tool list that does not follow the kinds', () => {
        expect(fields({ kinds: { 'image.generate': { modelKey: 'img' } } }, [])).toEqual([`${field}.toolNames`]);
        expect(fields({ kinds: { 'image.generate': { modelKey: 'img' } } }, ['generate_image', 'edit_image'])).toEqual([`${field}.toolNames`]);
    });

    it('is what the agent save check runs for a `media` system binding', () => {
        const ok = validateAgentConfigShape({ modelKey: 'm', toolBindings: [mediaBinding({ 'image.generate': { modelKey: 'img' } })!] });
        expect(ok.errors).toEqual([]);
        const bad = validateAgentConfigShape({ modelKey: 'm', toolBindings: [{ source: 'system', sourceKey: 'media', toolNames: ['generate_image'], config: { kinds: { 'image.generate': {} } } }] });
        expect(bad.errors.map((issue) => issue.field)).toEqual(['toolBindings[0].config.kinds.image.generate.modelKey']);
    });
});

describe('the models a kind takes', () => {
    const model = (category: string, extra: Partial<{ inputModalities: string[]; metadata: Record<string, unknown> }> = {}) => ({
        key: 'm',
        category,
        inputModalities: extra.inputModalities ?? ['text'],
        ...(extra.metadata ? { metadata: extra.metadata } : {}),
    });

    it('is its category', () => {
        expect(mediaModelProblem(generate, model('image'), {})).toBeNull();
        expect(mediaModelProblem(generate, model('llm'), {})).toMatch(/needs a image model/);
    });

    it('can do what the kind needs: the model’s own feature first, else its provider’s flag', () => {
        const edit = mediaKindDef('image.edit')!;
        expect(mediaModelProblem(edit, model('image'), { 'image.supports.edit': true })).toBeNull();
        expect(mediaModelProblem(edit, model('image'), {})).toMatch(/cannot do image.supports.edit/);
        expect(mediaModelProblem(edit, model('image', { metadata: { capabilities: { features: { 'image.supports.edit': false } } } }), { 'image.supports.edit': true }))
            .toMatch(/cannot/);
        expect(mediaModelProblem(edit, model('image', { metadata: { capabilities: { features: { 'image.supports.edit': true } } } }), {})).toBeNull();
    });

    it('takes images, for Describe', () => {
        const describe = mediaKindDef('image.describe')!;
        expect(mediaModelProblem(describe, model('llm', { inputModalities: ['text', 'image'] }), {})).toBeNull();
        expect(mediaModelProblem(describe, model('llm'), {})).toMatch(/does not take images/);
    });

    it('decides whether a switch the model must support can be turned on', () => {
        const mask = edit.settings.find((setting) => setting.key === 'mask')!;
        expect(mediaSettingSupported(mask, model('image'), { 'image.supports.mask': true })).toBe(true);
        expect(mediaSettingSupported(mask, model('image'), {})).toBe(false);
        expect(mediaSettingSupported(mask, null, { 'image.supports.mask': true })).toBe(false);
        expect(mediaSettingSupported({ key: 'plain', type: 'switch', default: false }, null, {})).toBe(true);
    });
});

describe('what a kind needs', () => {
    const facts = { hasBucket: false, uploads: false };

    it('reads the rest of the agent', () => {
        expect(mediaRequirementMet('bucket', facts)).toBe(false);
        expect(mediaRequirementMet('bucket', { ...facts, hasBucket: true })).toBe(true);
        expect(mediaRequirementMet('uploads', facts)).toBe(false);
        expect(mediaRequirementMet('uploads', { ...facts, uploads: true })).toBe(true);
    });
});

describe('the Build section', () => {
    const media = mediaBinding({ 'image.generate': { modelKey: 'img' } })!;
    const web = { source: 'system' as const, sourceKey: 'web_search', toolNames: ['web_search'] };

    it('sits with the built-in capabilities and folds while the agent has no Media', () => {
        expect(BUILD_SECTION_GROUPS.find((group) => group.id === 'capabilities')!.sections).toContain('media');
        expect(unsetConfigSections({ toolBindings: [web] }).has('media')).toBe(true);
        expect(unsetConfigSections({ toolBindings: [web, media] }).has('media')).toBe(false);
    });

    it('owns the Media binding, and Tools does not', () => {
        const changed = changedConfigSections({ toolBindings: [web, media] }, { toolBindings: [web] });
        expect(changed.has('media')).toBe(true);
        expect(changed.has('tools')).toBe(false);
    });

    it('gives a tool that only saves into the session, not asked about by default', () => {
        expect(isReadOnlyTool('generate_image')).toBe(true);
    });
});

describe('Describe, for the models the agent answers with', () => {
    const inputs: Record<string, string[]> = { seeing: ['text', 'image'], blind: ['text'] };
    const of = (key: string) => inputs[key];

    it('is needed once one of them cannot see: its main model or an additional one', () => {
        expect(everyModelSeesImages(['seeing'], of)).toBe(true);
        expect(everyModelSeesImages(['seeing', 'seeing'], of)).toBe(true);
        expect(everyModelSeesImages(['seeing', 'blind'], of)).toBe(false);
        expect(everyModelSeesImages(['blind'], of)).toBe(false);
        // Not loaded yet: counts as seeing, so the switch does not flicker open while the list loads.
        expect(everyModelSeesImages(['seeing', 'unknown'], of)).toBe(true);
    });

    const render = (node: ReactNode) => renderToStaticMarkup(h(MantineProvider, null, h(I18nProvider, { locale: 'en', children: node })));
    const panel = (agentModelSeesImages: boolean) => render(h(AgentMediaPanel, {
        binding: undefined,
        onChange: () => undefined,
        models: { loaded: true, failed: false, models: [{ key: 'v', name: 'Vision', category: 'llm', inputModalities: ['text', 'image'], flags: {} }] },
        facts: { hasBucket: true, uploads: true, agentModelSeesImages },
    }));
    const describeSwitch = (html: string) => html.match(/<input[^>]*data-testid="agent-media-image.describe-switch"[^>]*>/)?.[0] ?? '';

    it('starts off; it can be switched on when a model cannot see, and is locked with a note when every one can', () => {
        const open = panel(false);
        expect(describeSwitch(open)).toContain('data-checked="false"');
        expect(describeSwitch(open)).not.toMatch(/\sdisabled/);
        expect(open).not.toContain('agent-media-describe-not-needed');

        const locked = panel(true);
        expect(describeSwitch(locked)).toMatch(/\sdisabled/);
        expect(describeSwitch(locked)).toContain('data-checked="false"');
        expect(locked).toContain('agent-media-describe-not-needed');
    });

    it('turning Generate or Edit on leaves Describe off', () => {
        const binding = mediaBinding({ 'image.generate': { modelKey: 'img' }, 'image.edit': { modelKey: 'img' } })!;
        expect(binding.toolNames).toEqual(['generate_image', 'edit_image']);
        expect(runnableMediaKinds(binding).map((kind) => kind.def.id)).not.toContain('image.describe');
    });
});
