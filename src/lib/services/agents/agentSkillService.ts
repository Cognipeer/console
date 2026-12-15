/**
 * Builds the agent-sdk's `Skill[]` directly from console-managed `IAgentSkill`
 * records — NOT via the SDK's `loadSkillsFromDisk`/`SkillFs` file loader.
 *
 * There is no filesystem here to scan: a skill is authored in the dashboard
 * (Settings → Skills) like a Prompt, stored as a DB record, and referenced by
 * key from `IAgentConfig.skills`. The SDK's `Skill` shape (`header` always in
 * the catalog, `prompt` disclosed only once opened) is honored exactly —
 * console just supplies the two strings instead of parsing them out of a
 * SKILL.md file.
 *
 * Bundled scripts-as-tools (the SDK loader's third disclosure level) are not
 * supported: that needs a `SkillExecutionContext` wired to sandbox execution,
 * a materially bigger feature than "author and open a text skill".
 *
 * A skill may name the tools it uses (`allowed-tools` frontmatter, see
 * `skillFrontmatter.ts`). It never gets a tool the run does not already have,
 * and those stay in the agent's always-on list, so nothing is bound:
 * `bindTools` stays empty because on the turns after `open_skill` the SDK
 * re-binds an opened skill's tools next to the always-on ones without
 * deduplicating names (agent-sdk 0.26 `composeToolSets`), and providers refuse
 * a tool listed twice. `open_skill` names the tools in the instructions instead.
 */

import type { Skill } from '@cognipeer/agent-sdk';
import { runWithTenantScope, type IAgentSkill } from '@/lib/database';
import { createLogger } from '@/lib/core/logger';
import { mayUseSharedResource, type SharedResourceRun } from './sharedResourceAccess';
import { isUsableByAgent } from './agentOwnedResources';
import { parseSkillBody } from './skillFrontmatter';

const logger = createLogger('agent-skills');

/**
 * Exported for direct testing — the field mapping is the whole contract with the SDK.
 * `runToolNames`: the tools this run has; a tool the skill names outside it is ignored.
 */
export function toSdkSkill(skill: IAgentSkill, runToolNames: ReadonlySet<string> = new Set()): Skill {
    const { body, allowedTools } = parseSkillBody(skill.body);
    const tools = allowedTools.filter((name) => runToolNames.has(name));
    return {
        key: skill.key,
        title: skill.title,
        header: skill.header,
        prompt: tools.length > 0 ? `${body}\n\nTools for this skill (already in your tool list): ${tools.join(', ')}.` : body,
        ...(skill.minModelTier ? { minModelTier: skill.minModelTier } : {}),
        // shortcut: the skill names its tools in the prompt instead of binding them, because agent-sdk 0.26
        // lists an already-present bound tool twice on the next invoke (skills/registry.ts concatenates without
        // de-duplicating). Bind them once a fixed agent-sdk release is in use.
        listToolIndex: () => [],
        bindTools: () => [],
    };
}

/**
 * Resolves `config.skills` (a list of keys) into SDK `Skill` objects.
 *
 * A key that no longer resolves (deleted skill, wrong project) is dropped
 * with a warning rather than failing the run — the same tolerance
 * `buildAgentSubagents` applies to a `ref` sub-agent that can't be found.
 *
 * With `run`, a skill whose access list keeps the run's person out is
 * dropped too (`mayUseSharedResource`): the model never sees it in its catalog.
 */
export async function buildAgentSkills(
    tenantDbName: string,
    projectId: string,
    skillKeys: string[] | undefined,
    /** Who the run is made for: required, so no caller can put a skill in a run without asking its access list. */
    run: SharedResourceRun,
    /** The agent the skills belong to: its own skills load, another agent's do not (`IAgentResourceOwner`). */
    agentId?: string,
    /** The names of the tools this run has: the only ones a skill's `allowed-tools` can name. */
    runToolNames?: ReadonlySet<string>,
): Promise<Skill[]> {
    if (!skillKeys || skillKeys.length === 0) return [];

    return runWithTenantScope(tenantDbName, async (db) => {

        const skills: Skill[] = [];
        for (const key of skillKeys) {
            try {
                const record = await db.findSkillByKey(key, projectId);
                // Another agent's own skill does not exist for this one.
                if (!record || !isUsableByAgent(record, agentId)) {
                    logger.warn('Skill key does not resolve; skipping', { key });
                    continue;
                }
                if (record.status !== 'active') continue;
                if (!(await mayUseSharedResource(run, {
                    type: 'skill',
                    id: String(record._id ?? ''),
                    key: record.key,
                    projectId: record.projectId,
                    access: record.access,
                }))) {
                    logger.info('Skill is not open to the person this run is made for; left out', { key });
                    continue;
                }
                skills.push(toSdkSkill(record, runToolNames));
            } catch (error) {
                logger.warn('Failed to load skill; skipping', {
                    key,
                    error: error instanceof Error ? error.message : String(error),
                });
            }
        }
        return skills;
    });
}
