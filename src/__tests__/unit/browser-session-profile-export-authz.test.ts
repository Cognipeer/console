/**
 * Exporting a live session's cookies and storage needs write permission on the browser service (the level that
 * sets a browser's saved login), on both the dashboard and the token API; a read-only caller never reaches it.
 */
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';

import { browserApiPlugin } from '@/server/api/plugins/browser';
import { clientBrowserApiPlugin } from '@/server/api/plugins/client-browser';
import { readRouteAuthz } from '@/lib/iam/routeAuthz';

async function declared(plugin: typeof browserApiPlugin, url: string) {
  const app = Fastify({ logger: false });
  const found: Array<{ method: unknown; url: string; config?: unknown }> = [];
  app.addHook('onRoute', (route) => { found.push({ method: route.method, url: route.url, config: route.config }); });
  await app.register(plugin, { prefix: '/api' });
  await app.ready();
  await app.close();
  const route = found.find((r) => r.url === url);
  expect(route, url).toBeDefined();
  return route!.config;
}

describe('session profile export route declarations', () => {
  it('dashboard route asks for browser write', async () => {
    const config = await declared(browserApiPlugin, '/api/browser/sessions/:sessionKey/profile');
    expect(readRouteAuthz(config)).toMatchObject({ kind: 'service', service: 'browser', level: 'write' });
  });

  it('client route asks for browser write', async () => {
    const config = await declared(clientBrowserApiPlugin, '/api/client/v1/browser/sessions/:sessionKey/profile');
    expect(readRouteAuthz(config)).toMatchObject({ kind: 'service', service: 'browser', level: 'write' });
  });
});
