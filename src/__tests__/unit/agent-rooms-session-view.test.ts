/**
 * The session page of a room offers Stop, the budget editor and Delete only to a viewer the server lets manage the
 * session, and no attach button: the routes behind them need the right to manage a session (a room's own rule never
 * gives it) and the file routes take console sessions only. Read from the source, as the other page tests do.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const view = readFileSync(join(process.cwd(), 'src/components/agents/session/AgentSessionView.tsx'), 'utf8');

describe('the session page of a room', () => {
  it('reads what the viewer may manage from the server, for rooms only', () => {
    expect(view).toContain("setRoomCanManage(typeof sessionData.canManage === 'boolean' ? sessionData.canManage : null)");
    expect(view).toContain('const mayManage = !roomUi.active || roomCanManage === true;');
  });

  it('shows Stop (in both composer modes), the budget editor and Delete only when the viewer may manage', () => {
    expect(view).toContain('readOnly={readOnly || !mayManage}');
    expect(view).toContain('{mayManage ? (\n                            <Button');
    expect(view).toContain('liveActive && !readOnly && mayManage ? (');
    expect(view).toContain('{mayManage ? (\n                                                <ActionIcon');
  });

  it('offers no attach button or file removal in a room', () => {
    expect(view).toContain('const takesAttachments = !readOnly && filesConfigured && !roomUi.active;');
    expect(view).toContain('readOnly: readOnly || roomUi.active,');
  });
});
