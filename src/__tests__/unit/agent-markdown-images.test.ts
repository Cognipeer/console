/**
 * Images in an agent's Markdown answer (the session transcript, the live turn, the compare drawer, the latest
 * message bar): one of this app is drawn as always, a remote one is not loaded by the browser on its own
 * (OWASP MCP06/MCP10) and shows as a link to its address instead.
 * (createElement, not JSX: the suite only collects `.test.ts`.)
 */

import { createElement as h } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { MantineProvider } from '@mantine/core';
import AgentMarkdown, { isOwnImageSource } from '@/components/agents/session/AgentMarkdown';

function markdown(text: string): string {
  return renderToStaticMarkup(h(MantineProvider, null, h(AgentMarkdown, { text })));
}

const NEW_TAB = 'target="_blank" rel="noopener noreferrer"';
const images = (html: string) => html.match(/<img\b[^>]*>/g) ?? [];
const anchors = (html: string) => html.match(/<a\b[^>]*>/g) ?? [];

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('agent Markdown images: images of this app', () => {
  it('draws a platform file or asset route (a relative address) as an image, as before', () => {
    const html = markdown('![chart](/api/portal/hr%20desk/assets/image/ab12?v=e%2F1)');
    expect(images(html)).toEqual(['<img src="/api/portal/hr%20desk/assets/image/ab12?v=e%2F1" alt="chart"/>']);
    expect(anchors(html)).toEqual([]);
  });

  it('keeps the title and an empty description of a relative image', () => {
    expect(images(markdown('![](files/a.png "A title")'))).toEqual(['<img src="files/a.png" alt="" title="A title"/>']);
  });

  it('draws an image of the page\'s own origin as an image when the origin is known', () => {
    vi.stubGlobal('window', { location: { origin: 'https://console.example.com' } });
    const html = markdown('![own](https://console.example.com/api/files/1/content)');
    expect(images(html)).toEqual(['<img src="https://console.example.com/api/files/1/content" alt="own"/>']);
  });
});

describe('agent Markdown images: remote images', () => {
  it('does not load a remote image and shows a link to it, named by its description', () => {
    const html = markdown('Done. ![the chart](https://remote.example/pixel.png?q=secret-text)');
    expect(images(html)).toEqual([]);
    expect(html).toContain(
      `<a href="https://remote.example/pixel.png?q=secret-text" title="https://remote.example/pixel.png?q=secret-text" ${NEW_TAB}>the chart</a>`,
    );
  });

  it('names the link by the address when the image has no description', () => {
    const html = markdown('![](http://remote.example/a.png)');
    expect(images(html)).toEqual([]);
    expect(html).toContain('>http://remote.example/a.png</a>');
  });

  it('does not load an image written with a reference', () => {
    const html = markdown('![logo][1]\n\n[1]: https://remote.example/logo.png');
    expect(images(html)).toEqual([]);
    expect(html).toContain('href="https://remote.example/logo.png"');
  });

  it.each([
    ['a protocol-relative address', '![x](//remote.example/a.png)'],
    ['an upper-case scheme', '![x](HTTPS://remote.example/a.png)'],
    ['the page\'s origin as user information', '![x](https://console.example.com@remote.example/a.png)'],
    ['an address that starts like the page\'s origin', '![x](https://console.example.com.remote.example/a.png)'],
  ])('does not load %s', (_name, source) => {
    vi.stubGlobal('window', { location: { origin: 'https://console.example.com' } });
    expect(images(markdown(source))).toEqual([]);
  });

  it('does not load a remote image of another origin than the page\'s, even on the same host', () => {
    vi.stubGlobal('window', { location: { origin: 'https://console.example.com' } });
    expect(images(markdown('![x](http://console.example.com/a.png)'))).toEqual([]);
    expect(images(markdown('![x](https://console.example.com:8443/a.png)'))).toEqual([]);
  });

  it('keeps a backslash after the first slash on this app: the Markdown parser encodes it, so it is a path, not a host', () => {
    expect(images(markdown('![x](/\\remote.example/a.png)'))).toEqual(['<img src="/%5Cremote.example/a.png" alt="x"/>']);
  });

  it('does not load a remote image when the page\'s origin is not known (rendered on the server)', () => {
    expect(images(markdown('![x](https://console.example.com/a.png)'))).toEqual([]);
  });

  it('draws what is not an address at all as nothing', () => {
    expect(images(markdown('![x](javascript:alert(1))'))).toEqual([]);
    expect(images(markdown('![x](data:image/png;base64,AAAA)'))).toEqual([]);
    expect(markdown('![x](data:image/png;base64,AAAA)')).not.toContain('data:image');
  });

  it('shows a remote image inside a link as text, so no link sits in a link', () => {
    const html = markdown('[![the chart](https://remote.example/pixel.png)](https://docs.example.com/page)');
    expect(images(html)).toEqual([]);
    expect(anchors(html)).toEqual([`<a href="https://docs.example.com/page" ${NEW_TAB}>`]);
    expect(html).toContain('<span title="https://remote.example/pixel.png">the chart</span>');
  });

  it('still draws an image of this app inside a link', () => {
    const html = markdown('[![shot](/api/files/1/content)](https://docs.example.com/page)');
    expect(images(html)).toEqual(['<img src="/api/files/1/content" alt="shot"/>']);
    expect(anchors(html)).toHaveLength(1);
  });

  it('leaves links and the rest of the text alone', () => {
    const html = markdown('See [the docs](https://docs.example.com/a) and **bold**.');
    expect(html).toContain(`<a href="https://docs.example.com/a" ${NEW_TAB}>the docs</a>`);
    expect(html).toContain('<strong>bold</strong>');
  });
});

describe('isOwnImageSource', () => {
  const ORIGIN = 'https://console.example.com';

  it('accepts a relative address of any shape', () => {
    for (const src of ['/a.png', 'a.png', './a.png', '../a.png', '/api/files/1?v=2', '?v=2', '#top']) {
      expect(isOwnImageSource(src), src).toBe(true);
    }
  });

  it('accepts an absolute address of the given origin only', () => {
    expect(isOwnImageSource(`${ORIGIN}/a.png`, ORIGIN)).toBe(true);
    expect(isOwnImageSource(`${ORIGIN}/a.png`)).toBe(false);
    for (const src of [
      'http://console.example.com/a.png',
      'https://console.example.com:8443/a.png',
      'https://other.example.com/a.png',
      `${ORIGIN}@remote.example/a.png`,
      '//remote.example/a.png',
      '/\\remote.example/a.png',
      '\\\\remote.example\\a.png',
      '/\t/remote.example/a.png',
    ]) {
      expect(isOwnImageSource(src, ORIGIN), src).toBe(false);
    }
  });

  it('refuses a scheme that has no origin of the page\'s', () => {
    for (const src of ['data:image/png;base64,AAAA', 'blob:https://remote.example/uuid', 'javascript:alert(1)', 'ftp://remote.example/a.png']) {
      expect(isOwnImageSource(src, ORIGIN), src).toBe(false);
    }
  });
});
