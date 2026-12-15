/**
 * The server the three Milvus drivers (generic, Zilliz Cloud, local) connect to, and the network policy for it (see
 * `vectorEndpoint`).
 *
 * The SDK talks gRPC, and a gRPC channel resolves its server's name itself, again after every lost connection. So the
 * check sits in the channel's resolver: it passes on the addresses the channel will dial, or an error when the policy
 * refuses one of them.
 */
import type { Channel, ChannelCredentials, ChannelOptions, experimental } from '@grpc/grpc-js';
import { guardRefusesAddress, privateNetworkBlockApplies, type OutboundGuardOptions } from '@/lib/security/outboundFetch';
import { ProviderEndpointError } from '@/lib/services/providers/providerEndpointGuard';
import { assertVectorUrlAllowed, blockingVectorGuard, type VectorEndpointOwner } from './vectorEndpoint';

type Grpc = typeof import('@grpc/grpc-js');

const GUARDED_SCHEME = 'cognipeer-guarded';
/** The channel option that carries the guard options to the resolver. */
const GUARD_OPTION = 'cognipeer.outbound_guard';

/** `host`, `host:port`, `[v6]` or `[v6]:port`: what the channel reads as one server, and nothing else. */
const SERVER = /^([a-z0-9._-]+|\[[0-9a-f:.]+\])(?::\d{1,5})?$/i;

/** The address without the scheme the SDK strips; the scheme only turns TLS on. */
function serverOf(address: string): string {
  return address.replace(/^https?:\/\//, '');
}

function hostOf(address: string): string | undefined {
  return SERVER.exec(serverOf(address))?.[1];
}

/** Vets the server in an address (`host:port`, optionally with `https://`). Throws `ProviderEndpointError` naming `field`. */
export async function assertMilvusAddressAllowed(field: string, address: string, owner: VectorEndpointOwner): Promise<void> {
  if (!address || !blockingVectorGuard(owner)) return;
  const host = hostOf(address);
  if (!host) throw new ProviderEndpointError(field, 'must be a host name or address with an optional port');
  await assertVectorUrlAllowed(field, `https://${host}`, owner);
}

let registered: Promise<Grpc> | undefined;

/** The gRPC module the SDK uses, with the guarded resolver registered in it. */
function grpcWithGuardedResolver(): Promise<Grpc> {
  registered ??= import(/* webpackIgnore: true */ '@grpc/grpc-js').then((module) => {
    const grpc = ((module as { default?: Grpc }).default ?? module) as Grpc;
    const { createResolver, registerResolver, splitHostPort, statusOrFromError } = grpc.experimental;

    class GuardedResolver implements experimental.Resolver {
      private readonly inner: experimental.Resolver;

      constructor(target: experimental.GrpcUri, listener: experimental.ResolverListener, options: ChannelOptions) {
        const guard = options[GUARD_OPTION] as OutboundGuardOptions | undefined;
        const host = splitHostPort(target.path)?.host ?? '';
        const refuses = (address: object): boolean => {
          if (!('host' in address) || typeof address.host !== 'string') return true; // a local socket
          return privateNetworkBlockApplies(host, guard) && guardRefusesAddress(address.host, guard, host);
        };
        // The channel's own DNS resolver does the work; a literal address comes out of it as it is.
        this.inner = createResolver({ scheme: 'dns', path: target.path }, (endpoints, attributes, serviceConfig, note) => {
          const refused = endpoints.ok && endpoints.value.some((endpoint) => endpoint.addresses.some(refuses));
          const result: typeof endpoints = refused
            ? statusOrFromError({ code: grpc.status.UNAVAILABLE, details: 'The server address is not allowed on this deployment' })
            : endpoints;
          return listener(result, attributes, serviceConfig, note);
        }, options);
      }

      updateResolution(): void {
        this.inner.updateResolution();
      }

      destroy(): void {
        this.inner.destroy();
      }

      /** The name requests and the TLS check use: the server as it was typed. */
      static getDefaultAuthority(target: experimental.GrpcUri): string {
        return target.path;
      }
    }

    registerResolver(GUARDED_SCHEME, GuardedResolver);
    return grpc;
  });
  return registered;
}

/** Zilliz Cloud's own domains, the only ones whose global cluster endpoints are asked for the cluster to connect to. */
const ZILLIZ_HOST = /\.(?:zillizcloud\.com|zilliz\.com\.cn)$/i;

/**
 * SDK options that make its channels follow the policy; none where the policy blocks nothing.
 *
 * Every channel the SDK opens comes through the factory, whatever address it was given. A global cluster endpoint is a
 * web request to the address, whose answer names the cluster: the SDK recognises one by a word anywhere in the address,
 * so that is left on for Zilliz Cloud's own hosts only. An HTTP proxy from the environment is not used, as for the
 * other guarded clients: behind one, the name would be resolved out of sight.
 */
export async function milvusTransportOptions(address: string, owner: VectorEndpointOwner): Promise<Record<string, unknown>> {
  const guard = blockingVectorGuard(owner);
  if (!guard) return {};
  const grpc = await grpcWithGuardedResolver();
  return {
    ...(ZILLIZ_HOST.test(hostOf(address) ?? '') ? {} : { isGlobal: false }),
    channelOptions: {
      [GUARD_OPTION]: guard.options,
      'grpc.enable_http_proxy': 0,
      channelFactoryOverride: (target: string, credentials: ChannelCredentials, options: ChannelOptions): Channel =>
        new grpc.Channel(`${GUARDED_SCHEME}:///${target}`, credentials, options),
    },
  };
}
