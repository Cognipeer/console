/**
 * The server of a vector store provider is held to the network policy the file stores follow: checked when the provider
 * is saved or tested (`validateSettings`), when its runtime is created, and when its client opens a connection.
 *
 * Nothing here talks to a vector store. A loopback listener counts the connections that are made, and DNS is answered by
 * a mock; some cases connect to the listener on purpose, so a count of zero elsewhere means something.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import dnsCallbacks from 'node:dns';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net, { type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CORE_PROVIDER_CONTRACTS } from '@/lib/providers/contracts';
import { resetPostgresVectorPoolsForTests } from '@/lib/providers/contracts/postgresVector.contract';
import type { VectorProviderRuntime } from '@/lib/providers/domains/vector';
import type { ProviderContract } from '@/lib/providers/types';
import { ProviderEndpointError } from '@/lib/services/providers/providerEndpointGuard';
import { ONPREM, restoreDeployment, SAAS, useDeployment as use } from '../helpers/providerNetworks';

// A name's answers, in order; the last one repeats. Anything not listed does not resolve.
const dns = vi.hoisted(() => {
  const answers = new Map<string, string[]>();
  return {
    answers,
    resolve: async (host: string) => {
      const queue = answers.get(host);
      if (!queue) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND' });
      const address = queue.length > 1 ? queue.shift()! : queue[0];
      return [{ address, family: address.includes(':') ? 6 : 4 }];
    },
  };
});
vi.mock('node:dns/promises', () => ({
  lookup: vi.fn(dns.resolve),
  resolveSrv: vi.fn(async () => { throw Object.assign(new Error('querySrv ENODATA'), { code: 'ENODATA' }); }),
}));

// The Chroma client is not a dependency of this repository. This stands in for the part that matters here: it calls the
// global `fetch` with the server's URL and the fetch options it was given.
vi.mock('chromadb', () => ({
  ChromaClient: class {
    constructor(private readonly config: { path: string; fetchOptions?: RequestInit }) {}
    async listCollections() {
      const response = await fetch(`${this.config.path}/api/v2/collections`, this.config.fetchOptions);
      return response.json();
    }
  },
}));

// The SDK connects as soon as its client is created and leaves a failure of that unhandled; a client that is not closed
// keeps trying. Neither belongs in the next test.
const milvusClients = vi.hoisted(() => [] as Array<{ closeConnection(): Promise<unknown> }>);
vi.mock('@zilliz/milvus2-sdk-node', async (importOriginal) => {
  const sdk = await importOriginal<typeof import('@zilliz/milvus2-sdk-node')>();
  return {
    ...sdk,
    MilvusClient: class extends sdk.MilvusClient {
      constructor(config: ConstructorParameters<typeof sdk.MilvusClient>[0]) {
        super(config);
        this.connectPromise.catch(() => undefined);
        milvusClients.push(this);
      }
    },
  };
});

// A documentation address (RFC 5737): public for the policy, and nobody's if a test ever dialled it.
const PUBLIC = '203.0.113.10';
/** Private targets are blocked and one name is exempt: the guarded transport is in use and may reach the listener. */
const ONPREM_LISTENER_ALLOWED = {
  DEPLOYMENT_MODE: 'onprem',
  OUTBOUND_HTTP_BLOCK_PRIVATE_NETWORK: 'true',
  OUTBOUND_HTTP_ALLOWED_HOSTS: 'listener.example.com',
};

type AnyContract = ProviderContract<VectorProviderRuntime, Record<string, unknown>, Record<string, unknown>>;
const vectorContracts = (CORE_PROVIDER_CONTRACTS as unknown as AnyContract[]).filter((entry) => entry.domains.includes('vector'));
const contractOf = (id: string) => {
  const found = vectorContracts.find((entry) => entry.id === id);
  if (!found) throw new Error(`no vector driver ${id}`);
  return found;
};

interface Config { credentials?: Record<string, unknown>; settings?: Record<string, unknown> }
const cloudId = (host: string, instance: string) => `name:${Buffer.from(`${host}$${instance}$kibana`).toString('base64')}`;

/** Every driver whose server an organization types in: the field that names it, and the configuration for `host:port`. */
const DRIVERS: Array<{ id: string; field: string; config: (host: string, port: number) => Config }> = [
  { id: 'elasticsearch', field: 'node', config: (host, port) => ({ settings: { node: `http://${host}:${port}`, indexName: 'i' } }) },
  { id: 'elasticsearch-self-hosted', field: 'node', config: (host, port) => ({ settings: { node: `http://${host}:${port}` } }) },
  { id: 'chroma', field: 'baseUrl', config: (host, port) => ({ settings: { baseUrl: `http://${host}:${port}` } }) },
  { id: 'chroma-local', field: 'host', config: (host, port) => ({ settings: { host, port } }) },
  { id: 'milvus', field: 'address', config: (host, port) => ({ credentials: { address: `${host}:${port}` } }) },
  { id: 'milvus-cloud', field: 'address', config: (host, port) => ({ credentials: { address: `https://${host}:${port}`, token: 't' } }) },
  { id: 'milvus-local', field: 'host', config: (host, port) => ({ settings: { host, port } }) },
  { id: 'mongodb', field: 'uri', config: (host, port) => ({
    credentials: { uri: `mongodb://${host}:${port}/?serverSelectionTimeoutMS=300` }, settings: { database: 'd', collection: 'c' },
  }) },
  { id: 'mongodb-community-vector', field: 'uri', config: (host, port) => ({
    credentials: { uri: `mongodb://${host}:${port}/?serverSelectionTimeoutMS=300` },
  }) },
  { id: 'postgres', field: 'connectionString', config: (host, port) => ({
    credentials: { connectionString: `postgresql://u:p@${host}:${port}/db` }, settings: { tableName: 't' },
  }) },
  { id: 'azure-ai-search', field: 'foundryProjectEndpoint', config: (host, port) => ({
    credentials: { apiKey: 'k' }, settings: { foundryProjectEndpoint: `https://${host}:${port}` },
  }) },
];

const validate = async (id: string, config: Config) => contractOf(id).validateSettings!({
  credentials: config.credentials ?? {}, settings: config.settings ?? {}, isOnPrem: false, tenantId: 't1',
});
const runtimes: VectorProviderRuntime[] = [];
const create = async (id: string, config: Config, extra: { operatorConnection?: boolean } = {}) => {
  const runtime = await contractOf(id).createRuntime({
    tenantId: 't1', providerKey: 'p', credentials: config.credentials ?? {}, settings: config.settings ?? {}, ...extra,
  });
  runtimes.push(runtime);
  return runtime;
};
/** The first operation of a runtime. It connects, and fails: the listener is no vector store. */
const callRuntime = async (id: string, config: Config, extra?: { operatorConnection?: boolean }) => {
  const runtime = await create(id, config, extra);
  // the Atlas driver answers a listing from its settings
  return id === 'mongodb' ? runtime.createIndex({ name: 'i', dimension: 3 }) : runtime.listIndexes();
};
/** A name that is public while it is checked and this machine when it is dialled. The guard keeps a name's addresses for a while, so each test needs its own. */
const movingHost = (label: string) => {
  const host = `moving-${label}.example.com`;
  // the check when the runtime is created asks twice: for the policy, then for the addresses to dial
  dns.answers.set(host, [PUBLIC, PUBLIC, '127.0.0.1']);
  return host;
};

// A listener per test: the retries of one test's client must not count in the next.
let listener: net.Server;
let port = 0;
let connections = 0;

beforeEach(async () => {
  connections = 0;
  listener = net.createServer((socket) => {
    connections += 1;
    socket.on('error', () => undefined);
    socket.destroy();
  });
  await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
  port = (listener.address() as AddressInfo).port;
  dns.answers.clear();
  dns.answers.set('store.example.com', [PUBLIC]);
  dns.answers.set('store.corp.example', ['10.1.2.3']);
  dns.answers.set('listener.example.com', ['127.0.0.1']);
  // The gRPC channel and a client with its own transport resolve through these instead of `node:dns/promises`.
  vi.spyOn(dnsCallbacks.promises, 'lookup').mockImplementation(dns.resolve as never);
  vi.spyOn(dnsCallbacks.promises, 'resolveTxt').mockRejectedValue(new Error('no TXT record'));
  vi.spyOn(dnsCallbacks, 'lookup').mockImplementation(((host: string, options: { all?: boolean }, callback: (...args: unknown[]) => void) => {
    dns.resolve(host).then(
      (records) => (options.all ? callback(null, records) : callback(null, records[0].address, records[0].family)),
      (error) => callback(error),
    );
  }) as never);
});
afterEach(async () => {
  await Promise.all(runtimes.splice(0).map(async (runtime) => runtime.close?.()));
  await Promise.all(milvusClients.splice(0).map(async (client) => client.closeConnection().catch(() => undefined)));
  resetPostgresVectorPoolsForTests();
  await new Promise<void>((resolve) => listener.close(() => resolve()));
  vi.restoreAllMocks();
  restoreDeployment();
});

describe('the list of drivers', () => {
  // A new driver belongs in one of the two lists: DRIVERS when an organization names its server, this one when not.
  const NO_TYPED_SERVER = [
    'aws-s3-vectors', 'chroma-cloud', 'dummy-vector', 'orama', 'sqlite-vector', 'system-default',
    // its Cloud ID holds the server; see "a Cloud ID" below
    'elasticsearch-cloud',
  ];

  it('covers every registered vector driver', () => {
    expect(vectorContracts.map((entry) => entry.id).sort()).toEqual([...DRIVERS.map((entry) => entry.id), ...NO_TYPED_SERVER].sort());
  });
});

describe.each(DRIVERS)('$id', ({ id, field, config }) => {
  const refused = { name: 'ProviderEndpointError', code: 'provider_endpoint_not_allowed', field };

  it.each(['127.0.0.1', '10.0.0.5', '169.254.169.254', 'store.corp.example', 'localhost'])('is not saved with the server %s', async (host) => {
    use(SAAS);
    await expect(validate(id, config(host, 9000))).rejects.toMatchObject(refused);
  });

  it('is saved with a public server', async () => {
    use(SAAS);
    await expect(validate(id, config('store.example.com', 9000))).resolves.toBeUndefined();
  });

  it('is saved with a private server where the deployment allows them', async () => {
    use(ONPREM);
    await expect(validate(id, config('10.0.0.5', 9000))).resolves.toBeUndefined();
    await expect(validate(id, config('localhost', 9000))).resolves.toBeUndefined();
  });

  it('is saved with a private server inside a network opened for the organization', async () => {
    use({ ...SAAS, PROVIDER_PRIVATE_NETWORKS: 't1=10.1.0.0/16' });
    await expect(validate(id, config('store.corp.example', 9000))).resolves.toBeUndefined();
    await expect(validate(id, config('10.2.0.1', 9000))).rejects.toMatchObject(refused);
  });

  it('does not connect a stored provider to a private server', async () => {
    use(SAAS);
    await expect(callRuntime(id, config('127.0.0.1', port))).rejects.toMatchObject(refused);
    await expect(callRuntime(id, config('listener.example.com', port))).rejects.toMatchObject(refused);
    expect(connections).toBe(0);
  });

  it('does not connect when the name answers with a private address by the time the connection is opened', async () => {
    use(SAAS);
    const host = movingHost(id);
    await expect(callRuntime(id, config(host, port))).rejects.toThrow();
    expect(dns.answers.get(host)).toEqual(['127.0.0.1']);
    expect(connections).toBe(0);
  }, 30_000);

  it('connects through the checked transport to a server the policy allows', async () => {
    use(ONPREM_LISTENER_ALLOWED);
    await expect(callRuntime(id, config('listener.example.com', port))).rejects.not.toBeInstanceOf(ProviderEndpointError);
    expect(connections).toBeGreaterThan(0);
  }, 30_000);
});

describe('a server that is not typed in', () => {
  it.each([
    ['chroma', 'host', {}],
    ['chroma-local', 'host', {}],
    ['milvus-local', 'host', {}],
  ])('%s: the default is this machine, which is refused like any private server', async (id, field, config) => {
    use(SAAS);
    await expect(validate(id, config)).rejects.toMatchObject({ name: 'ProviderEndpointError', field });
    await expect(callRuntime(id, config)).rejects.toMatchObject({ name: 'ProviderEndpointError', field });
    use(ONPREM);
    await expect(validate(id, config)).resolves.toBeUndefined();
  });

  it('chroma: host, port and scheme are judged as the URL they make', async () => {
    use(SAAS);
    await expect(validate('chroma', { settings: { host: 'store.example.com', port: '80@10.0.0.5' } })).rejects.toMatchObject({ field: 'host' });
    await expect(validate('chroma', { settings: { host: 'store.example.com', port: 8000, scheme: 'https' } })).resolves.toBeUndefined();
  });

  it('chroma-local does not read a base URL, so one cannot stand in for its host', async () => {
    use(SAAS);
    await expect(validate('chroma-local', { settings: { baseUrl: 'http://store.example.com', host: '10.0.0.5' } })).rejects.toMatchObject({ field: 'host' });
  });
});

describe('a Cloud ID', () => {
  const auth = { apiKey: 'k' };
  const cases = [
    { id: 'elasticsearch', config: (value: unknown): Config => ({ settings: { cloudId: value, node: 'http://store.example.com' } }) },
    { id: 'elasticsearch-cloud', config: (value: unknown): Config => ({ credentials: { cloudId: value, ...auth } }) },
  ];

  it.each(cases)('$id: the server it holds is vetted', async ({ id, config }) => {
    use(SAAS);
    dns.answers.set('es1.cloud.example.com', [PUBLIC]);
    dns.answers.set('es1.corp.example', ['10.1.2.3']);
    await expect(validate(id, config(cloudId('cloud.example.com', 'es1')))).resolves.toBeUndefined();
    for (const value of [cloudId('corp.example', 'es1'), cloudId('0.5:9200', '10.0')]) {
      await expect(validate(id, config(value))).rejects.toMatchObject({ name: 'ProviderEndpointError', field: 'cloudId' });
      await expect(callRuntime(id, config(value))).rejects.toMatchObject({ name: 'ProviderEndpointError', field: 'cloudId' });
    }
  });

  it.each(cases)('$id: one that holds no server is refused', async ({ id, config }) => {
    use(SAAS);
    for (const value of ['name:', 'name:bm90aGluZw==', 'a:b:c', ['name:x']]) {
      await expect(validate(id, config(value))).rejects.toMatchObject({ field: 'cloudId' });
    }
  });

  it('elasticsearch-cloud: the name is checked again when the connection is opened', async () => {
    use(SAAS);
    const host = movingHost('cloud-id');
    const [instance, ...domain] = host.split('.');
    await expect(callRuntime('elasticsearch-cloud', { credentials: { cloudId: cloudId(`${domain.join('.')}:${port}`, instance), ...auth } })).rejects.toThrow();
    expect(dns.answers.get(host)).toEqual(['127.0.0.1']);
    expect(connections).toBe(0);
  });
});

describe('elasticsearch', () => {
  it('takes one node as text: the lists and objects its client also reads are refused', async () => {
    use(SAAS);
    await expect(validate('elasticsearch', { settings: { node: ['http://10.0.0.5:9200'] } })).rejects.toMatchObject({ field: 'node' });
    await expect(validate('elasticsearch', { settings: { node: { url: 'http://10.0.0.5:9200' } } })).rejects.toMatchObject({ field: 'node' });
  });
});

describe('milvus', () => {
  it.each(['unix:/var/run/milvus.sock', 'dns://10.0.0.5/store.example.com', 'ipv4:10.0.0.5:19530', 'store.example.com:1,10.0.0.5:2', 'store.example.com/x'])(
    'refuses %s, which is not one server', async (address) => {
      use(SAAS);
      await expect(validate('milvus', { credentials: { address } })).rejects.toMatchObject({ name: 'ProviderEndpointError', field: 'address' });
    });

  it('does not ask an address for another cluster to connect to, unless it is Zilliz Cloud', async () => {
    use(SAAS);
    const { milvusTransportOptions } = await import('@/lib/providers/contracts/milvusEndpoint');
    expect(await milvusTransportOptions('https://global-cluster.example.com', { tenantId: 't1' })).toMatchObject({ isGlobal: false });
    expect(await milvusTransportOptions('https://global-cluster.zillizcloud.com.example.com', { tenantId: 't1' })).toMatchObject({ isGlobal: false });
    expect(await milvusTransportOptions('https://glo-1.global-cluster.vectordb.zillizcloud.com', { tenantId: 't1' })).not.toHaveProperty('isGlobal');
    use(ONPREM);
    expect(await milvusTransportOptions('global-cluster.internal:19530', { tenantId: 't1' })).toEqual({});
  });
});

describe('postgres', () => {
  const settings = { tableName: 't' };

  it.each([
    ['connectionString', 'postgresql://u:p@store.example.com/db?host=10.0.0.5'],
    ['connectionString', 'postgresql://u:p@store.example.com/db?host=/var/run/postgresql'],
    ['connectionString', 'postgresql:///db'],
    ['connectionString', '/var/run/postgresql db'],
    ['connectionString', 'socket:/var/run/postgresql?db=x'],
    ['host', '/var/run/postgresql'],
    ['host', '10.0.0.5'],
    ['host', 'store.corp.example'],
  ])('does not save or connect %s %s', async (field, value) => {
    use(SAAS);
    const config = { credentials: { [field]: value }, settings };
    await expect(validate('postgres', config)).rejects.toMatchObject({ name: 'ProviderEndpointError', field });
    await expect(callRuntime('postgres', config)).rejects.toMatchObject({ name: 'ProviderEndpointError', field });
  });

  it('never puts the connection string, which holds a password, in the message', async () => {
    use(SAAS);
    for (const value of ['postgresql://user:hunter2@10.0.0.5/db', 'host=10.0.0.5 password=hunter2']) {
      const error = await validate('postgres', { credentials: { connectionString: value }, settings }).catch((caught: Error) => caught);
      expect(error).toBeInstanceOf(ProviderEndpointError);
      expect((error as Error).message).not.toContain('hunter2');
    }
  });
});

describe('a redirect', () => {
  let redirector: http.Server;
  let redirectorPort = 0;
  beforeAll(async () => {
    redirector = http.createServer((_request, response) => {
      response.writeHead(302, { location: `http://127.0.0.1:${port}/` }).end();
    });
    await new Promise<void>((resolve) => redirector.listen(0, '127.0.0.1', resolve));
    redirectorPort = (redirector.address() as AddressInfo).port;
  });
  afterAll(async () => {
    redirector.closeAllConnections();
    await new Promise<void>((resolve) => redirector.close(() => resolve()));
  });

  it.each(['elasticsearch', 'elasticsearch-self-hosted', 'chroma', 'chroma-local'])('%s does not follow one', async (id) => {
    use(ONPREM_LISTENER_ALLOWED);
    const { config } = DRIVERS.find((entry) => entry.id === id)!;
    await expect(callRuntime(id, config('listener.example.com', redirectorPort))).rejects.toThrow();
    expect(connections).toBe(0);
  });
});

const openSslAvailable = spawnSync('openssl', ['version'], { stdio: 'ignore' }).status === 0;

// The Azure client speaks https only, so its redirect needs a server with a certificate.
describe.runIf(openSslAvailable)('a redirect of the search service', () => {
  let certDir: string;
  let service: https.Server;
  let servicePort = 0;
  let location = '';
  const paths: string[] = [];

  beforeAll(async () => {
    certDir = mkdtempSync(join(tmpdir(), 'vector-endpoint-'));
    const [key, cert] = [join(certDir, 'key.pem'), join(certDir, 'cert.pem')];
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=listener.example.com'], { stdio: 'ignore' });
    service = https.createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (request, response) => {
      paths.push(request.url ?? '');
      if (request.url?.startsWith('/moved')) response.writeHead(200, { 'content-type': 'application/json' }).end('{"value":[]}');
      else response.writeHead(302, { location }).end();
    });
    await new Promise<void>((resolve) => service.listen(0, '127.0.0.1', resolve));
    servicePort = (service.address() as AddressInfo).port;
  });
  afterAll(async () => {
    service.closeAllConnections();
    await new Promise<void>((resolve) => service.close(() => resolve()));
    rmSync(certDir, { recursive: true, force: true });
  });
  beforeEach(() => {
    paths.length = 0;
    vi.stubEnv('NODE_TLS_REJECT_UNAUTHORIZED', '0');
  });
  afterEach(() => vi.unstubAllEnvs());

  it('is followed on the same host only', async () => {
    use(ONPREM_LISTENER_ALLOWED);
    const { config } = DRIVERS.find((entry) => entry.id === 'azure-ai-search')!;
    location = `https://listener.example.com:${servicePort}/moved`;
    await expect(callRuntime('azure-ai-search', config('listener.example.com', servicePort))).resolves.toEqual([]);
    expect(paths).toHaveLength(2);

    location = `https://127.0.0.1:${port}/moved`;
    await expect(callRuntime('azure-ai-search', config('listener.example.com', servicePort))).rejects.toThrow();
    expect(connections).toBe(0);
  });
});

describe('the operator\'s own backend', () => {
  it('is not subject to the policy: it may be inside the deployment\'s network', async () => {
    use(SAAS);
    const { config } = DRIVERS.find((entry) => entry.id === 'postgres')!;
    await expect(callRuntime('postgres', config('127.0.0.1', port), { operatorConnection: true })).rejects.not.toBeInstanceOf(ProviderEndpointError);
    expect(connections).toBeGreaterThan(0);
  });

  it('never shares a connection pool with an organization that typed in the same server', async () => {
    use(SAAS);
    const { config } = DRIVERS.find((entry) => entry.id === 'postgres')!;
    const host = movingHost('operator');
    const server = config(host, port);
    dns.answers.set(host, ['127.0.0.1']);
    await callRuntime('postgres', server, { operatorConnection: true }).catch(() => undefined);
    const before = connections;
    expect(before).toBeGreaterThan(0);
    // the operator's pool, which checks nothing, is still open: the organization's runtime must not get it
    movingHost('operator');
    await expect(callRuntime('postgres', server)).rejects.toThrow();
    expect(connections).toBe(before);
  });
});
