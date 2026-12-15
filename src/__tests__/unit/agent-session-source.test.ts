import { describe, expect, it } from 'vitest';
import { isContinuableSession, sessionSourceLabel } from '@/components/agents/studio/SessionList';

describe('agent session source', () => {
    it('lets console and legacy (unsourced) sessions be continued', () => {
        expect(isContinuableSession('console')).toBe(true);
        expect(isContinuableSession(undefined)).toBe(true);
    });

    it('lets a session room be continued: who may write is the room\'s own rule, checked by the server', () => {
        expect(isContinuableSession('room')).toBe(true);
        expect(sessionSourceLabel('room')).toBe('Room');
    });

    it('keeps real traffic read-only', () => {
        for (const source of ['api', 'a2a', 'trigger', 'evaluation', 'redteam', 'portal', 'slack', 'teams']) {
            expect(isContinuableSession(source)).toBe(false);
        }
    });

    it('labels sources for the read-only notice', () => {
        expect(sessionSourceLabel('api')).toBe('API');
        expect(sessionSourceLabel('a2a')).toBe('A2A');
        expect(sessionSourceLabel('portal')).toBe('Portal');
        expect(sessionSourceLabel('slack')).toBe('Slack');
        expect(sessionSourceLabel('teams')).toBe('Teams');
        expect(sessionSourceLabel(undefined)).toBe('unknown source');
        expect(sessionSourceLabel('something-new')).toBe('something-new');
    });
});
