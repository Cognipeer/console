/**
 * An agent's context limits fitted to its model's own window: a window too small for the configured context
 * shrinks it (and summarization, the summary prompt and tool responses with it); a window that holds it, or an
 * unknown one, leaves every limit as configured; a window that leaves too little room is refused.
 */
import { describe, expect, it } from 'vitest';
import type { IAgentConfig } from '@/lib/database/provider/types.domain';
import { classifyAgentRunError } from '@/lib/services/agents/agentErrors';
import {
    CONSOLE_AGENT_DEFAULTS,
    MIN_FITTED_CONTEXT_TOKENS,
    ModelWindowTooSmallError,
    fitRuntimeToModelWindow,
    resolveAgentRuntimeOptions,
    toolDefinitionTokens,
} from '@/lib/services/agents/agentRuntimeConfig';

const defaults = () => resolveAgentRuntimeOptions({} as IAgentConfig);

describe('fitRuntimeToModelWindow', () => {
    it('leaves the limits alone when the window is unknown', () => {
        const options = defaults();
        expect(fitRuntimeToModelWindow(options, {})).toBe(options);
        expect(fitRuntimeToModelWindow(options, { contextWindow: 0 })).toBe(options);
        expect(fitRuntimeToModelWindow(options, { contextWindow: Number.NaN, maxOutputTokens: 4096 })).toBe(options);
    });

    it('leaves the limits alone when the window holds them', () => {
        const options = defaults();
        expect(fitRuntimeToModelWindow(options, { contextWindow: 128_000, maxOutputTokens: 16_384 }, 6_000)).toBe(options);
        expect(fitRuntimeToModelWindow(options, { contextWindow: 1_000_000, maxOutputTokens: 65_536 }, 20_000)).toBe(options);
        // A smaller context an operator set is kept as it is when it fits.
        const small = resolveAgentRuntimeOptions({ runtime: { limits: { maxContextTokens: 16_000 } } } as IAgentConfig);
        expect(fitRuntimeToModelWindow(small, { contextWindow: 32_768, maxOutputTokens: 8_192 }, 2_000)).toBe(small);
    });

    it('fits a 32K model: room for the answer, the tools and the estimate', () => {
        const fitted = fitRuntimeToModelWindow(defaults(), { contextWindow: 32_768, maxOutputTokens: 8_192 }, 2_000);
        // 32768 − 8192 (answer) − 2000 (tools) − 1639 (5%).
        const budget = 20_937;
        expect(fitted.limits?.maxContextTokens).toBe(budget);
        expect(fitted.summarization).toMatchObject({
            maxTokens: budget,
            summaryTriggerTokens: Math.floor((budget * 2) / 3),
            summaryPromptMaxTokens: CONSOLE_AGENT_DEFAULTS.summaryPromptMaxTokens,
        });
        expect(fitted.toolResponses).toMatchObject({ maxToolResponseTokens: 5_234, maxToolResponseChars: 5_234 * 4 });
        // Everything else is the configured value.
        expect(fitted.limits?.maxToolCalls).toBe(CONSOLE_AGENT_DEFAULTS.maxToolCalls);
        expect(fitted.context).toEqual(defaults().context);
        expect(fitted.summarization).toMatchObject({ enable: true, integrityCheck: true });
        expect(fitted.toolResponses?.toolResponseRetentionByTool).toEqual(defaults().toolResponses?.toolResponseRetentionByTool);
    });

    it('keeps at most a quarter of the window for the answer, and a quarter when the model does not say', () => {
        const capped = fitRuntimeToModelWindow(defaults(), { contextWindow: 32_768, maxOutputTokens: 32_768 });
        const unknown = fitRuntimeToModelWindow(defaults(), { contextWindow: 32_768 });
        expect(capped.limits?.maxContextTokens).toBe(32_768 - 8_192 - 1_639);
        expect(unknown.limits?.maxContextTokens).toBe(32_768 - 8_192 - 1_639);
    });

    it('fits a 4K model, with the summary prompt inside it', () => {
        const fitted = fitRuntimeToModelWindow(defaults(), { contextWindow: 4_096, maxOutputTokens: 1_024 }, 300);
        const budget = 4_096 - 1_024 - 300 - 205;
        expect(fitted.limits?.maxContextTokens).toBe(budget);
        expect(fitted.summarization).toMatchObject({
            summaryTriggerTokens: Math.floor((budget * 2) / 3),
            summaryPromptMaxTokens: Math.floor(budget / 2),
        });
        expect(fitted.toolResponses?.maxToolResponseTokens).toBe(Math.floor(budget / 4));
    });

    it('leaves summarization that is switched off, or left to the SDK, as it is', () => {
        for (const summarization of [false, true] as const) {
            const fitted = fitRuntimeToModelWindow({ ...defaults(), summarization }, { contextWindow: 8_192 });
            expect(fitted.summarization).toBe(summarization);
            expect(fitted.limits?.maxContextTokens).toBe(8_192 - 2_048 - 410);
        }
    });

    it('refuses a window that leaves less than the least context, never granting more than the room left', () => {
        // 2048 − 512 (answer) − 1200 (tools) − 103 (5%) = 233 tokens for the conversation.
        const small = () => fitRuntimeToModelWindow(defaults(), { contextWindow: 2_048, maxOutputTokens: 512 }, 1_200);
        expect(small).toThrow(ModelWindowTooSmallError);
        expect(small).toThrow(/^The model's context window \(2048 tokens\) is too small for this agent: after 512 tokens kept for the answer and about 1200 for its tool definitions, 233 are left/);
        // Tools that weigh more than the whole window: nothing left, said as zero.
        expect(() => fitRuntimeToModelWindow(defaults(), { contextWindow: 2_048 }, 50_000)).toThrow(/, 0 are left for the conversation/);
        // The run's error is a configuration error the client is told about (409), not a server failure.
        let thrown: unknown;
        try {
            small();
        } catch (error) {
            thrown = error;
        }
        expect(classifyAgentRunError(thrown)).toEqual({
            status: 409,
            error: { message: (thrown as Error).message, type: 'agent_config_error', code: 'agent_model_window_too_small' },
        });
        // Just enough room is fitted, to the room exactly.
        const edge = fitRuntimeToModelWindow(defaults(), { contextWindow: 2_048, maxOutputTokens: 512 }, 2_048 - 512 - 103 - MIN_FITTED_CONTEXT_TOKENS);
        expect(edge.limits?.maxContextTokens).toBe(MIN_FITTED_CONTEXT_TOKENS);
        // A context an operator set that fits the little room there is stays as it is.
        const tiny = resolveAgentRuntimeOptions({ runtime: { limits: { maxContextTokens: 200 } } } as IAgentConfig);
        expect(fitRuntimeToModelWindow(tiny, { contextWindow: 2_048, maxOutputTokens: 512 }, 1_200)).toBe(tiny);
    });

    it('a fitted context, the answer, the tools and the margin never add up to more than the window', () => {
        for (const contextWindow of [2_048, 4_096, 8_192, 32_768, 131_072]) {
            for (const maxOutputTokens of [undefined, 256, 1_024, 8_192, 65_536]) {
                for (const tools of [0, 300, 1_200, 6_000, 40_000]) {
                    const fit = (): ReturnType<typeof fitRuntimeToModelWindow> | null => {
                        try {
                            return fitRuntimeToModelWindow(defaults(), { contextWindow, maxOutputTokens }, tools);
                        } catch (error) {
                            expect(error).toBeInstanceOf(ModelWindowTooSmallError);
                            return null;
                        }
                    };
                    const fitted = fit();
                    if (!fitted) continue;
                    const answer = Math.min(maxOutputTokens ?? Number.POSITIVE_INFINITY, Math.floor(contextWindow / 4));
                    const context = fitted.limits?.maxContextTokens ?? CONSOLE_AGENT_DEFAULTS.maxContextTokens;
                    expect(context + answer + tools + Math.ceil(contextWindow * 0.05)).toBeLessThanOrEqual(contextWindow);
                    expect(context).toBeGreaterThanOrEqual(MIN_FITTED_CONTEXT_TOKENS);
                }
            }
        }
    });

    it('never raises a limit an operator set lower than the fitted one', () => {
        const config = {
            runtime: {
                limits: { maxContextTokens: 60_000 },
                summarization: { summaryTriggerTokens: 5_000, summaryPromptMaxTokens: 2_000 },
                toolResponses: { maxToolResponseTokens: 1_000, maxToolResponseChars: 3_000 },
            },
        } as IAgentConfig;
        const fitted = fitRuntimeToModelWindow(resolveAgentRuntimeOptions(config), { contextWindow: 32_768, maxOutputTokens: 8_192 });
        expect(fitted.limits?.maxContextTokens).toBe(32_768 - 8_192 - 1_639);
        expect(fitted.summarization).toMatchObject({ summaryTriggerTokens: 5_000, summaryPromptMaxTokens: 2_000 });
        expect(fitted.toolResponses).toMatchObject({ maxToolResponseTokens: 1_000, maxToolResponseChars: 3_000 });
    });
});

describe('toolDefinitionTokens', () => {
    it('weighs the definitions as JSON at four characters a token', () => {
        expect(toolDefinitionTokens([])).toBe(0);
        const definitions = [{ name: 'lookup', description: 'Find a record', parameters: { type: 'object', properties: { id: { type: 'string' } } } }];
        expect(toolDefinitionTokens(definitions)).toBe(Math.ceil(JSON.stringify(definitions).length / 4));
    });

    it('counts nothing for definitions that are not JSON', () => {
        const circular: Record<string, unknown> = { name: 'loop' };
        circular.self = circular;
        expect(toolDefinitionTokens([circular])).toBe(0);
    });
});
