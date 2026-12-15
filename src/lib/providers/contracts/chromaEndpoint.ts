/** The server the self-hosted Chroma drivers connect to. The network policy for it is in `vectorEndpoint`. */
import { endpointText } from './vectorEndpoint';

export interface ChromaServerSettings {
  baseUrl?: string;
  host?: string;
  port?: number;
  scheme?: string;
}

/** The URL the client is given, defaults included, and the setting that names its host. */
export function chromaServer(settings: ChromaServerSettings | undefined): { field: 'baseUrl' | 'host'; url: string } {
  const baseUrl = endpointText(settings?.baseUrl);
  if (baseUrl) return { field: 'baseUrl', url: baseUrl };
  const host = endpointText(settings?.host) || 'localhost';
  return { field: 'host', url: `${settings?.scheme || 'http'}://${host}:${settings?.port ?? 8000}` };
}
