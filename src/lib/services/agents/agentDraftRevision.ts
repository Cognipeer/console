/**
 * An agent written by revision (`updateAgentRecordIfRevision`): every write of its draft puts a new
 * `metadata.revision` and gives the draft the version number it is published as (`metadata.draftVersion`, one more than
 * any the agent had), in the same atomic step. So a revision has one version number and a version number one content.
 * Publishing it (`publishAgentRevision`) makes that version run only while the agent is still at that revision, and the
 * agent runs its draft when its published version is the draft's version (`runsAgentDraft`).
 */
import type { IAgent } from '@/lib/database';

/** The revision the agent's draft was written with (`metadata.revision`), or null (none yet). */
export function agentRevisionOf(agent: Pick<IAgent, 'metadata'>): string | null {
  const revision = agent.metadata?.revision;
  return typeof revision === 'string' && revision ? revision : null;
}

/** The version number the agent's draft is published as (`metadata.draftVersion`), or null (none yet). */
export function agentDraftVersionOf(agent: Pick<IAgent, 'metadata'>): number | null {
  const version = agent.metadata?.draftVersion;
  return typeof version === 'number' && Number.isInteger(version) && version > 0 ? version : null;
}

/** The version number the next write of the draft gives it: one more than any the agent has had. */
export function nextAgentDraftVersion(agent: Pick<IAgent, 'metadata' | 'publishedVersion' | 'latestVersion'>): number {
  return Math.max(agentDraftVersionOf(agent) ?? 0, agent.publishedVersion ?? 0, agent.latestVersion ?? 0) + 1;
}

/** Does the agent run its draft as stored (its published version is the version its draft was written as)? */
export function runsAgentDraft(agent: Pick<IAgent, 'metadata' | 'publishedVersion'>): boolean {
  const version = agentDraftVersionOf(agent);
  return version !== null && agent.publishedVersion === version;
}
