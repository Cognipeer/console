/**
 * What the drivers that take a MongoDB connection URI (the GridFS file store, the Atlas and Community vector stores)
 * share: the check of a URI someone typed in, and the client whose connections follow the deployment's network policy.
 */
import { isIP } from 'node:net';
import { MongoClient } from 'mongodb';
import { createLogger } from '@/lib/core/logger';
import {
  createGuardedLookup,
  guardRefusesAddress,
  privateNetworkBlockApplies,
  type OutboundGuardOptions,
} from '@/lib/security/outboundFetch';
import {
  assertProviderUrlAllowed,
  assertSrvTargetsAllowed,
  endpointGuardOptions,
  ProviderEndpointError,
  refusesUnvettableEndpoints,
  type ProviderEndpointScope,
} from '@/lib/services/providers/providerEndpointGuard';
import { ProviderSettingsError } from '../errors';

const logger = createLogger('mongodb-endpoint');

/** True for a literal address the policy refuses to dial; a name is left to the guarded lookup. `address` is `host:port` or `[v6]:port`. */
function refusesLiteralMember(address: string, guard: OutboundGuardOptions | undefined): boolean {
  const host = address.startsWith('[') ? address.slice(1, address.indexOf(']')) : address.replace(/:\d+$/, '');
  return isIP(host) !== 0 && privateNetworkBlockApplies(host, guard) && guardRefusesAddress(host, guard);
}

/** The fields of a server's answer to the driver's heartbeat that name the other members of its replica set. */
const ANNOUNCED_MEMBER_FIELDS = ['hosts', 'passives', 'arbiters'] as const;

/**
 * A connected client for a URI that was typed into a provider form: its connections follow the deployment's network
 * policy (see `assertMongoUriAllowed`), with the private networks opened for `tenantId`. Where private targets are not
 * blocked for the organization it is a plain client.
 *
 * `onRefused` is called once, when a server announces a member the client may not dial. Such a client is closed and
 * must not be kept.
 */
export async function connectProviderMongoClient(
  uri: string,
  tenantId: string | undefined,
  onRefused?: () => void,
): Promise<MongoClient> {
  if (!refusesUnvettableEndpoints({ tenantId })) return new MongoClient(uri).connect();

  const guard = endpointGuardOptions(tenantId);
  // A guarded lookup refuses a name that answers with a private address when the socket connects (a seed host, a
  // member the servers announce, an SRV target), which a check made when the URI was saved cannot see.
  const client = new MongoClient(uri, { lookup: createGuardedLookup(guard) });
  let refused: string | undefined;
  // A client that met a member it may not dial cannot be trusted: it is not kept, and closing it ends the attempt.
  const refuse = (address: string) => {
    if (refused) return;
    refused = address;
    onRefused?.();
    logger.warn('MongoDB server announced a host this deployment does not allow; connection closed', { address });
    process.nextTick(() => { client.close().catch(() => undefined); });
  };
  // A literal address skips that lookup, and the servers announce members the URI never named. A member is
  // announced in a server's answer to the heartbeat, and the driver reads that answer into its list of servers
  // right after this event has been delivered: the members this deployment does not allow are taken out of the
  // answer here, in place, so the driver never opens a socket to one.
  client.on('serverHeartbeatSucceeded', ({ reply }) => {
    try {
      for (const field of ANNOUNCED_MEMBER_FIELDS) {
        const members: unknown = reply?.[field];
        if (!Array.isArray(members)) continue;
        for (let index = members.length - 1; index >= 0; index -= 1) {
          const address: unknown = members[index];
          if (typeof address !== 'string' || !refusesLiteralMember(address, guard)) continue;
          members.splice(index, 1);
          refuse(address);
        }
      }
    } catch {
      // The check above is the first line; the one below still holds if this one could not run.
      logger.warn('The members a MongoDB server announced could not be checked');
    }
  });
  // The second line, for a member that reaches the driver another way than a heartbeat answer. The event comes
  // after the driver has begun connecting to the member, so a TCP connection may be opened and dropped here, but
  // closing the client cancels the handshake: nothing is sent to the member.
  client.on('serverOpening', ({ address }) => {
    if (refusesLiteralMember(address, guard)) refuse(address);
  });

  const notAllowed = () => new ProviderEndpointError('uri', 'the database announced a host that is not allowed on this deployment');
  let connected: MongoClient;
  try {
    connected = await client.connect();
  } catch (error) {
    throw refused ? notAllowed() : error;
  }
  if (refused) throw notAllowed();
  return connected;
}

/** A host the driver dials is a plain name or address: nothing a URL parser would read differently. */
const PLAIN_HOST = /^[a-z0-9._:-]+$/i;

async function assertHostAllowed(host: string, scope: ProviderEndpointScope): Promise<void> {
  if (!PLAIN_HOST.test(host)) {
    throw new ProviderEndpointError('uri', 'a host in the connection URI is not a plain host name or address');
  }
  await assertProviderUrlAllowed('uri', `https://${host.includes(':') ? `[${host}]` : host}`, scope);
}

/**
 * Sign-in methods whose credentials are the ones written in the URI. Every other method makes the driver sign in as
 * the machine the console runs on (a cloud role or workload identity, a Kerberos ticket, the client certificate the
 * server holds): an identity of the deployment, not of whoever typed the URI.
 */
const URI_CREDENTIAL_MECHANISMS: ReadonlySet<string> = new Set(['DEFAULT', 'SCRAM-SHA-1', 'SCRAM-SHA-256', 'PLAIN']);

/** What a person is told when a sign-in method is refused: the method (a fixed name of the driver, never part of the URI) and what to use instead. */
const SERVER_IDENTITY_REASON = 'uses the server\'s own identity and is available on self-hosted deployments only. Use a user name and password in the connection URI.';

/** The user name and password the URI itself holds, split the way the driver's connection string parser splits them. */
const URI_USERINFO = /^[^/]+:\/\/(?:([^:@]*)(?::([^@]*))?@)?/;

/**
 * The sign-in method of a URI must take its credentials from the URI: DEFAULT, SCRAM-SHA-1, SCRAM-SHA-256 and PLAIN
 * do, and MONGODB-AWS does when the URI holds both the access key and the secret. MONGODB-OIDC, GSSAPI, MONGODB-X509,
 * and the `ENVIRONMENT` and `TOKEN_RESOURCE` properties make the driver use the identity of the server instead.
 *
 * MONGODB-AWS is judged on the text of the URI, not on the credentials the driver built from it: the driver fills a
 * missing access key or secret in from the AWS variables of its own process.
 */
function assertCredentialsFromUri(uri: string, options: MongoClient['options']): void {
  const credentials = options.credentials;
  if (!credentials) return;
  const refuse = (subject: string) => new ProviderSettingsError('uri', `${subject} ${SERVER_IDENTITY_REASON}`);

  const mechanism: string = credentials.mechanism;
  if (mechanism === 'MONGODB-AWS') {
    const [, accessKey, secret] = URI_USERINFO.exec(uri) ?? [];
    if (!accessKey || !secret) {
      throw new ProviderSettingsError(
        'uri',
        'Authentication method MONGODB-AWS needs the access key and the secret in the connection URI: without them it uses the server\'s own identity, which is available on self-hosted deployments only.',
      );
    }
  } else if (!URI_CREDENTIAL_MECHANISMS.has(mechanism)) {
    throw refuse(`Authentication method ${mechanism}`);
  }

  // These name where the server's own identity is read from, whatever the method
  const { ENVIRONMENT, TOKEN_RESOURCE } = credentials.mechanismProperties;
  if (ENVIRONMENT !== undefined) throw refuse('The authentication property ENVIRONMENT');
  if (TOKEN_RESOURCE !== undefined) throw refuse('The authentication property TOKEN_RESOURCE');
}

/**
 * A connection URI someone typed in is held to the same network policy as a storage endpoint: every host the
 * driver would dial (the seed list, a proxy) is vetted, and a form the policy cannot check - a local socket - is
 * refused while private targets are blocked. A `mongodb+srv` URI is vetted through its SRV record: the record the
 * driver will resolve (its parsed host and service name) is resolved here and every host in it is vetted. The
 * driver's own parser reads the URI, so the hosts vetted are the hosts dialled; creating a client connects to
 * nothing. A private host passes only inside a network opened for `tenantId`.
 *
 * Certificate files named in the URI (the CA bundle, the client certificate and key, the revocation list) are read from
 * the server's disk, which only a self-hosted install offers. Where the deployment blocks private targets (SaaS, or a
 * self-hosted install that turns the block on) the sign-in method must take its credentials from the URI (see
 * `assertCredentialsFromUri`). Turning certificate verification off with the URI options (`tlsInsecure`,
 * `tlsAllowInvalidCertificates`, `tlsAllowInvalidHostnames`) is the provider's own choice on every deployment, as it is
 * for the storage endpoints; the hosts it dials are held to the network policy either way.
 * An error from the driver's parser is not passed on: it can quote part of the URI, and the URI holds a password.
 */
export async function assertMongoUriAllowed(uri: string, isOnPrem: boolean, tenantId: string | undefined): Promise<void> {
  let options: MongoClient['options'];
  try {
    options = new MongoClient(uri).options;
  } catch {
    throw new ProviderSettingsError('uri', 'Connection URI is not a valid MongoDB connection string.');
  }

  if (!isOnPrem && (options.tlsCAFile || options.tlsCertificateKeyFile || options.tlsCRLFile)) {
    throw new ProviderSettingsError('uri', 'Certificate files (tlsCAFile, tlsCertificateKeyFile, tlsCRLFile) in the connection URI are only available on self-hosted deployments.');
  }
  const scope = { tenantId };
  const refuseUnvettable = refusesUnvettableEndpoints(scope);
  if (!isOnPrem || refuseUnvettable) assertCredentialsFromUri(uri, options);
  if (options.srvHost) await assertSrvTargetsAllowed('uri', options.srvHost, scope, options.srvServiceName);
  for (const address of options.hosts) {
    if (address.socketPath) {
      if (refuseUnvettable) throw new ProviderEndpointError('uri', 'a local socket is not available on this deployment');
      continue;
    }
    await assertHostAllowed(address.host ?? '', scope);
  }
  if (options.proxyHost) await assertHostAllowed(options.proxyHost, scope);
}

/** The save and "Test connection" check of a driver's `uri` credential: text, and allowed. An empty one is the driver's to judge. */
export async function validateMongoUriCredential(raw: unknown, isOnPrem: boolean, tenantId: string | undefined): Promise<void> {
  if (raw !== undefined && raw !== null && typeof raw !== 'string') {
    throw new ProviderSettingsError('uri', 'Connection URI must be text.');
  }
  if (raw?.trim()) await assertMongoUriAllowed(raw.trim(), isOnPrem, tenantId);
}
