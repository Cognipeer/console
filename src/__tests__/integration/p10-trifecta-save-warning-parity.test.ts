/**
 * The save-time check of an agent that has all three of private data, content from outside and a way to send data out,
 * on the REAL providers (SQLite and MongoDB): the real `validateAgentConfig` reads the MCP server records the agent binds.
 *
 *  - the three together warn (`lethal_trifecta`), as before;
 *  - when nothing asks before data leaves (tool approval is off, or every exit is set to run without approval) a
 *    second, stronger warning (`lethal_trifecta_unguarded`) says so and names where to change it;
 *  - one exit that still asks, a missing exit, or approval left on do not raise it;
 *  - none of it is an error: the agent still saves.
 */
import { beforeEach, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({ getDatabase: vi.fn() }));

vi.mock('@/lib/database', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/database')>();
  return {
    ...actual,
    getDatabase: hoisted.getDatabase,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    runWithTenantScope: async (tenantDbName: string, fn: (db: any) => unknown) => {
      const db = await hoisted.getDatabase();
      return db.runWithTenant(tenantDbName, () => fn(db));
    },
  };
});

import type { DatabaseProvider, IAgentConfig } from '@/lib/database';
import { validateAgentConfig } from '@/lib/services/agents/agentConfigValidation';
import { LETHAL_TRIFECTA_CODE, LETHAL_TRIFECTA_UNGUARDED_CODE } from '@/lib/services/agents/agentTrifectaWarning';
import { describeForEachProvider } from './db-parity.helper';

const PROJECT = 'proj-trifecta';

describeForEachProvider('the lethal-trifecta warning on save', (getDb) => {
  let db: DatabaseProvider;
  let dbName: string;
  let tenantId: string;
  let seq = 0;

  beforeEach(async () => {
    hoisted.getDatabase.mockImplementation(async () => getDb());
    db = getDb();
    const slug = `p10tri-${Date.now()}-${seq++}-${Math.random().toString(36).slice(2, 7)}`;
    dbName = `tenant_${slug}`;
    const tenant = await db.createTenant({ companyName: 'P10 Trifecta', slug, dbName, licenseType: 'FREE', ownerId: 'pending' });
    tenantId = String(tenant._id);
    await db.runWithTenant!(dbName, async () => {
      await db.createMcpServer({
        tenantId,
        projectId: PROJECT,
        key: 'crm',
        name: 'CRM',
        sourceType: 'remote',
        remoteConfig: { url: 'https://crm.example.com/mcp', transport: 'streamable-http' },
        upstreamAuth: { type: 'oauth2' },
        tools: [
          { name: 'lookup', description: 'Reads a record', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
          { name: 'notify', description: 'Sends a message', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: false } },
          { name: 'notify_all', description: 'Sends a broadcast', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: false } },
        ],
        status: 'active',
        endpointSlug: 'crm',
        createdBy: 'user-1',
      } as never);
    });
  });

  const save = async (toolNames: string[], humanInTheLoop?: IAgentConfig['humanInTheLoop']) => {
    const config = {
      modelKey: 'main',
      systemPrompt: 'You help.',
      toolBindings: [{ source: 'mcp', sourceKey: 'crm', toolNames }],
      ...(humanInTheLoop ? { humanInTheLoop } : {}),
    } as unknown as IAgentConfig;
    return validateAgentConfig({ tenantDbName: dbName, tenantId, projectId: PROJECT, config });
  };
  const codes = (result: Awaited<ReturnType<typeof save>>) => result.warnings.map((warning) => (warning as { code?: string }).code).filter(Boolean);

  it('warns once for the three with approval left on (the exit asks)', async () => {
    const result = await save(['lookup', 'notify']);
    expect(codes(result)).toEqual([LETHAL_TRIFECTA_CODE]);
  });

  it('adds the stronger warning when tool approval is switched off, and says where to change it', async () => {
    const result = await save(['lookup', 'notify'], { toolApproval: { enabled: false } });
    expect(codes(result)).toEqual([LETHAL_TRIFECTA_CODE, LETHAL_TRIFECTA_UNGUARDED_CODE]);
    const strong = result.warnings.find((warning) => (warning as { code?: string }).code === LETHAL_TRIFECTA_UNGUARDED_CODE)!;
    expect(strong.field).toBe('humanInTheLoop.toolApproval.enabled');
    expect(strong.message).toContain('switched off');
    expect(strong.message).toContain('notify');
    // a warning, not an error
    expect(result.errors.map((error) => error.field)).not.toContain('humanInTheLoop.toolApproval.enabled');
  });

  it('adds it when every exit is set to run without approval (a bare name or the server\'s own key)', async () => {
    const variants: Array<Record<string, 'never'>> = [{ notify: 'never' }, { 'crm/notify': 'never' }];
    for (const tools of variants) {
      const result = await save(['lookup', 'notify'], { toolApproval: { enabled: true, tools } });
      expect(codes(result), JSON.stringify(tools)).toEqual([LETHAL_TRIFECTA_CODE, LETHAL_TRIFECTA_UNGUARDED_CODE]);
      const strong = result.warnings.find((warning) => (warning as { code?: string }).code === LETHAL_TRIFECTA_UNGUARDED_CODE)!;
      expect(strong.field).toBe('humanInTheLoop.toolApproval.tools');
      expect(strong.message).toContain('set to run without approval');
    }
  });

  it('adds it when the default is "never ask" and no exit is set to ask', async () => {
    const result = await save(['lookup', 'notify'], { toolApproval: { enabled: true, defaultPolicy: 'never' } });
    expect(codes(result)).toEqual([LETHAL_TRIFECTA_CODE, LETHAL_TRIFECTA_UNGUARDED_CODE]);
  });

  it('does not raise it while one exit still asks', async () => {
    const result = await save(['lookup', 'notify', 'notify_all'], { toolApproval: { enabled: true, tools: { notify: 'never' } } });
    expect(codes(result)).toEqual([LETHAL_TRIFECTA_CODE]);
    expect(result.warnings.find((warning) => (warning as { code?: string }).code === LETHAL_TRIFECTA_CODE)!.message).toContain('notify runs without approval');
  });

  it('warns about neither without a way to send data out, even with approval off', async () => {
    const result = await save(['lookup'], { toolApproval: { enabled: false } });
    expect(codes(result)).not.toContain(LETHAL_TRIFECTA_CODE);
    expect(codes(result)).not.toContain(LETHAL_TRIFECTA_UNGUARDED_CODE);
  });
});
