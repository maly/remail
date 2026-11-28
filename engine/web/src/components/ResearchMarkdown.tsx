import Markdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { LINK_REL, safeHref } from '@/lib/safe';

// The agent's answer is Markdown (bold, lists, inline code, occasional GFM tables). react-markdown builds React
// elements from it, never an HTML string: raw HTML in the text is not rendered (no rehype-raw), so the output stays
// as safe as plain React text. The text is derived from untrusted web pages, hence: links only http(s) via safeHref
// and opened without referrer, no images (no external requests; the CSP would block them anyway).
const COMPONENTS: Components = {
  a: ({ href, children }) => {
    const h = safeHref(href);
    return h ? <a className="lnk" href={h} target="_blank" rel={LINK_REL} referrerPolicy="no-referrer">{children}</a> : <>{children}</>;
  },
  img: ({ alt }) => (alt ? <span>[{alt}]</span> : null),
  table: ({ children }) => <div className="research-table"><table>{children}</table></div>,
};

export function ResearchMarkdown({ text }: { text: string }) {
  return (
    <div className="research-md">
      <Markdown remarkPlugins={[remarkGfm]} skipHtml components={COMPONENTS}>{text}</Markdown>
    </div>
  );
}
