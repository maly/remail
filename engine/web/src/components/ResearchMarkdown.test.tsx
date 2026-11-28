import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { ResearchMarkdown } from './ResearchMarkdown';

afterEach(cleanup);

describe('ResearchMarkdown', () => {
  it('formats the agent Markdown: bold, lists, inline code and GFM tables', () => {
    const { container } = render(<ResearchMarkdown text={
      'Úvod s **tučným** a `kódem`.\n\n- první\n- druhý\n\n| Model | Cena |\n|---|---|\n| A | 1 USD |'} />);
    expect(container.querySelector('strong')?.textContent).toBe('tučným');
    expect(container.querySelector('code')?.textContent).toBe('kódem');
    expect(container.querySelectorAll('li')).toHaveLength(2);
    expect(container.querySelector('table td')?.textContent).toBe('A');
    expect(container.textContent).not.toContain('**');
  });

  it('never renders raw HTML, images or unsafe links from the untrusted text', () => {
    const { container } = render(<ResearchMarkdown text={
      'A <b>bold</b> <img src=x onerror=alert(1)> ![obr](https://tracker.example/p.png)\n\n' +
      '[zlé](javascript:alert(1)) a [dobré](https://example.com/a)'} />);
    expect(container.querySelector('b')).toBeNull();
    expect(container.querySelector('img')).toBeNull();
    const links = [...container.querySelectorAll('a')];
    expect(links.map((a) => a.getAttribute('href'))).toEqual(['https://example.com/a']);
    expect(links[0].getAttribute('rel')).toContain('noopener');
    expect(links[0].getAttribute('target')).toBe('_blank');
    expect(container.textContent).toContain('zlé');
  });
});
