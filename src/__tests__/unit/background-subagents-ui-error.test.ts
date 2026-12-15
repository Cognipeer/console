/**
 * A failed read of a session's background tasks is not an empty list: while monitoring is on (or tasks are known) it
 * says so with a retry, and the cards already on screen stay. (createElement, not JSX: the suite collects `.test.ts`.)
 */
import React, { createElement as h } from 'react';
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MantineProvider } from '@mantine/core';
import { QueryClientProvider } from '@tanstack/react-query';
import { newTestQueryClient } from '../helpers/renderWithQuery';
import { I18nProvider } from '@/lib/i18n';
import { BackgroundSubagentCardsView } from '@/components/agents/session/BackgroundSubagentCards';
import { en } from '@/lib/i18n/messages/en';
import { tr } from '@/lib/i18n/messages/tr';

(globalThis as { React?: typeof React }).React = React;

const task = { id: 'run_1', status: 'running', name: 'researcher', agent_id: 'a1', created_at: 100, started_at: 100, completed_at: null } as never;

function render(props: { tasks: unknown[]; failed: boolean; monitoring: boolean }) {
  return renderToStaticMarkup(
    h(QueryClientProvider, { client: newTestQueryClient() },
      h(I18nProvider, null, h(MantineProvider, null, h(BackgroundSubagentCardsView, { ...props, tasks: props.tasks as never[], now: 130, onRetry: () => undefined })))),
  );
}

describe('BackgroundSubagentCardsView', () => {
  it('shows an error with a retry when the first read failed while monitoring is on', () => {
    const html = render({ tasks: [], failed: true, monitoring: true });
    expect(html).toContain('background-subagent-error');
    expect(html).toContain(en.agents.backgroundSubagents.retry);
  });

  it('draws nothing for a successful empty list, and nothing for a failure while monitoring is off and no task is known', () => {
    expect(render({ tasks: [], failed: false, monitoring: true })).not.toContain('background-subagent');
    expect(render({ tasks: [], failed: true, monitoring: false })).not.toContain('background-subagent');
  });

  it('keeps the cards on screen when a refresh fails, with the error above them', () => {
    const html = render({ tasks: [task], failed: true, monitoring: false });
    expect(html).toContain('background-subagent-error');
    expect(html).toContain('researcher');
  });

  it('has the strings in both languages', () => {
    expect(en.agents.backgroundSubagents.loadFailed).toBeTruthy();
    expect(tr.agents.backgroundSubagents.loadFailed).toBeTruthy();
    expect(tr.agents.backgroundSubagents.retry).toBeTruthy();
  });
});
