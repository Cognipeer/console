/**
 * Endpoint rules for the vector database and data source provider domains, validated when a provider is saved or
 * tested, the way a model provider's endpoint is:
 *
 *   SaaS      a private, loopback, link-local or metadata target is refused, in every field a domain names its
 *             server in (ChromaDB, Elasticsearch, Milvus, PostgreSQL, MongoDB, Azure AI Search);
 *   self-hosted  nothing changes by default (operators run these services in their own network); the targets are
 *             refused only when OUTBOUND_HTTP_BLOCK_PRIVATE_NETWORK is on, and the allow-list still exempts hosts.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

// Names resolve without the network: *.public.example is public, *.corp.example is internal. An SRV record answers
// from `srv.answers`; one that is not listed has no data.
const srv = vi.hoisted(() => ({ answers: new Map<string, string[]>() }));
vi.mock('node:dns/promises', () => ({
  lookup: vi.fn(async (host: string) => {
    if (host.endsWith('.public.example')) return [{ address: '93.184.216.34', family: 4 }];
    if (host.endsWith('.corp.example')) return [{ address: '10.1.2.3', family: 4 }];
    throw Object.assign(new Error(`ENOTFOUND ${host}`), { code: 'ENOTFOUND' });
  }),
  resolveSrv: vi.fn(async (name: string) => {
    const answer = srv.answers.get(name);
    if (answer === undefined) throw Object.assign(new Error(`querySrv ENODATA ${name}`), { code: 'ENODATA' });
    return answer.map((target) => ({ name: target, port: 27017, priority: 0, weight: 0 }));
  }),
}));

import {
  assertProviderEndpointsAllowed,
  assertProviderTestEndpointsAllowed,
  hasUnvettableEndpoint,
  ProviderEndpointError,
} from '@/lib/services/providers/providerEndpointGuard';
import { ONPREM, restoreDeployment, SAAS, TENANT_A, TENANT_B, useDeployment } from '../helpers/providerNetworks';

afterEach(() => {
  restoreDeployment();
  srv.answers.clear();
});

const scope = { tenantId: TENANT_B };

/** An Elastic Cloud ID for `https://<instance>.<host>`. */
const cloudId = (host: string, instance = 'es') => `deployment:${Buffer.from(`${host}$${instance}$kibana`).toString('base64')}`;

type Source = [credentials: Record<string, unknown>, settings: Record<string, unknown>];

/** What each domain's form can hold: a refused target in every field a server is named in. */
const REFUSED: Array<[label: string, domain: string, source: Source]> = [
  ['chroma baseUrl, loopback', 'vector', [{}, { baseUrl: 'http://127.0.0.1:8000' }]],
  ['chroma baseUrl, private', 'vector', [{}, { baseUrl: 'http://10.0.0.5:8000' }]],
  ['chroma baseUrl, metadata address', 'vector', [{}, { baseUrl: 'http://169.254.169.254/latest' }]],
  ['chroma baseUrl, IPv6 loopback', 'vector', [{}, { baseUrl: 'http://[::1]:8000' }]],
  ['chroma baseUrl, localhost', 'vector', [{}, { baseUrl: 'http://localhost:8000' }]],
  ['chroma baseUrl, internal name', 'vector', [{}, { baseUrl: 'https://chroma.corp.example' }]],
  ['chroma host, loopback', 'vector', [{}, { host: '127.0.0.1', port: 8000, scheme: 'http' }]],
  ['chroma host, localhost', 'vector', [{}, { host: 'localhost', port: 8000 }]],
  ['chroma host, private', 'vector', [{}, { host: '192.168.1.20', port: 8000 }]],
  ['chroma host, metadata address', 'vector', [{}, { host: '169.254.169.254' }]],
  ['chroma host, internal name', 'vector', [{}, { host: 'chroma.corp.example' }]],
  ['elasticsearch node, private', 'vector', [{}, { node: 'http://10.0.0.5:9200' }]],
  ['elasticsearch node, loopback', 'vector', [{}, { node: 'https://127.0.0.1:9200' }]],
  ['elasticsearch node, metadata address', 'vector', [{}, { node: 'http://169.254.169.254' }]],
  ['elasticsearch cloudId, internal host', 'vector', [{}, { cloudId: cloudId('corp.example') }]],
  ['elasticsearch cloudId, loopback host', 'vector', [{}, { cloudId: cloudId('localhost') }]],
  ['elasticsearch cloudId that cannot be read', 'vector', [{}, { cloudId: 'not-a-cloud-id' }]],
  ['milvus address, private host:port', 'vector', [{ address: '10.0.0.5:19530' }, {}]],
  ['milvus address, loopback host:port', 'vector', [{ address: '127.0.0.1:19530' }, {}]],
  ['milvus address, metadata host:port', 'vector', [{ address: '169.254.169.254:80' }, {}]],
  ['milvus address, private URL', 'vector', [{ address: 'http://10.0.0.5:19530' }, {}]],
  ['milvus address, form this check cannot read (tcp)', 'vector', [{ address: 'tcp://127.0.0.1:19530' }, {}]],
  ['milvus address, form this check cannot read (dns)', 'vector', [{ address: 'dns:///10.0.0.5:19530' }, {}]],
  ['milvus host, private', 'vector', [{}, { host: '10.0.0.5', port: 19530 }]],
  ['postgres connectionString, private', 'vector', [{ connectionString: 'postgresql://u:p@10.0.0.7:5432/db' }, {}]],
  ['postgres connectionString, loopback', 'vector', [{ connectionString: 'postgres://u:p@127.0.0.1/db' }, {}]],
  ['postgres connectionString, IPv6 loopback', 'vector', [{ connectionString: 'postgres://u:p@[::1]:5432/db' }, {}]],
  ['postgres connectionString, host option', 'vector', [{ connectionString: 'postgres://u:p@db.public.example/db?host=169.254.169.254' }, {}]],
  ['postgres connectionString, hostaddr option', 'vector', [{ connectionString: 'postgresql://u:p@/db?hostaddr=10.0.0.5' }, {}]],
  ['postgres connectionString, local socket', 'vector', [{ connectionString: 'postgres:///db?host=/var/run/postgresql' }, {}]],
  ['postgres host, private', 'vector', [{ host: '10.0.0.7' }, {}]],
  ['postgres host, metadata address', 'vector', [{ host: '169.254.169.254' }, {}]],
  ['mongodb uri, loopback', 'vector', [{ uri: 'mongodb://127.0.0.1:27017/x' }, {}]],
  ['mongodb uri, one private member of a list', 'vector', [{ uri: 'mongodb://93.184.216.34:27017,10.0.0.5:27017/x' }, {}]],
  ['mongodb uri, metadata address', 'vector', [{ uri: 'mongodb://169.254.169.254:27017' }, {}]],
  ['mongodb+srv uri whose record names a private host', 'vector', [{ uri: 'mongodb+srv://cluster.public.example/x' }, {}]],
  ['mongodb+srv uri with no record', 'vector', [{ uri: 'mongodb+srv://unknown.public.example/x' }, {}]],
  ['azure ai search endpoint, private', 'vector', [{}, { foundryProjectEndpoint: 'http://10.0.0.5' }]],
  ['azure ai search endpoint, metadata address', 'vector', [{}, { foundryProjectEndpoint: 'http://169.254.169.254' }]],
  ['datasource url, metadata address', 'datasource', [{}, { url: 'http://169.254.169.254/latest' }]],
  ['datasource host, private', 'datasource', [{ host: '10.0.0.5' }, {}]],
  ['datasource connection string, private', 'datasource', [{ uri: 'mongodb://10.0.0.5/x' }, {}]],
];

/**
 * Forms no check can read. A saved provider with one is refused on SaaS; a connection test does not dial it (the
 * test answers "cannot be checked", see `hasUnvettableEndpoint`) instead of failing.
 */
const UNREADABLE = new Set([
  'milvus address, form this check cannot read (tcp)',
  'milvus address, form this check cannot read (dns)',
  'postgres connectionString, local socket',
]);

/** The same drivers pointed at public servers. */
const ALLOWED: Array<[label: string, domain: string, source: Source]> = [
  ['chroma baseUrl', 'vector', [{ apiKey: 'k' }, { baseUrl: 'https://93.184.216.34:8000', tenant: 't', database: 'd', collectionName: 'c' }]],
  ['chroma host and port', 'vector', [{}, { host: 'chroma.public.example', port: 8000, scheme: 'https' }]],
  ['elasticsearch node', 'vector', [{ apiKey: 'k' }, { node: 'https://es.public.example:9200', indexName: 'i', dimensions: 1536 }]],
  ['elasticsearch cloudId', 'vector', [{}, { cloudId: cloudId('public.example') }]],
  ['milvus address as host:port', 'vector', [{ address: 'milvus.public.example:19530', token: 't' }, { collectionName: 'c' }]],
  ['milvus address as a URL', 'vector', [{ address: 'https://in01.public.example:443' }, {}]],
  ['postgres connectionString', 'vector', [{ connectionString: 'postgresql://u:p@db.public.example:5432/db?sslmode=require' }, { tableName: 't' }]],
  ['postgres host', 'vector', [{ host: '93.184.216.34', port: 5432, database: 'db', user: 'u', password: 'p' }, {}]],
  ['mongodb uri', 'vector', [{ uri: 'mongodb://93.184.216.34:27017,db2.public.example:27017/x?replicaSet=rs' }, { collection: 'c' }]],
  ['azure ai search endpoint', 'vector', [{}, { foundryProjectEndpoint: 'https://acct.public.example', serviceVersion: '2024-07-01' }]],
  ['datasource url', 'datasource', [{}, { url: 'https://api.public.example/v1' }]],
];

describe('SaaS: vector databases and data sources go through the outbound guard when a provider is saved', () => {
  it.each(REFUSED)('refuses %s', async (_label, domain, [credentials, settings]) => {
    useDeployment(SAAS);
    // the SRV record of the mongodb+srv case names an internal host
    srv.answers.set('_mongodb._tcp.cluster.public.example', ['shard0.corp.example']);
    await expect(assertProviderEndpointsAllowed(domain, scope, credentials, settings))
      .rejects.toMatchObject({ name: 'ProviderEndpointError', code: 'provider_endpoint_not_allowed' });
  });

  it.each(ALLOWED)('accepts %s on a public server', async (_label, domain, [credentials, settings]) => {
    useDeployment(SAAS);
    await expect(assertProviderEndpointsAllowed(domain, scope, credentials, settings)).resolves.toBeUndefined();
  });

  it('accepts a mongodb+srv uri whose record names public hosts', async () => {
    useDeployment(SAAS);
    srv.answers.set('_mongodb._tcp.cluster.public.example', ['shard0.public.example', 'shard1.public.example']);
    await expect(assertProviderEndpointsAllowed('vector', scope, { uri: 'mongodb+srv://u:p@cluster.public.example/x' }, {})).resolves.toBeUndefined();
  });

  it('names the field and does not echo the address or the credentials', async () => {
    useDeployment(SAAS);
    const error = await assertProviderEndpointsAllowed('vector', scope, { connectionString: 'postgres://user:SENTINEL_pw@10.9.8.7:5432/db' }, {})
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProviderEndpointError);
    expect(error).toMatchObject({ field: 'connectionString', retryable: false });
    expect((error as Error).message).not.toMatch(/SENTINEL_pw|10\.9\.8\.7/);
  });

  it('holds on every field of every source, not only the first', async () => {
    useDeployment(SAAS);
    await expect(assertProviderEndpointsAllowed('vector', scope, { address: 'milvus.public.example:19530' }, { baseUrl: 'http://10.0.0.5:8000' }))
      .rejects.toMatchObject({ field: 'baseUrl' });
    await expect(assertProviderEndpointsAllowed('vector', scope, undefined, undefined)).resolves.toBeUndefined();
  });

  it('leaves the drivers with no server (an embedded index, a local file, a bucket) alone', async () => {
    useDeployment(SAAS);
    await expect(assertProviderEndpointsAllowed('vector', scope, undefined, { dbPath: '/data/index.sqlite', dimensions: 1536 })).resolves.toBeUndefined();
    await expect(assertProviderEndpointsAllowed('vector', scope, { accessKeyId: 'a', secretAccessKey: 'b' }, { region: 'eu-west-1', vectorBucketArn: 'arn:aws:s3vectors:eu-west-1:1:bucket/b' })).resolves.toBeUndefined();
  });

  it('lets an organization reach a private server through a network the operator opened for it, and no other organization', async () => {
    useDeployment({ ...SAAS, PROVIDER_PRIVATE_NETWORKS: `${TENANT_A}=10.50.0.0/16` });
    const source = { host: '10.50.1.2' };
    await expect(assertProviderEndpointsAllowed('vector', { tenantId: TENANT_A }, {}, source)).resolves.toBeUndefined();
    await expect(assertProviderEndpointsAllowed('vector', { tenantId: TENANT_B }, {}, source)).rejects.toBeInstanceOf(ProviderEndpointError);
    await expect(assertProviderEndpointsAllowed('vector', { tenantId: TENANT_A }, {}, { host: '10.60.1.2' })).rejects.toBeInstanceOf(ProviderEndpointError);
  });

  it('SaaS tests a connection under the same rules: a refused target is refused, a form nothing can read is not dialled', async () => {
    useDeployment(SAAS);
    for (const [label, domain, [credentials, settings]] of REFUSED) {
      srv.answers.set('_mongodb._tcp.cluster.public.example', ['shard0.corp.example']);
      if (UNREADABLE.has(label)) {
        await expect(assertProviderTestEndpointsAllowed(domain, scope, credentials, settings), label).resolves.toBeUndefined();
        expect(hasUnvettableEndpoint(credentials, settings), label).toBe(true);
      } else {
        await expect(assertProviderTestEndpointsAllowed(domain, scope, credentials, settings), label).rejects.toBeInstanceOf(ProviderEndpointError);
      }
    }
    for (const [label, domain, [credentials, settings]] of ALLOWED) {
      await expect(assertProviderTestEndpointsAllowed(domain, scope, credentials, settings), label).resolves.toBeUndefined();
    }
  });
});

describe('self-hosted: unchanged by default', () => {
  it.each(REFUSED)('saves %s (private servers are in the operator\'s own network)', async (_label, domain, [credentials, settings]) => {
    useDeployment(ONPREM);
    await expect(assertProviderEndpointsAllowed(domain, scope, credentials, settings)).resolves.toBeUndefined();
  });

  it.each(['false', '0', ''])('allows them when OUTBOUND_HTTP_BLOCK_PRIVATE_NETWORK is %j', async (value) => {
    useDeployment({ ...ONPREM, OUTBOUND_HTTP_BLOCK_PRIVATE_NETWORK: value });
    for (const [label, domain, [credentials, settings]] of REFUSED) {
      await expect(assertProviderEndpointsAllowed(domain, scope, credentials, settings), label).resolves.toBeUndefined();
    }
  });

  it('keeps testing a connection to an in-network server as before', async () => {
    useDeployment(ONPREM);
    await expect(assertProviderTestEndpointsAllowed('vector', scope, {}, { baseUrl: 'http://127.0.0.1:8000' })).resolves.toBeUndefined();
    await expect(assertProviderTestEndpointsAllowed('vector', scope, { connectionString: 'postgres://u:p@10.0.0.7:5432/db' }, {})).resolves.toBeUndefined();
    await expect(assertProviderTestEndpointsAllowed('vector', scope, { address: 'tcp://10.0.0.5:19530' }, { cloudId: 'not-a-cloud-id' })).resolves.toBeUndefined();
  });

  it.each(['true', '1'])('refuses private and loopback servers when OUTBOUND_HTTP_BLOCK_PRIVATE_NETWORK is %j, and still accepts public ones', async (value) => {
    useDeployment({ ...ONPREM, OUTBOUND_HTTP_BLOCK_PRIVATE_NETWORK: value });
    srv.answers.set('_mongodb._tcp.cluster.public.example', ['shard0.corp.example']);
    for (const [label, domain, [credentials, settings]] of REFUSED) {
      await expect(assertProviderEndpointsAllowed(domain, scope, credentials, settings), label).rejects.toBeInstanceOf(ProviderEndpointError);
    }
    for (const [label, domain, [credentials, settings]] of ALLOWED) {
      await expect(assertProviderEndpointsAllowed(domain, scope, credentials, settings), label).resolves.toBeUndefined();
    }
  });

  it('exempts the hosts on OUTBOUND_HTTP_ALLOWED_HOSTS when private servers are blocked', async () => {
    useDeployment({ ...ONPREM, OUTBOUND_HTTP_BLOCK_PRIVATE_NETWORK: 'true', OUTBOUND_HTTP_ALLOWED_HOSTS: '10.0.0.5,chroma.corp.example' });
    await expect(assertProviderEndpointsAllowed('vector', scope, {}, { baseUrl: 'http://10.0.0.5:8000' })).resolves.toBeUndefined();
    await expect(assertProviderEndpointsAllowed('vector', scope, {}, { host: 'chroma.corp.example', port: 8000 })).resolves.toBeUndefined();
    await expect(assertProviderEndpointsAllowed('vector', scope, { address: '10.0.0.5:19530' }, {})).resolves.toBeUndefined();
    await expect(assertProviderEndpointsAllowed('vector', scope, { address: '10.0.0.6:19530' }, {})).rejects.toBeInstanceOf(ProviderEndpointError);
  });
});
