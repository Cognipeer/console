/**
 * The pure parts of the background sub-agent UI: the time a card shows, which tasks count as running, and how the
 * settings patch drops empty fields (an untouched agent must keep saving no `backgroundSubagents` at all).
 */

import { describe, expect, it } from 'vitest';
import { finishedTaskCount, formatTaskDuration, isActiveBackgroundTask, taskElapsedSeconds } from '@/components/agents/session/BackgroundSubagentCards';
import { backgroundResultsOf } from '@/components/agents/session/backgroundResultUi';
import { interpretSessionEvent } from '@/components/agents/session/sessionFollow';
import { patchBackgroundSubagents } from '@/components/agents/studio/AgentBackgroundSubagentsSettings';

describe('finishedTaskCount', () => {
  it('counts the listed tasks that ended (they wait for the rest of their turn)', () => {
    expect(finishedTaskCount([{ status: 'running' }, { status: 'succeeded' }, { status: 'failed' }, { status: 'queued' }] as never)).toBe(2);
    expect(finishedTaskCount([])).toBe(0);
  });
});

describe('backgroundResultsOf', () => {
  it('reads the tasks a background result message reports; anything else is no such message', () => {
    expect(backgroundResultsOf({
      origin: 'background_subagent',
      backgroundResults: [
        { runId: 'run_a', name: 'researcher', status: 'succeeded' },
        { runId: 'run_b', name: null, status: 'timed_out' },
        { runId: 'run_c', name: 'writer', status: 'canceled' },
        { name: 'no id' },
        'junk',
      ],
    })).toEqual([
      { runId: 'run_a', name: 'researcher', status: 'succeeded' },
      { runId: 'run_b', name: 'sub-agent', status: 'failed' },
      { runId: 'run_c', name: 'writer', status: 'canceled' },
    ]);
    expect(backgroundResultsOf({ origin: 'reminder', backgroundResults: [{ runId: 'run_a' }] })).toBeNull();
    expect(backgroundResultsOf({ origin: 'background_subagent', backgroundResults: [] })).toBeNull();
    expect(backgroundResultsOf(undefined)).toBeNull();
  });

  it('marks a followed user message that carries results, so the live view shows the note and not a bubble', () => {
    const data = { content: 'Results: ...', origin: 'background_subagent', backgroundResults: [{ runId: 'run_a', name: 'researcher', status: 'succeeded' }] };
    expect(interpretSessionEvent('user.message', { data })).toEqual({
      kind: 'user',
      content: 'Results: ...',
      background: [{ runId: 'run_a', name: 'researcher', status: 'succeeded' }],
    });
    expect(interpretSessionEvent('user.message', { data: { content: 'hi' } })).toEqual({ kind: 'user', content: 'hi' });
  });
});

describe('formatTaskDuration', () => {
  it('reads as seconds, minutes or hours', () => {
    expect(formatTaskDuration(0)).toBe('0s');
    expect(formatTaskDuration(47.9)).toBe('47s');
    expect(formatTaskDuration(185)).toBe('3m 05s');
    expect(formatTaskDuration(3720)).toBe('1h 02m');
    expect(formatTaskDuration(-5)).toBe('0s');
  });
});

describe('taskElapsedSeconds', () => {
  it('counts from the start to the end, or to now while it works', () => {
    expect(taskElapsedSeconds({ created_at: 100, started_at: 110, completed_at: 150 }, 999)).toBe(40);
    expect(taskElapsedSeconds({ created_at: 100, started_at: null, completed_at: null }, 130)).toBe(30);
  });
});

describe('isActiveBackgroundTask', () => {
  it('is true until the run ends', () => {
    for (const status of ['scheduled', 'queued', 'running', 'requires_action']) expect(isActiveBackgroundTask({ status } as never)).toBe(true);
    for (const status of ['succeeded', 'failed', 'canceled']) expect(isActiveBackgroundTask({ status } as never)).toBe(false);
  });
});

describe('patchBackgroundSubagents', () => {
  it('turns on and off, and saves nothing when nothing is set', () => {
    const on = patchBackgroundSubagents(undefined, { enabled: true });
    expect(on).toEqual({ enabled: true });
    expect(patchBackgroundSubagents(on, { enabled: undefined })).toBeUndefined();
  });

  it('drops a cleared number or text', () => {
    const value = patchBackgroundSubagents({ enabled: true, maxConcurrent: 5, instructions: 'x' }, { maxConcurrent: undefined, instructions: '' });
    expect(value).toEqual({ enabled: true });
    expect(patchBackgroundSubagents({ enabled: true }, { maxPerSession: Number.NaN })).toEqual({ enabled: true });
  });
});
