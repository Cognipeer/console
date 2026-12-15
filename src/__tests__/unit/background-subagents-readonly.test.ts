/**
 * The session view hands the cards the same read-only rule as its other controls: a viewer who may not manage the
 * session (a read-only source, or a room member without manage rights) gets no stop button.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('BackgroundSubagentCards in the session view', () => {
  it('receives readOnly || !mayManage', () => {
    const source = readFileSync(join(process.cwd(), 'src/components/agents/session/AgentSessionView.tsx'), 'utf8');
    const mount = source.slice(source.indexOf('<BackgroundSubagentCards'));
    expect(mount.slice(0, mount.indexOf('/>'))).toContain('readOnly={readOnly || !mayManage}');
  });
});
