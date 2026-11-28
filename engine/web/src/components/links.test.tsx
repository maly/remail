import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LinkResolveDto, ViewItem } from '../../../src/types.ts';
import { Item } from './Edition';
import { LinkApiContext, type ResolveLinkFn } from './RichText';

// Korekce odkazů: a link of the HTML part has no stored target; the server verifies it against the original on a click.

const src = (n: number) => ({ ref: `#${n}`, n, k: null, account: 'prace@example.cz', gmailId: `g${n}`, receivedAt: 0,
  from: n === 1 ? 'Elecrow <news@elecrow.example>' : 'Jiný <x@example.cz>', subject: `Předmět ${n}`, gmailUrl: `https://mail.google.com/mail/#all/g${n}` });

const item = (o: Partial<ViewItem> = {}): ViewItem => ({
  id: 'zajimave.0', section: 'zajimave', title: [{ t: 'text', v: 'Elecrow: nový displej' }],
  summary: [{ t: 'text', v: 'Panel ' }, { t: 'link', ref: 'URL3', label: '', href: null, resolve: true }],
  detail: [], sources: [src(1)], links: [{ label: 'Prohlédnout produkt', ref: '[URL3]', href: null, n: 1, resolve: true }], ...o,
});

function show(resolve: ResolveLinkFn, it: ViewItem = item(), editionId: number | null = 8) {
  return render(
    <LinkApiContext.Provider value={resolve}>
      <Item item={it} editionId={editionId ?? undefined} onSource={() => {}} saved={false} onToggleSave={() => {}} />
    </LinkApiContext.Provider>,
  );
}

afterEach(cleanup);

describe('links of the HTML part', () => {
  it('nothing is resolved while rendering; a click asks the server and opens the verified target', async () => {
    const resolve = vi.fn<ResolveLinkFn>(async () => ({ ok: true, href: 'https://shop.example/p?x=1' }));
    const clicks: string[] = [];
    const orig = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function click(this: HTMLAnchorElement) { clicks.push(`${this.href}|${this.target}|${this.rel}`); };
    try {
      show(resolve);
      expect(resolve).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: 'Prohlédnout produkt' }));
      await waitFor(() => expect(screen.getByRole('link', { name: 'Prohlédnout produkt' }).getAttribute('href')).toBe('https://shop.example/p?x=1'));
      expect(resolve).toHaveBeenCalledWith(8, 'URL3', 'zajimave.0');
      expect(clicks).toEqual(['https://shop.example/p?x=1|_blank|noopener noreferrer nofollow']);
    } finally {
      HTMLAnchorElement.prototype.click = orig;
    }
  });

  it('a failed verification offers the original in Gmail; an unsafe target is never opened', async () => {
    const fail: LinkResolveDto = { ok: false, reason: 'mismatch', gmailUrl: 'https://mail.google.com/mail/?authuser=a#all/g1' };
    show(vi.fn<ResolveLinkFn>(async () => fail));
    fireEvent.click(screen.getByRole('button', { name: 'Prohlédnout produkt' }));
    expect((await screen.findByRole('link', { name: 'otevřít v Gmailu' })).getAttribute('href')).toBe(fail.gmailUrl);
    cleanup();
    show(vi.fn<ResolveLinkFn>(async () => ({ ok: true, href: 'javascript:alert(1)' })));
    fireEvent.click(screen.getByRole('button', { name: 'Prohlédnout produkt' }));
    expect(await screen.findByText(/odkaz se nepodařilo ověřit/)).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Prohlédnout produkt' })).toBeNull();
  });

  it('the item says which message a link comes from', () => {
    show(vi.fn<ResolveLinkFn>(), item({ sources: [src(1), src(2)] }));
    const wrap = screen.getByTitle('Odkaz ze zprávy #1: Elecrow <news@elecrow.example> · Předmět 1');
    expect(wrap.textContent).toBe('Prohlédnout produkt (#1)');
  });

  it('without an edition scope the link stays "in the original"', () => {
    show(vi.fn<ResolveLinkFn>(), item(), null);
    expect(screen.queryByRole('button', { name: 'Prohlédnout produkt' })).toBeNull();
    expect(screen.getByText('Prohlédnout produkt – odkaz jen v originálu')).toBeTruthy();
  });
});
