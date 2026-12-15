// @vitest-environment jsdom
/**
 * The per-tool table in a browser when two MCP servers have a tool of one name: every tool is a row of its own (the
 * client renderer would warn about two rows with one key), and "Never ask" on one row is saved under that server's
 * own key, after the owner confirmed it, and under no other.
 * (createElement, not JSX: the suite only collects `.test.ts`.)
 */

import { createElement as h } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import AgentHumanInTheLoopPanel from '@/components/agents/studio/AgentHumanInTheLoopPanel';
import type { IAgentHumanInTheLoopConfig } from '@/lib/database';
import { buttonByText, click, installDomStubs, mount, qa, wait, type Mounted } from '../helpers/iamCenterUi';

const toolConfig = {
  toolBindings: [
    { source: 'mcp', sourceKey: 'alpha', toolNames: ['search'] },
    { source: 'mcp', sourceKey: 'beta', toolNames: ['search'] },
  ],
};

let mounted: Mounted | undefined;
beforeAll(() => installDomStubs());
afterEach(async () => {
  await mounted?.unmount();
  mounted = undefined;
  vi.restoreAllMocks();
});

/** The "Never ask" control of each row of the table (the default policy above it has one too). */
const rowNever = () => qa<HTMLInputElement>('#hitl-tool-table input[type="radio"][value="never"]');

async function open(value: IAgentHumanInTheLoopConfig | undefined) {
  const onChange = vi.fn<(next: IAgentHumanInTheLoopConfig | undefined) => void>();
  mounted = await mount(h(AgentHumanInTheLoopPanel, { value, onChange, toolConfig, toolKinds: { search: 'writes' } }));
  await wait(0);
  return onChange;
}

describe('AgentHumanInTheLoopPanel with a name two servers share', () => {
  it('renders one row per server tool without a duplicate-key warning', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await open({ toolApproval: { enabled: true } });
    expect(rowNever()).toHaveLength(2);
    expect(errors.mock.calls.flat().join(' ')).not.toMatch(/same key|unique "key"/i);
  });

  it('saves "Never ask" of one row under its server\'s key, after the confirmation', async () => {
    const onChange = await open({ toolApproval: { enabled: true } });
    await click(rowNever()[0]);
    // nothing is saved before the owner confirms
    expect(onChange).not.toHaveBeenCalled();
    await wait(50);
    await click(buttonByText('Never ask'));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0][0]?.toolApproval?.tools).toEqual({ 'alpha/search': 'never' });
  });

  it('cancelling saves nothing', async () => {
    const onChange = await open({ toolApproval: { enabled: true } });
    await click(rowNever()[1]);
    await wait(50);
    await click(buttonByText('Cancel'));
    expect(onChange).not.toHaveBeenCalled();
  });
});
