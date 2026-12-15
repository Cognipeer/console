/**
 * Drift guard of the MCP audit trail: a setting an update may send must leave a trace, or be named as one that needs
 * none, with the reason.
 *
 * `UPDATE_INPUT_AUDIT` (`serverAudit.ts`) holds one entry per field of `UpdateMcpServerInput`. TypeScript already
 * refuses a field without an entry (the record is typed as complete); this test reads the interface from its source
 * as well, so the guard also holds where types are not checked, and checks the list itself. That every audited field
 * really leaves its entry is driven through the real service in `mcp-audit-coverage-parity.test.ts`.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { maskAuditLogForRead } from '@/lib/services/mcp/auditMask';
import type { IMcpServer } from '@/lib/database';
import { sealStdioEnv } from '@/lib/services/mcp/secretVault';
import { createAuditChanges, diffForAudit, UPDATE_INPUT_AUDIT } from '@/lib/services/mcp/serverAudit';

const TYPES_FILE = path.resolve(__dirname, '../../lib/services/mcp/types.ts');

/** The top-level property names of `export interface UpdateMcpServerInput { ... }`. */
function updateInputFields(): string[] {
  const source = readFileSync(TYPES_FILE, 'utf8');
  const start = source.indexOf('export interface UpdateMcpServerInput {');
  expect(start, 'UpdateMcpServerInput is declared in types.ts').toBeGreaterThanOrEqual(0);
  const end = source.indexOf('\n}\n', start);
  const body = source.slice(start, end);
  return [...body.matchAll(/^ {2}(\w+)\??:/gm)].map((match) => match[1]);
}

describe('the audit coverage of the update input', () => {
  it('has an entry for every field of UpdateMcpServerInput, and none for a field that does not exist', () => {
    const fields = updateInputFields();
    // A sanity check of the reader itself: the fields it found include the ones every server has.
    expect(fields).toEqual(expect.arrayContaining(['name', 'stdioConfig', 'toolReview', 'instructions']));
    expect(Object.keys(UPDATE_INPUT_AUDIT).sort()).toEqual([...fields].sort());
  });

  it('names, for an audited field, where its trace is, and for a field that needs none, why', () => {
    for (const [field, entry] of Object.entries(UPDATE_INPUT_AUDIT)) {
      if ('notAudited' in entry) {
        expect(entry.notAudited.trim().length, `the reason for "${field}"`).toBeGreaterThan(20);
      } else {
        expect(entry.changes.length, `the trace of "${field}"`).toBeGreaterThan(0);
        for (const key of entry.changes) expect(key.trim(), `a trace of "${field}"`).not.toBe('');
      }
    }
  });

  it('keeps the list of fields that need no trace short: it is a place for exceptions, not a way around the guard', () => {
    const notAudited = Object.entries(UPDATE_INPUT_AUDIT).filter(([, entry]) => 'notAudited' in entry).map(([field]) => field);
    expect(notAudited).toEqual(['specFormat']);
  });
});

describe('the read-time mask of audit rows', () => {
  const row = (changes: unknown) => ({ changes } as Parameters<typeof maskAuditLogForRead>[0]);

  it('masks the address and the arguments of a row written before the masking, and leaves the rest as it is', () => {
    const masked = maskAuditLogForRead(row({
      remoteConfig: { from: { url: 'https://h.example.com/mcp?token=secret-one', transport: 'sse' }, to: { url: 'https://h.example.com/mcp', transport: 'sse' } },
      upstreamBaseUrl: { to: 'https://api.example.com/v1?api_key=secret-two' },
      stdioConfig: { from: { args: ['--api-key=secret-three'], envKeys: ['A'] } },
      name: { from: 'a', to: 'b' },
    }));
    expect(JSON.stringify(masked)).not.toMatch(/secret-(one|two|three)/);
    expect(masked.changes?.name).toEqual({ from: 'a', to: 'b' });
    expect(masked.changes?.remoteConfig.from).toMatchObject({ transport: 'sse' });
    expect((masked.changes?.stdioConfig.from as { envKeys: string[] }).envKeys).toEqual(['A']);
  });

  it('is idempotent and does not touch the row it was given', () => {
    const original = row({ remoteConfig: { to: { url: 'https://h.example.com/mcp?token=secret-one' } } });
    const snapshot = JSON.stringify(original);
    const once = maskAuditLogForRead(original);
    expect(JSON.stringify(original)).toBe(snapshot);
    expect(maskAuditLogForRead(once)).toEqual(once);
  });

  it('hides a value that is not the shape it should be, instead of passing it through', () => {
    const masked = maskAuditLogForRead(row({
      stdioConfig: { to: { args: 'not-a-list --token secret-four' } },
      remoteConfig: { to: { url: 42 } },
    }));
    expect(JSON.stringify(masked)).not.toContain('secret-four');
    expect(masked.changes?.remoteConfig.to).toEqual({ url: '••••••' });
  });

  it('returns a row without a diff as it is', () => {
    const noChanges = { action: 'delete' } as unknown as Parameters<typeof maskAuditLogForRead>[0];
    expect(maskAuditLogForRead(noChanges)).toBe(noChanges);
  });
});

describe('the diff, without a database', () => {
  const server = (fields: Partial<IMcpServer>) => ({
    key: 'k', name: 'n', status: 'active', sourceType: 'stdio', upstreamAuth: { type: 'none' }, ...fields,
  }) as IMcpServer;
  const launch = { runtime: 'npx', packageName: 'pkg@1.0.0', executionMode: 'sandbox' } as const;

  it('reads the names of a sealed environment: both sides of a stored server hold no plain `env`', () => {
    const before = server({ stdioConfig: sealStdioEnv({ ...launch, env: { API_KEY: 'sealed-secret-one' } }) });
    const after = sealStdioEnv({ ...launch, env: { API_KEY: 'sealed-secret-one', REGION: 'eu' } });
    expect(before.stdioConfig?.env).toBeUndefined();
    expect(after.env).toBeUndefined();
    const changes = diffForAudit(before, { stdioConfig: after });
    expect(changes.stdioConfig).toMatchObject({ from: { envKeys: ['API_KEY'] }, to: { envKeys: ['API_KEY', 'REGION'] } });
    expect(JSON.stringify(changes)).not.toContain('sealed-secret-one');
  });

  it('does not count the sandbox instance a launch records as a change, and leaves it out of the row', () => {
    const base = { ...launch, sandbox: { templateKey: 'base' } };
    const before = server({ stdioConfig: { ...base, sandbox: { ...base.sandbox, instanceId: 'instance-1' } } });
    expect(diffForAudit(before, { stdioConfig: base })).toEqual({});
    const changed = diffForAudit(before, { stdioConfig: { ...base, sandbox: { templateKey: 'other', instanceId: 'instance-2' } } });
    expect(JSON.stringify(changed)).not.toContain('instance-');
    expect(changed.stdioConfig).toBeTruthy();
  });

  it('records a change of where workload grants are exchanged, though the authentication type stays the same', () => {
    const grant = (authorizationServer: string) => ({
      type: 'workload_grant' as const,
      workloadGrant: { authorizationServer, resource: 'https://mcp.example.org/' },
    });
    const before = server({ sourceType: 'remote', upstreamAuth: grant('https://auth.example.org') });
    expect(diffForAudit(before, { upstreamAuth: grant('https://auth.example.org') })).toEqual({});
    expect(diffForAudit(before, { upstreamAuth: grant('https://other.example.org') }).upstreamAuth)
      .toEqual({ from: 'workload_grant', to: 'workload_grant' });
  });

  it('records a change of any one of the grant settings, and a grant given settings or stripped of them', () => {
    const base = { authorizationServer: 'https://auth.example.org', resource: 'https://mcp.example.org/', scope: 'a b', audTenant: 'acme' };
    const before = server({ sourceType: 'remote', upstreamAuth: { type: 'workload_grant', workloadGrant: { ...base } } });
    const sent = (workloadGrant?: Record<string, string>) => diffForAudit(before, { upstreamAuth: { type: 'workload_grant', ...(workloadGrant ? { workloadGrant } : {}) } });
    for (const [name, value] of [['resource', 'https://mcp.example.org/v2'], ['scope', 'a'], ['audTenant', 'other']] as const) {
      expect(sent({ ...base, [name]: value }).upstreamAuth, name).toEqual({ from: 'workload_grant', to: 'workload_grant' });
    }
    // A setting taken away, and all of them taken away.
    const withoutScope = { authorizationServer: base.authorizationServer, resource: base.resource, audTenant: base.audTenant };
    expect(sent(withoutScope).upstreamAuth).toEqual({ from: 'workload_grant', to: 'workload_grant' });
    expect(sent().upstreamAuth).toEqual({ from: 'workload_grant', to: 'workload_grant' });
    // A grant that had none and is given some.
    const bare = server({ sourceType: 'remote', upstreamAuth: { type: 'workload_grant' } });
    expect(diffForAudit(bare, { upstreamAuth: { type: 'workload_grant', workloadGrant: { ...base } } }).upstreamAuth)
      .toEqual({ from: 'workload_grant', to: 'workload_grant' });
  });

  it('records nothing for the same grant settings sent in another key order (a stored copy and a sent one are built differently)', () => {
    const before = server({
      sourceType: 'remote',
      upstreamAuth: { type: 'workload_grant', workloadGrant: { resource: 'https://mcp.example.org/', scope: 'a b', authorizationServer: 'https://auth.example.org' } },
    });
    const sent = { authorizationServer: 'https://auth.example.org', resource: 'https://mcp.example.org/', scope: 'a b' };
    expect(diffForAudit(before, { upstreamAuth: { type: 'workload_grant', workloadGrant: sent } })).toEqual({});
  });

  it('writes no address of the grant into the row, only the authentication types', () => {
    const before = server({ sourceType: 'remote', upstreamAuth: { type: 'workload_grant', workloadGrant: { resource: 'https://mcp.example.org/PATHTOKEN1' } } });
    const changed = diffForAudit(before, { upstreamAuth: { type: 'workload_grant', workloadGrant: { resource: 'https://mcp.example.org/PATHTOKEN2' } } });
    expect(changed.upstreamAuth).toEqual({ from: 'workload_grant', to: 'workload_grant' });
    expect(JSON.stringify(changed)).not.toMatch(/PATHTOKEN/);
  });

  it('writes what a create says without a value of the environment or an unmasked address', () => {
    const changes = createAuditChanges({
      name: 'n',
      sourceType: 'stdio',
      exposure: { protocols: ['streamable-http'], accessMode: 'token' },
      input: {
        name: 'n',
        upstreamAuth: { type: 'none' },
        stdioConfig: { ...launch, args: ['--token=create-secret-one'], env: { API_KEY: 'create-secret-two' } },
      },
      upstreamBaseUrl: 'https://h.example.com/api?token=create-secret-three',
    });
    expect(JSON.stringify(changes)).not.toMatch(/create-secret-(one|two|three)/);
    expect(changes.stdioConfig.to).toMatchObject({ envKeys: ['API_KEY'], packageName: 'pkg@1.0.0' });
  });
});
