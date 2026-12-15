'use client';

import { createContext, useContext, type ComponentProps, type ReactNode } from 'react';
import { TypographyStylesProvider } from '@mantine/core';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { MARKDOWN_LINK_COMPONENTS, MarkdownLink, NEW_TAB_LINK_PROPS } from '@/components/common/ui/ExternalLinks';
import classes from './AgentMarkdown.module.css';

/**
 * Where a relative address is resolved against when checking it. It is a reserved name that resolves nowhere, so
 * an address that points at it can never reach a real host.
 */
const PAGE_ORIGIN_PROBE = 'http://this-page.invalid';

/**
 * Whether the browser may load this image address on its own: it belongs to this app (a relative address, such as the
 * platform's file and asset routes, or an absolute one on `ownOrigin`, the page's own origin where it is known).
 * Anything else, a remote address, is not loaded by itself (OWASP MCP06/MCP10): an answer can carry text a tool or a
 * document supplied, and an image loads without a click, so a remote address could carry parts of the conversation
 * out with the request. The address is resolved the way a browser does, so `//host/x`, `/\host/x` and the like are
 * remote too.
 */
export function isOwnImageSource(src: string, ownOrigin?: string): boolean {
    let resolved: URL;
    try {
        resolved = new URL(src, PAGE_ORIGIN_PROBE);
    } catch {
        return false;
    }
    if (resolved.origin === PAGE_ORIGIN_PROBE) return true;
    return ownOrigin !== undefined && resolved.origin === ownOrigin;
}

/** Whether the image being drawn sits inside a link: its stand-in must not be a link of its own then. */
const InsideLink = createContext(false);

type MarkdownImageProps = ComponentProps<'img'> & { node?: unknown };

/**
 * The `img` renderer: an image of this app is drawn as before; a remote one is not loaded and shows as a link to its
 * address (opened in a new tab, on the reader's click) named by its description, or as plain text inside a link.
 */
export function MarkdownImage({ src, alt, title, ...image }: MarkdownImageProps) {
    const insideLink = useContext(InsideLink);
    if (typeof src !== 'string' || src === '') return null;
    // react-markdown also passes its syntax-tree `node`, which is not an HTML attribute.
    const rest = { ...image };
    delete rest.node;
    const ownOrigin = typeof window === 'undefined' ? undefined : window.location.origin;
    if (isOwnImageSource(src, ownOrigin)) {
        // A plain <img>: the address is a route of this app, which next/image has nothing to optimise.
        // eslint-disable-next-line @next/next/no-img-element
        return <img {...rest} src={src} alt={alt ?? ''} title={title} />;
    }
    const label = alt?.trim() || src;
    if (insideLink) return <span title={src}>{label}</span>;
    return <a href={src} title={src} {...NEW_TAB_LINK_PROPS}>{label}</a>;
}

/** The `a` renderer of the message links, telling the images inside it that they are in a link. */
function MarkdownLinkWithImages(props: ComponentProps<typeof MarkdownLink>) {
    return (
        <InsideLink.Provider value>
            <MarkdownLink {...props} />
        </InsideLink.Provider>
    );
}

/**
 * For a renderer of its own for links (`a`): the images it draws inside a link are told so, which makes the stand-in of
 * a remote image plain text there (a link inside a link is not valid).
 */
export function MarkdownImageLinkScope({ children }: { children: ReactNode }) {
    return <InsideLink.Provider value>{children}</InsideLink.Provider>;
}

const COMPONENTS = { ...MARKDOWN_LINK_COMPONENTS, a: MarkdownLinkWithImages, img: MarkdownImage };

/**
 * The react-markdown components that load an image only from this app (a remote one shows as a link) and open every
 * link in a new tab. For text a model or a document supplied that is drawn outside the agent transcript (a guide, a
 * written report): pass them as `components` of ReactMarkdown.
 */
export const AGENT_MARKDOWN_COMPONENTS = COMPONENTS;

/**
 * Wrapped so headings, lists and tables in an answer actually look like
 * headings, lists and tables — a bare ReactMarkdown emits real h2/ul/table
 * elements that nothing was styling, so a structured report rendered as one
 * undifferentiated block of text.
 *
 * Shared by the session transcript and the compare drawer so an answer reads
 * the same in both places. Its links open in a new tab. Its images load only
 * from this app; a remote image shows as a link instead.
 */
export default function AgentMarkdown({ text }: { text: string }) {
    return (
        <TypographyStylesProvider className={classes.markdownBody}>
            <ReactMarkdown remarkPlugins={[remarkGfm]} components={COMPONENTS}>{text}</ReactMarkdown>
        </TypographyStylesProvider>
    );
}
