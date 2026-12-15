/**
 * A TCP socket that applies the private-network policy when it connects, for a client library that takes a socket and
 * calls `connect(port, host)` on it (the PostgreSQL driver).
 *
 * The check sits where the connection is opened, so it holds whatever the library read the host from: a field, a
 * connection string, its options or a default.
 */
import { isIP, Socket } from 'node:net';
import {
  createGuardedLookup,
  guardRefusesAddress,
  OutboundPrivateTargetError,
  privateNetworkBlockApplies,
  type OutboundGuardOptions,
} from '@/lib/security/outboundFetch';

class GuardedSocket extends Socket {
  constructor(private readonly guard: OutboundGuardOptions | undefined) {
    super();
  }

  // Node's own signature has six overloads; the library uses `(port, host)` and `(path)`. Anything else is refused.
  override connect(...args: unknown[]): this {
    const port = typeof args[0] === 'string' && /^\d+$/.test(args[0]) ? Number(args[0]) : args[0];
    const host = args[1] === undefined || args[1] === null || args[1] === '' ? 'localhost' : args[1];
    if (typeof port !== 'number' || typeof host !== 'string') return this.refuse('local socket');
    // A name is checked by the lookup; a literal address never reaches it.
    if (isIP(host) && privateNetworkBlockApplies(host, this.guard) && guardRefusesAddress(host, this.guard)) {
      return this.refuse(host);
    }
    return super.connect({ port, host, lookup: createGuardedLookup(this.guard) });
  }

  /** Fails like a connection that could not be opened: after the call, so the caller's listeners are in place. */
  private refuse(target: string): this {
    process.nextTick(() => this.destroy(new OutboundPrivateTargetError(target)));
    return this;
  }
}

/** A socket whose `connect` refuses a target the policy in `guard` blocks. Use it only where that policy is in force. */
export function createGuardedSocket(guard: OutboundGuardOptions | undefined): Socket {
  return new GuardedSocket(guard);
}
