/**
 * Background sub-agents: the effective settings of `config.backgroundSubagents`.
 * Pure — the editor and the server read the same resolution. Every agent
 * setting is clamped by the platform ceilings.
 */

import type { IAgentBackgroundSubagentsConfig } from '@/lib/database/provider/types.domain';

export interface BackgroundSubagentsPlatformLimits {
  enabled: boolean;
  maxConcurrent: number;
  maxPerSession: number;
  maxDepth: number;
}

export const BACKGROUND_SUBAGENTS_PLATFORM_DEFAULTS: BackgroundSubagentsPlatformLimits = {
  enabled: true,
  maxConcurrent: 10,
  maxPerSession: 100,
  maxDepth: 3,
};

export const BACKGROUND_SUBAGENTS_DEFAULTS = {
  maxConcurrent: 3,
  maxPerSession: 20,
  maxDepth: 1,
} as const;

export const BACKGROUND_SUBAGENTS_INSTRUCTIONS_MAX_CHARS = 2000;
export const BACKGROUND_TASK_MAX_CHARS = 8000;

export interface ResolvedBackgroundSubagentsConfig {
  /** Switched on for the agent AND allowed by the platform. */
  available: boolean;
  /** Switched on for the agent (whatever the platform says). */
  enabled: boolean;
  maxConcurrent: number;
  maxPerSession: number;
  maxDepth: number;
  instructions: string;
}

function wholePositive(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1 ? Math.floor(value) : undefined;
}

export function resolveBackgroundSubagentsConfig(
  config: IAgentBackgroundSubagentsConfig | undefined | null,
  platform: BackgroundSubagentsPlatformLimits = BACKGROUND_SUBAGENTS_PLATFORM_DEFAULTS,
): ResolvedBackgroundSubagentsConfig {
  const enabled = config?.enabled === true;
  return {
    available: enabled && platform.enabled,
    enabled,
    maxConcurrent: Math.min(wholePositive(config?.maxConcurrent) ?? BACKGROUND_SUBAGENTS_DEFAULTS.maxConcurrent, platform.maxConcurrent),
    maxPerSession: Math.min(wholePositive(config?.maxPerSession) ?? BACKGROUND_SUBAGENTS_DEFAULTS.maxPerSession, platform.maxPerSession),
    maxDepth: Math.min(wholePositive(config?.maxDepth) ?? BACKGROUND_SUBAGENTS_DEFAULTS.maxDepth, platform.maxDepth),
    instructions: typeof config?.instructions === 'string' ? config.instructions.trim().slice(0, BACKGROUND_SUBAGENTS_INSTRUCTIONS_MAX_CHARS) : '',
  };
}
