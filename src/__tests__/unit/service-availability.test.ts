/**
 * Unit tests — service switches (environment + license `services` claim).
 *
 * The claim is additive: a license without it (every license issued before it
 * existed, an ENTERPRISE one, which keeps every package module) and an empty
 * environment must leave every service on — except the modules sold separately
 * (`OPT_IN_SERVICES`), which only a license naming them turns on. Which license
 * keeps the package modules is tested in license-package-modules.test.ts; here
 * `KEEPS_EVERY_MODULE` stands for such a license.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { exportSPKI, generateKeyPair, SignJWT } from 'jose';
import { getConfig } from '@/lib/core/config';
import { LicenseManager, normalizeLicenseServiceClaim } from '@/lib/license/license-manager';
import { ALWAYS_ON_SERVICES, LICENSED_WITH, listSwitchableServices, OPT_IN_SERVICES } from '@/lib/services/availability/catalog';
import {
  computeDisabledServices,
  licenseServiceInput,
  ServiceDisabledError,
  unknownLicenseServiceIds,
  validateServiceSwitchConfig,
} from '@/lib/services/availability/serviceAvailability';

const NO_ENV = { disabled: [], enabled: [] };
/** A license issued before packages (ENTERPRISE, no allow list): every package module stays on. */
const KEEPS_EVERY_MODULE = { allPackageModules: true } as const;

function offIds(off: ReadonlyMap<string, unknown>): string[] {
  return [...off.keys()].sort();
}

/** What is off besides the modules sold separately (those are off unless a license names them) and what is part of them. */
function offBesidesOptIn(off: ReadonlyMap<string, unknown>): string[] {
  return offIds(off).filter((id) => !OPT_IN_SERVICES.includes(id) && !OPT_IN_SERVICES.includes(LICENSED_WITH[id] ?? ''));
}

describe('modules sold separately (OPT_IN_SERVICES)', () => {
  it('lists agent-rooms and cowork as such', () => {
    expect(OPT_IN_SERVICES).toContain('agent-rooms');
    expect(listSwitchableServices()).toContain('agent-rooms');
    // Cowork runs files and a shell on people's own Macs: never on by an old license without an allow list.
    expect(OPT_IN_SERVICES).toContain('cowork');
    expect(computeDisabledServices({ env: NO_ENV }).get('cowork')?.source).toBe('license');
    expect(computeDisabledServices({ env: NO_ENV, license: { allow: ['agents', 'models', 'portals', 'cowork'] } }).has('cowork')).toBe(false);
    // Personal agents: sold on their own too, so a license that does not name them keeps them off.
    expect(OPT_IN_SERVICES).toContain('personal-agents');
    expect(listSwitchableServices()).toContain('personal-agents');
    expect(computeDisabledServices({ env: NO_ENV, license: { allow: ['agents', 'models', 'portals'] } }).get('personal-agents')?.source).toBe('license');
    expect(computeDisabledServices({ env: NO_ENV, license: { allow: ['agents', 'models', 'portals', 'personal-agents'] } }).has('personal-agents')).toBe(false);
    // The Mac app and the iPhone and iPad app: each sold on its own (portals/lib/native/appLicence.ts).
    for (const app of ['mac-app', 'ios-app']) {
      expect(OPT_IN_SERVICES).toContain(app);
      expect(computeDisabledServices({ env: NO_ENV, allPackageModules: true }).get(app)?.source).toBe('license');
      expect(computeDisabledServices({ env: NO_ENV, license: { allow: ['agents', 'models', 'portals', app] } }).has(app)).toBe(false);
    }
    // Cognipeer Tunnel: opened to chosen workspaces only, never by an old license or a package of every module.
    expect(OPT_IN_SERVICES).toContain('device-agent');
    expect(computeDisabledServices({ env: NO_ENV, allPackageModules: true }).get('device-agent')?.source).toBe('license');
    expect(computeDisabledServices({ env: NO_ENV, license: { allow: ['agents', 'models', 'portals', 'ai-app-gateway'] } }).get('device-agent')?.source).toBe('license');
    expect(computeDisabledServices({ env: NO_ENV, license: { allow: ['agents', 'models', 'portals', 'ai-app-gateway', 'device-agent'] } }).has('device-agent')).toBe(false);
    // It needs the gateway and portals: named without the gateway, it is off through it.
    expect(computeDisabledServices({ env: NO_ENV, license: { allow: ['agents', 'models', 'portals', 'device-agent'] } }).get('device-agent')?.via).toBe('ai-app-gateway');
    // It requires agents and portals: off with either of them.
    expect(computeDisabledServices({ env: NO_ENV, license: { allow: ['agents', 'models', 'cowork'] } }).get('cowork')?.via).toBe('portals');
    // Governance: opened to chosen workspaces first, so neither an old license nor a package of every module
    // turns it (or its background source pulls) on.
    expect(OPT_IN_SERVICES).toContain('governance');
    expect(computeDisabledServices({ env: NO_ENV, allPackageModules: true }).get('governance')?.source).toBe('license');
    expect(computeDisabledServices({ env: NO_ENV, license: { allow: ['agents', 'models', 'portals'] } }).get('governance')?.source).toBe('license');
    expect(computeDisabledServices({ env: NO_ENV, license: { allow: ['agents', 'models', 'governance'] } }).has('governance')).toBe(false);
  });

  it('keeps it off without a claim, with a deny-only claim and with an allow list that does not name it', () => {
    expect(computeDisabledServices({ env: NO_ENV }).get('agent-rooms')?.source).toBe('license');
    expect(computeDisabledServices({ env: NO_ENV, license: { deny: ['rag'] } }).get('agent-rooms')?.source).toBe('license');
    expect(computeDisabledServices({ env: NO_ENV, license: { allow: ['agents', 'models'] } }).has('agent-rooms')).toBe(true);
  });

  it('turns it on only when the allow list names it (and what it needs is on)', () => {
    expect(computeDisabledServices({ env: NO_ENV, license: { allow: ['agents', 'models', 'agent-rooms'] } }).has('agent-rooms')).toBe(false);
    // It needs agents: allowed but without agents it is off, through agents.
    const withoutAgents = computeDisabledServices({ env: NO_ENV, license: { allow: ['models', 'agent-rooms'] } });
    expect(withoutAgents.get('agent-rooms')).toEqual({ service: 'agent-rooms', source: 'license', via: 'agents' });
  });

  it('lets the environment switch it off but never on', () => {
    const named = { allow: ['agents', 'models', 'agent-rooms'] };
    expect(computeDisabledServices({ env: { disabled: ['agent-rooms'], enabled: [] }, license: named }).get('agent-rooms')?.source).toBe('env');
    expect(computeDisabledServices({ env: { disabled: [], enabled: ['agents', 'models', 'agent-rooms'] } }).get('agent-rooms')?.source).toBe('license');
  });
});

describe('computeDisabledServices', () => {
  it('switches nothing off with an empty environment and no license claim (but the modules sold separately)', () => {
    expect(offBesidesOptIn(computeDisabledServices({ env: NO_ENV, ...KEEPS_EVERY_MODULE }))).toEqual([]);
    expect(offBesidesOptIn(computeDisabledServices({ env: NO_ENV, license: null, ...KEEPS_EVERY_MODULE }))).toEqual([]);
    for (const service of OPT_IN_SERVICES) {
      expect(computeDisabledServices({ env: NO_ENV, ...KEEPS_EVERY_MODULE }).get(service)).toEqual({ service, source: 'license' });
    }
  });

  it('switches the listed services off from the environment', () => {
    const off = computeDisabledServices({ env: { disabled: ['browser', 'crawler'], enabled: [] }, ...KEEPS_EVERY_MODULE });
    expect(offBesidesOptIn(off)).toEqual(['browser', 'crawler']);
    expect(off.get('browser')).toEqual({ service: 'browser', source: 'env' });
  });

  it('keeps only the listed services on when the environment names an allow list', () => {
    const off = computeDisabledServices({ env: { disabled: [], enabled: ['models', 'agents'] } });
    expect(off.has('models')).toBe(false);
    expect(off.has('agents')).toBe(false);
    expect(off.get('rag')?.source).toBe('env');
  });

  it('applies the license allow and deny lists', () => {
    const allow = computeDisabledServices({ env: NO_ENV, license: { allow: ['models', 'agents', 'mcp'] } });
    expect(allow.has('agents')).toBe(false);
    expect(allow.get('rag')).toEqual({ service: 'rag', source: 'license' });

    const deny = computeDisabledServices({ env: NO_ENV, license: { deny: ['websearch'] }, ...KEEPS_EVERY_MODULE });
    expect(offBesidesOptIn(deny)).toEqual(['websearch']);
  });

  it('treats the environment as a ceiling a license cannot lift', () => {
    const off = computeDisabledServices({ env: { disabled: ['mcp'], enabled: [] }, license: { allow: ['models', 'mcp'] } });
    expect(off.get('mcp')?.source).toBe('env');
  });

  it('switches off what requires a switched-off service, to any depth', () => {
    const off = computeDisabledServices({ env: { disabled: ['models'], enabled: [] }, ...KEEPS_EVERY_MODULE });
    expect(off.get('agents')).toEqual({ service: 'agents', source: 'env', via: 'models' });
    expect(off.get('portals')).toEqual({ service: 'portals', source: 'env', via: 'agents' });
    expect(off.get('rag')?.via).toBe('models');
    // A service with no hard need keeps running.
    expect(off.has('mcp')).toBe(false);
  });

  it('never switches the administration services off', () => {
    const off = computeDisabledServices({ env: NO_ENV, license: { allow: ['models'] } });
    for (const service of ALWAYS_ON_SERVICES) expect(off.has(service)).toBe(false);
    expect(listSwitchableServices()).not.toContain('license');
  });

  it('keeps a service that is part of another on and off with it (LICENSED_WITH), unless denied by name', () => {
    expect(LICENSED_WITH['governance-content']).toBe('governance');
    // An allow list that names Governance covers its conversation content.
    expect(computeDisabledServices({ env: NO_ENV, license: { allow: ['models', 'governance'] } }).has('governance-content')).toBe(false);
    expect(computeDisabledServices({ env: { disabled: [], enabled: ['governance'] }, license: { allow: ['governance'] } }).has('governance-content')).toBe(false);
    // Off with Governance.
    expect(computeDisabledServices({ env: NO_ENV, license: { allow: ['models'] } }).get('governance-content')).toEqual({ service: 'governance-content', source: 'license', via: 'governance' });
    // Off on its own when named.
    expect(computeDisabledServices({ env: NO_ENV, license: { allow: ['governance'], deny: ['governance-content'] } }).get('governance-content')).toEqual({ service: 'governance-content', source: 'license' });
    expect(computeDisabledServices({ env: { disabled: ['governance-content'], enabled: [] }, license: { allow: ['governance'] } }).get('governance-content')?.source).toBe('env');
  });

  it('ignores service ids it does not know', () => {
    const off = computeDisabledServices({ env: NO_ENV, license: { deny: ['some-future-service'] }, ...KEEPS_EVERY_MODULE });
    expect(offBesidesOptIn(off)).toEqual([]);
    expect(unknownLicenseServiceIds({ deny: ['some-future-service', 'mcp'] })).toEqual(['some-future-service']);
  });
});

describe('validateServiceSwitchConfig', () => {
  it('accepts an empty environment and known ids', () => {
    expect(validateServiceSwitchConfig(NO_ENV)).toEqual([]);
    expect(validateServiceSwitchConfig({ disabled: ['browser', 'mcp-hub'], enabled: [] })).toEqual([]);
  });

  it('reports an unknown id and an always-on id', () => {
    const errors = validateServiceSwitchConfig({ disabled: ['brwoser', 'license'], enabled: ['modles'] });
    expect(errors.map((error) => error.key)).toEqual([
      'CONSOLE_DISABLED_SERVICES',
      'CONSOLE_ENABLED_SERVICES',
      'CONSOLE_DISABLED_SERVICES',
    ]);
    expect(errors[0].message).toContain('brwoser');
    expect(errors[2].message).toContain('license');
  });
});

describe('ServiceDisabledError', () => {
  it('is a 403 service_disabled for the environment and a 402 service_not_licensed for the license', () => {
    const env = new ServiceDisabledError({ service: 'rag', source: 'env' });
    expect([env.status, env.statusCode, env.code]).toEqual([403, 403, 'service_disabled']);
    const license = new ServiceDisabledError({ service: 'agents', source: 'license', via: 'models' });
    expect([license.status, license.code]).toEqual([402, 'service_not_licensed']);
    expect(license.toBody()).toMatchObject({ code: 'service_not_licensed', service: 'agents', source: 'license', via: 'models' });
  });
});

describe('normalizeLicenseServiceClaim', () => {
  it('leaves a license without the claim unchanged', () => {
    expect(normalizeLicenseServiceClaim(undefined)).toBeUndefined();
    expect(normalizeLicenseServiceClaim(null)).toBeUndefined();
  });

  it('refuses an empty allow list rather than reading it as "nothing is allowed"', () => {
    expect(() => normalizeLicenseServiceClaim({ allow: [] })).toThrow(/at least one service/);
  });

  it('refuses a claim of the wrong shape', () => {
    expect(() => normalizeLicenseServiceClaim(['mcp'])).toThrow();
    expect(() => normalizeLicenseServiceClaim({ allow: 'mcp' })).toThrow();
    expect(() => normalizeLicenseServiceClaim({ deny: [1] })).toThrow();
  });

  it('trims, de-duplicates and drops an empty deny list', () => {
    expect(normalizeLicenseServiceClaim({ allow: [' models ', 'models', 'agents'], deny: [] })).toEqual({ allow: ['models', 'agents'] });
    expect(normalizeLicenseServiceClaim({ deny: [] })).toBeUndefined();
  });
});

// Every license issued before the claim existed has one of these two shapes
// (with or without `customerName`). Values are made up; the shapes are real.
const EXISTING_PAYLOAD_SHAPES = [
  { licenseId: 'ent-example-1', licenseType: 'ENTERPRISE', customerName: 'Example Co', tenantSlug: 'example' },
  { licenseId: 'ent-example-2', licenseType: 'ENTERPRISE', tenantSlug: 'example' },
];

describe('existing licenses keep every service on', () => {
  it.each(EXISTING_PAYLOAD_SHAPES)('stored license %#', (payload) => {
    const effective = LicenseManager.getEffectiveLicenseForTenant({
      _id: 'tenant-1',
      licenseStatus: 'active',
      licensePayload: payload,
      licenseType: 'ENTERPRISE',
      licenseId: payload.licenseId,
      licenseExpiresAt: new Date(Date.now() + 86_400_000),
    } as never);
    expect(effective.status).toBe('active');
    expect(effective.services).toBeUndefined();
    expect(offBesidesOptIn(computeDisabledServices({ env: NO_ENV, ...licenseServiceInput(effective) }))).toEqual([]);
  });

  describe('activation', () => {
    let publicKeyPem: string;
    let privateKey: CryptoKey;

    beforeEach(async () => {
      const pair = await generateKeyPair('ES256', { extractable: true });
      privateKey = pair.privateKey as CryptoKey;
      publicKeyPem = await exportSPKI(pair.publicKey);
      vi.spyOn(LicenseManager as unknown as { getPublicKeyPem(): string | null }, 'getPublicKeyPem').mockReturnValue(publicKeyPem);
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    async function sign(payload: Record<string, unknown>): Promise<string> {
      const { issuer, audience } = getConfig().license;
      return new SignJWT(payload)
        .setProtectedHeader({ alg: 'ES256' })
        .setIssuer(issuer)
        .setAudience(audience)
        .setIssuedAt()
        .setExpirationTime('30d')
        .sign(privateKey);
    }

    it.each(EXISTING_PAYLOAD_SHAPES)('activates an existing license with no service switched off %#', async (payload) => {
      const verified = await LicenseManager.verifyOfflineLicenseKey(await sign(payload), { _id: 'tenant-1', slug: 'example' } as never);
      expect(verified.licenseType).toBe('ENTERPRISE');
      expect(verified.services).toBeUndefined();
      expect(offBesidesOptIn(computeDisabledServices({ env: NO_ENV, ...licenseServiceInput(verified) }))).toEqual([]);
    });

    it('activates a license that restricts services, and refuses one with an empty allow list', async () => {
      const verified = await LicenseManager.verifyOfflineLicenseKey(
        await sign({ ...EXISTING_PAYLOAD_SHAPES[1], services: { allow: ['models', 'agents'], deny: ['agents'] } }),
        { _id: 'tenant-1', slug: 'example' } as never,
      );
      expect(verified.services).toEqual({ allow: ['models', 'agents'], deny: ['agents'] });
      const off = computeDisabledServices({ env: NO_ENV, license: verified.services });
      expect(off.has('models')).toBe(false);
      expect(off.get('agents')?.source).toBe('license');

      await expect(LicenseManager.verifyOfflineLicenseKey(
        await sign({ ...EXISTING_PAYLOAD_SHAPES[1], services: { allow: [] } }),
        { _id: 'tenant-1', slug: 'example' } as never,
      )).rejects.toThrow(/at least one service/);
    });
  });
});
