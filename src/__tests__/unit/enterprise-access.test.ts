import { describe, expect, it } from 'vitest';
import {
  checkEnterpriseApiAccess,
  getEnterpriseModuleForPath,
} from '@/lib/license/enterprise-access';
import { LicenseManager } from '@/lib/license/license-manager';
import { licenseKeepsEveryPackageModule } from '@/lib/services/availability/serviceAvailability';

describe('getEnterpriseModuleForPath', () => {
  it('maps device-center / sandbox / cluster admin paths to their module', () => {
    expect(getEnterpriseModuleForPath('/api/device-center/hosts')).toBe('device-center');
    expect(getEnterpriseModuleForPath('/api/device-center/pools')).toBe('device-center');
    expect(getEnterpriseModuleForPath('/api/sandbox/runners')).toBe('sandbox');
    expect(getEnterpriseModuleForPath('/api/cluster/overview')).toBe('cluster');
    expect(getEnterpriseModuleForPath('/api/prompt-optimizer/runs')).toBe('prompt-optimizer');
    // Bare collection path (list/create) must be gated too, not only '/…/' sub-paths.
    expect(getEnterpriseModuleForPath('/api/prompt-optimizer')).toBe('prompt-optimizer');
    expect(getEnterpriseModuleForPath('/api/device-center')).toBe('device-center');
    expect(getEnterpriseModuleForPath('/api/prompt-optimizerx')).toBeNull();
    // Session rooms: the rooms admin API is the licensed module's; the agent routes stay the agents service's.
    expect(getEnterpriseModuleForPath('/api/agent-rooms/a1/sessions/s1/room')).toBe('agent-rooms');
    expect(getEnterpriseModuleForPath('/api/agent-rooms/status')).toBeNull();
    // (the waiting messages of a person's own conversation are not the rooms feature)
    expect(getEnterpriseModuleForPath('/api/agent-rooms/conversations/a1/sessions/s1/inbox')).toBeNull();
    expect(getEnterpriseModuleForPath('/api/agent-rooms/a1/sessions/s1/inbox')).toBe('agent-rooms');
    expect(getEnterpriseModuleForPath('/api/agents/a1/sessions/s1')).toBeNull();
    expect(getEnterpriseModuleForPath('/api/reports/dashboard')).toBe('reports');
    // Cowork: the portals' settings are the licensed module's; the status answers for every workspace.
    expect(getEnterpriseModuleForPath('/api/cowork/portals')).toBe('cowork');
    expect(getEnterpriseModuleForPath('/api/cowork/portals/p1/settings')).toBe('cowork');
    expect(getEnterpriseModuleForPath('/api/cowork/status')).toBeNull();
  });

  it('gates the connectors API, bare collection path included', () => {
    expect(getEnterpriseModuleForPath('/api/connectors')).toBe('connectors');
    expect(getEnterpriseModuleForPath('/api/connectors/abc/accounts')).toBe('connectors');
    expect(getEnterpriseModuleForPath('/api/connectors/oauth/callback')).toBe('connectors');
    expect(getEnterpriseModuleForPath('/api/connectorsx')).toBeNull();
  });

  it('gates the portal admin API and the end-user runtime, bare collection path included', () => {
    expect(getEnterpriseModuleForPath('/api/portals')).toBe('portals');
    expect(getEnterpriseModuleForPath('/api/portals/abc123/stats')).toBe('portals');
    expect(getEnterpriseModuleForPath('/api/portals/agent-options')).toBe('portals');
    expect(getEnterpriseModuleForPath('/api/portal/branch-assistant/info')).toBe('portals');
    expect(getEnterpriseModuleForPath('/api/portal/branch-assistant/agents')).toBe('portals');
    // Near-misses stay ungated.
    expect(getEnterpriseModuleForPath('/api/portalsx')).toBeNull();
    expect(getEnterpriseModuleForPath('/api/portalish/foo')).toBeNull();
  });

  it('gates the channels admin API, bare collection paths included', () => {
    expect(getEnterpriseModuleForPath('/api/channels')).toBe('channels');
    expect(getEnterpriseModuleForPath('/api/channels/connections')).toBe('channels');
    expect(getEnterpriseModuleForPath('/api/channels/connections/abc/deployments')).toBe('channels');
    // The public Teams webhook checks the licence in-handler (public prefix); near-misses stay ungated.
    expect(getEnterpriseModuleForPath('/api/public/channels/teams/t/c')).toBeNull();
    expect(getEnterpriseModuleForPath('/api/channelsx')).toBeNull();
  });

  it('gates the entity health API, bare collection path included', () => {
    expect(getEnterpriseModuleForPath('/api/entity-health')).toBe('health');
    expect(getEnterpriseModuleForPath('/api/entity-health/summary')).toBe('health');
    expect(getEnterpriseModuleForPath('/api/entity-health/digests/config')).toBe('health');
    // The community tracing health reads (agents list and detail) stay on the tracing surface.
    expect(getEnterpriseModuleForPath('/api/tracing/agents/health')).toBeNull();
    expect(getEnterpriseModuleForPath('/api/tracing/agents/pulse/health')).toBeNull();
    expect(getEnterpriseModuleForPath('/api/entity-healthx')).toBeNull();
    expect(checkEnterpriseApiAccess('/api/entity-health/summary', false)?.body.module).toBe('health');
    expect(checkEnterpriseApiAccess('/api/entity-health/summary', true)).toBeNull();
  });

  it('gates the Flows API, bare collection path included', () => {
    expect(getEnterpriseModuleForPath('/api/flows')).toBe('flows');
    expect(getEnterpriseModuleForPath('/api/flows/runs/abc')).toBe('flows');
    expect(getEnterpriseModuleForPath('/api/client/v1/flows/my-flow/runs')).toBe('flows');
    expect(getEnterpriseModuleForPath('/api/flowsx')).toBeNull();
    expect(checkEnterpriseApiAccess('/api/flows', false)?.body.module).toBe('flows');
    expect(checkEnterpriseApiAccess('/api/flows/abc', true)).toBeNull();
  });

  it('does not gate community paths', () => {
    expect(getEnterpriseModuleForPath('/api/models')).toBeNull();
    expect(getEnterpriseModuleForPath('/api/rag/documents')).toBeNull();
  });

  it('maps every ai-app-gateway surface, including per-instance data-plane paths', () => {
    expect(getEnterpriseModuleForPath('/api/ai-app-gateway/gateways')).toBe('ai-app-gateway');
    expect(getEnterpriseModuleForPath('/api/client/v1/ai-app-gateway/gateways')).toBe('ai-app-gateway');
    // One prefix must cover an unbounded number of instances: the instance key
    // is a path segment beneath /api/appgw/.
    expect(getEnterpriseModuleForPath('/api/appgw/platform-team-a7f3k2/v1/messages')).toBe('ai-app-gateway');
    expect(getEnterpriseModuleForPath('/api/appgw/data-eng-91bc2f/v1/chat/completions')).toBe('ai-app-gateway');
    // Nothing outside the module's own prefixes may be captured by it.
    expect(getEnterpriseModuleForPath('/api/appgateway')).toBeNull();
  });

  it('exempts machine/self-serve sub-paths', () => {
    expect(getEnterpriseModuleForPath('/api/device-center/installer.sh')).toBeNull();
    expect(getEnterpriseModuleForPath('/api/device-center/agent-bundle/x.tar.gz')).toBeNull();
    expect(getEnterpriseModuleForPath('/api/sandbox/agent/heartbeat')).toBeNull();
  });
});

describe('checkEnterpriseApiAccess', () => {
  it('denies a module the license package leaves out', () => {
    const denial = checkEnterpriseApiAccess('/api/device-center/hosts', false);
    expect(denial?.status).toBe(402);
    expect(denial?.body).toMatchObject({ module: 'device-center', requiresEnterprise: true, code: 'module_not_licensed' });
    expect(denial?.body.message).toBe('Your package doesn\'t include Device Center. Upgrade your package to use it.');
    expect(denial?.body.message).not.toMatch(/ENTERPRISE/);
  });

  it('allows a module the license package includes', () => {
    expect(checkEnterpriseApiAccess('/api/device-center/hosts', true)).toBeNull();
  });

  it('never gates community paths', () => {
    expect(checkEnterpriseApiAccess('/api/models', false)).toBeNull();
  });

  it('blocks LDAP with 404 on SaaS even when the package includes it', () => {
    const denial = checkEnterpriseApiAccess('/api/ldap/config', true, false);
    expect(denial?.status).toBe(404);
    expect(denial?.body).toMatchObject({ module: 'ldap', requiresOnPrem: true, code: 'module_requires_on_prem' });
  });

  it('still requires LDAP in the package once onprem', () => {
    const denial = checkEnterpriseApiAccess('/api/ldap/config', false, true);
    expect(denial?.status).toBe(402);
    expect(denial?.body).toMatchObject({ module: 'ldap', requiresEnterprise: true });
  });

  it('allows LDAP only when both onprem and in the package', () => {
    expect(checkEnterpriseApiAccess('/api/ldap/config', true, true)).toBeNull();
  });

  it('blocks cluster administration with 404 on SaaS even when the package includes it', () => {
    const denial = checkEnterpriseApiAccess('/api/cluster/overview', true, false);
    expect(denial?.status).toBe(404);
    expect(denial?.body).toMatchObject({ module: 'cluster', requiresOnPrem: true });
  });

  it('allows cluster administration only when both onprem and in the package', () => {
    expect(checkEnterpriseApiAccess('/api/cluster/overview', false, true)?.status).toBe(402);
    expect(checkEnterpriseApiAccess('/api/cluster/assignments/agent/t1:a', true, true)).toBeNull();
  });

  it('does not require onprem for modules that never set requiresOnPrem', () => {
    expect(checkEnterpriseApiAccess('/api/device-center/hosts', true, false)).toBeNull();
  });
});

describe('licenseKeepsEveryPackageModule', () => {
  it('is true only for an ENTERPRISE license issued without an allow list', () => {
    expect(licenseKeepsEveryPackageModule('ENTERPRISE', undefined)).toBe(true);
    expect(licenseKeepsEveryPackageModule('ENTERPRISE', { deny: ['flows'] })).toBe(true);
    expect(licenseKeepsEveryPackageModule('ENTERPRISE', { allow: ['agents'] })).toBe(false);
  });

  it('never keeps every module for another type, whatever its claim', () => {
    for (const type of ['FREE', 'STARTER', 'PROFESSIONAL', 'ON_PREMISE', undefined]) {
      expect(licenseKeepsEveryPackageModule(type, undefined)).toBe(false);
      expect(licenseKeepsEveryPackageModule(type, { deny: ['flows'] })).toBe(false);
    }
  });
});

describe('LicenseManager.getFeaturesForLicense', () => {
  it('gives every paid type the same features (the type does not decide the package)', () => {
    const enterprise = LicenseManager.getFeaturesForLicense('ENTERPRISE');
    for (const type of ['STARTER', 'PROFESSIONAL', 'ON_PREMISE'] as const) {
      expect(LicenseManager.getFeaturesForLicense(type)).toEqual(enterprise);
    }
  });
});
