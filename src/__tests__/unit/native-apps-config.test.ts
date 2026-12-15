/**
 * `nativeApps` of the config: on by default, the Mac link defaults to the official download, unset means the
 * default and empty means hidden, anything that is not an http(s) address is dropped.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_NATIVE_MAC_DOWNLOAD_URL, getConfig, setConfigSource, type ConfigSource } from '@/lib/core/config';

const source = (env: Record<string, string>): ConfigSource => ({ name: 'test', get: (key) => env[key] });
const apps = (env: Record<string, string>) => {
  setConfigSource(source(env));
  return getConfig().nativeApps;
};

afterEach(() => setConfigSource(source({})));

describe('config.nativeApps', () => {
  it('defaults: on, the official Mac download, no iPhone link, no Cognipeer Tunnel link', () => {
    expect(apps({})).toEqual({
      enabled: true,
      macDownloadUrl: 'https://cognipeerappreleases.blob.core.windows.net/releases/macos/stable/Cognipeer.dmg',
      iosDownloadUrl: '',
      // Opened to chosen workspaces only: the product publishes no tunnel link unless one is configured.
      tunnelMacDownloadUrl: '',
      tunnelWindowsDownloadUrl: '',
    });
    expect(DEFAULT_NATIVE_MAC_DOWNLOAD_URL).toBe(apps({}).macDownloadUrl);
  });

  it('NATIVE_APPS_ENABLED=false turns it off; 1 and true are on', () => {
    expect(apps({ NATIVE_APPS_ENABLED: 'false' }).enabled).toBe(false);
    expect(apps({ NATIVE_APPS_ENABLED: 'true' }).enabled).toBe(true);
    expect(apps({ NATIVE_APPS_ENABLED: '' }).enabled).toBe(true);
  });

  it('an empty download URL means hide, an unset one means the default', () => {
    expect(apps({ NATIVE_APPS_MAC_DOWNLOAD_URL: '' }).macDownloadUrl).toBe('');
    expect(apps({ NATIVE_APPS_IOS_DOWNLOAD_URL: '' }).iosDownloadUrl).toBe('');
    expect(apps({ NATIVE_APPS_MAC_DOWNLOAD_URL: 'https://dl.example.com/Cognipeer.dmg' }).macDownloadUrl).toBe('https://dl.example.com/Cognipeer.dmg');
    expect(apps({ NATIVE_APPS_IOS_DOWNLOAD_URL: 'https://testflight.apple.com/join/abc' }).iosDownloadUrl).toBe('https://testflight.apple.com/join/abc');
    expect(apps({ NATIVE_APPS_MAC_DOWNLOAD_URL: 'http://intranet.local/app.dmg' }).macDownloadUrl).toBe('http://intranet.local/app.dmg');
    expect(apps({ NATIVE_APPS_TUNNEL_MAC_DOWNLOAD_URL: 'https://dl.example.com/CognipeerTunnel.dmg' }).tunnelMacDownloadUrl).toBe('https://dl.example.com/CognipeerTunnel.dmg');
    expect(apps({ NATIVE_APPS_TUNNEL_WINDOWS_DOWNLOAD_URL: 'https://dl.example.com/CognipeerTunnel.msi' }).tunnelWindowsDownloadUrl).toBe('https://dl.example.com/CognipeerTunnel.msi');
  });

  it('keeps only http(s) addresses', () => {
    for (const bad of ['javascript:alert(1)', 'ftp://x.example/a.dmg', 'file:///tmp/a.dmg', 'not a url', 'data:text/html,hi']) {
      expect(apps({ NATIVE_APPS_MAC_DOWNLOAD_URL: bad }).macDownloadUrl).toBe('');
      expect(apps({ NATIVE_APPS_IOS_DOWNLOAD_URL: bad }).iosDownloadUrl).toBe('');
      expect(apps({ NATIVE_APPS_TUNNEL_MAC_DOWNLOAD_URL: bad }).tunnelMacDownloadUrl).toBe('');
      expect(apps({ NATIVE_APPS_TUNNEL_WINDOWS_DOWNLOAD_URL: bad }).tunnelWindowsDownloadUrl).toBe('');
    }
  });
});
