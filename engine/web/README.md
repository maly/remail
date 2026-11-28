# ReMail Engine 0.1 – webové UI (WP7)

Redakční titulní stránka podle K3/4 (architektura §13). Samostatný npm projekt, **není** workspace kořene.

## Příkazy (spouštět v `engine/web`)

```bash
npm ci                 # vlastní package-lock.json, přesné verze
npm run dev:mock       # http://127.0.0.1:5173 – mock API se syntetickými daty (src/mocks), simulovaný build přes SSE
MOCK_BOOTSTRAP=scanned npm run dev:mock   # ukáže panel inicializace
npm run dev            # proxy /api a /auth na engine (ENGINE_URL, výchozí http://127.0.0.1:3100)
npm run build          # tsc --noEmit + vite build → dist/ (statiku obsluhuje WP6 se SPA fallbackem)
npm run preview:mock   # build + preview s CSP hlavičkou enginu a mock API (kontrola CSP)
npm test               # vitest (jsdom)
```

Mock data jsou smyšlená (domény example.*), žádný text skutečné pošty.

## Kontrakt s WP5/WP6 (předpoklady klienta)

- REST přesně podle §12, chyby `{error, code}`; 410 = expirované vydání → přepnutí na nejnovější s upozorněním.
- SSE `/api/events`: klient přijme pojmenované události (`event: build`, data = payload) i nepojmenované `{type, data}`.
  Po každém znovupřipojení znovu načte `/api/status`, seznam vydání a autentizační zprávy.
- `SourceDetailDto.range`: UTF-16 rozsah v těle z `prepared.json`, kde každý odkazový segment zabírá délku tokenu `[URLn]`.
- `gmailUrl` se zobrazí jen jako `https://mail.google.com/…`; odkazy jen `http(s)` bez `user:pass@` (druhá linie za assemblerem).
- „Znovu autorizovat“ vede na `GET /auth/google`.

## Odchylky od K3/4

1. **Tmavý režim** (`prefers-color-scheme: dark`) – K3/4 ho nemá; na pokyn orchestrátora přidán jako vědomá odchylka
   (architektura §2 ho původně vylučovala). Světlé tokeny jsou doslova z K3/4.
2. Čtyři pevné rubriky v pořadí zadání §1; prázdná rubrika „Nic.“.
3. Zpětná vazba: místo 👍/👎/Víc/Míň (localStorage) typy §8 ukládané serverem s komentářem; „Chybí“ u zdrojové zprávy.
4. Doplňky bez předlohy v K3/4 (vizuálně z prototypu v5, stejná paleta): pruh stavu (`.live`), tlačítko „Vydat teď“
   (`.primary`), navigace mezi vydáními, autentizační zprávy, panel inicializace, upozornění na neúplnost.
5. Masthead: eyebrow a H1 z typu vydání a času publikace; meta „Uzávěrka … · N zpráv z M schránek“ (začátek okna engine nezná).
6. „Všechny zprávy“ navíc ukazuje vazbu na položky („Citováno v“) a „nepoužito“; úseky `#n.k` se v panelu zvýrazní.
7. Lint pravidlo proti `dangerouslySetInnerHTML` nahrazuje test `src/security.test.ts`.

## CSP

Engine posílá `default-src 'self'; img-src 'self' data:; …` (bez `'unsafe-inline'` pro styly). Build nemá inline skripty
ani styly, žádné externí fonty (Georgia/system-ui). Radix (shadcn) nastavuje styly přes CSSOM, což CSP povoluje.
Výjimka: `Dialog.Overlay`/`AlertDialog.Overlay` z Radixu obalují `react-remove-scroll`, který vkládá `<style>` a CSP ho
blokuje. Komponenty v `src/components/ui` proto používají vlastní overlay a zámek posouvání třídou (`useScrollLock`);
ověřeno v Chromiu nad `vite preview` s CSP enginu – žádné porušení.
