/**
 * An agent's `config.session` and `config.busy` belong to the Session Rooms module: a build without it keeps neither
 * when an agent is saved, and a build with it keeps what it is given.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/database', () => ({ getDatabase: vi.fn(), runWithTenantScope: vi.fn() }));

import { getDatabase, runWithTenantScope } from '@/lib/database';
import { createMockDb } from '../helpers/db.mock';
import { createAgentRecord, updateAgentRecord } from '@/lib/services/agents/agentService';
import { registerAgentRoomsHost, type AgentRoomsHost } from '@/enterprise/agent-rooms';

const SESSION = { scope: 'workspace', whenBusy: 'queue', junk: 'x' };
const BUSY = { mode: 'steer', maxPerTurn: 3 };

let db: ReturnType<typeof createMockDb>;
beforeEach(() => {
  // The full registry registers the host when it loads; each case sets the module on or off itself.
  registerAgentRoomsHost(null);
  db = createMockDb();
  (getDatabase as ReturnType<typeof vi.fn>).mockResolvedValue(db);
  (runWithTenantScope as ReturnType<typeof vi.fn>).mockImplementation(async (_name: string, fn: (d: unknown) => unknown) => fn(db));
  db.findAgentByKey.mockResolvedValue(null);
  db.findAgentById.mockResolvedValue(null);
  db.createAgent.mockImplementation((async (data: unknown) => data) as never);
  db.updateAgent.mockImplementation((async (_id: string, data: unknown) => data) as never);
});
afterEach(() => registerAgentRoomsHost(null));

describe('without the rooms module', () => {
  it('create and update leave config.session and config.busy off, and the rest of the config alone', async () => {
    await createAgentRecord('t_db', 't', 'p', 'u', { name: 'A', config: { modelKey: 'm', session: SESSION, busy: BUSY } as never });
    expect((db.createAgent.mock.calls[0][0] as unknown as { config: Record<string, unknown> }).config).toEqual({ modelKey: 'm' });
    await updateAgentRecord('t_db', 'a1', { config: { modelKey: 'm', session: SESSION } as never }, 'u');
    expect((db.updateAgent.mock.calls[0][1] as { config: Record<string, unknown> }).config).toEqual({ modelKey: 'm' });
    await updateAgentRecord('t_db', 'a1', { config: { modelKey: 'm', busy: BUSY } as never }, 'u');
    expect((db.updateAgent.mock.calls[1][1] as { config: Record<string, unknown> }).config).toEqual({ modelKey: 'm' });
  });
});

describe('with the rooms module', () => {
  it('create and update keep config.session and config.busy', async () => {
    registerAgentRoomsHost({} as AgentRoomsHost);
    await createAgentRecord('t_db', 't', 'p', 'u', { name: 'A', config: { modelKey: 'm', session: SESSION, busy: BUSY } as never });
    expect((db.createAgent.mock.calls[0][0] as unknown as { config: Record<string, unknown> }).config).toMatchObject({ session: SESSION, busy: BUSY });
    await updateAgentRecord('t_db', 'a1', { config: { modelKey: 'm', session: SESSION, busy: BUSY } as never }, 'u');
    expect((db.updateAgent.mock.calls[0][1] as { config: Record<string, unknown> }).config).toMatchObject({ session: SESSION, busy: BUSY });
  });
});
