# Product

<!-- impeccable:product-schema 1 -->

Rozsah: webové UI ReMail Engine (`engine/web/`). Testovací nástroj (`src/`, `public/`) je diagnostika, ne produkt,
a tento záznam se na něj nevztahuje.

## Platform

web

## Users

- **Teď:** jediný čtenář – autor projektu, dogfooding nad čtyřmi vlastními Gmail schránkami (pracovní i soukromé
  dohromady, bez dělení na práci a soukromí). Otevírá vydání (07:00 a 15:00 Europe/Prague, případně ad hoc),
  aby rychle věděl, co nesmí přehlédnout, co se změnilo a co stojí za přečtení nebo prozkoumání.
- **Později:** další uživatelé. Rozhodnutí o produktu mají s nimi počítat (žádné zadrátování na jednoho člověka
  v textech a toku), ale onboarding, účty ani více uživatelů zatím neexistují a nemají se předjímat.

## Product Purpose

ReMail je osobní redaktor příchozí pošty. Místo seznamu e-mailů vytváří redakční vydání: sdělení, události, souvislosti
a objevy, které e-maily nesou. Vydání odpovídá na čtyři otázky v pevném pořadí rubrik: Co se stalo a měl bych o tom
vědět? Co ode mě někdo potřebuje? Co by mě mohlo zajímat? Co dalšího přišlo?

Úspěch = po otevření uživatel rychle ví, co nesmí přehlédnout, co se od posledně změnilo a co stojí za pozornost
(i nečekaně), aniž by preventivně otevíral desítky e-mailů, ztratil přístup k originálům nebo musel přijmout úsudek
systému za vlastní. Měřítkem je informovanost, orientace, důvěra a objevování, ne produktivita ani prázdný inbox.

## Positioning

E-mail je prostředek doručení, ne jednotka přehledu. Jednotkou vydání je sdělení: jedno sdělení může vycházet z více
zpráv a jedna zpráva (např. newsletter) může přispět k více sdělením. Jednání, stav věcí a objevování jsou rovnocenné
druhy hodnoty; objevování není zbytek po důležitých věcech. Redaktor je aktivní ve výběru, ale transparentní
a korigovatelný – ke každému tvrzení vede cesta k originálu.

ReMail záměrně není poštovní klient, task manager, Inbox Zero, filtr podle štítků ani autonomní asistent.

## Operating Context

- Dva rytmy: **reflexní** (autentizační zprávy – OTP, magic linky – dostupné okamžitě přes Jev, nezávisle na vydání)
  a **redakční** (vydání se sestavuje z redakční delty; ad hoc vydání tlačítkem, žádná regenerace stejného vydání).
- Vydání jsou v UI dostupná 72 hodin od publikace a pak zmizí; nejde o archiv.
- Čtení probíhá na desktopu i na mobilu; obojí je plnohodnotná situace.
- Na kliknutí nad položkou: zdrojové zprávy a originál, „Zjisti víc“ (rešerše), „Vysvětli“ (pojmy, vlastní otázka),
  „Vyřízeno“ (odebere zdrojům štítek INBOX, vratné), „Uložit na později“, zpětná vazba (Chybí, Podhodnoceno,
  Nadhodnoceno, Faktická chyba) s komentářem, odhlášení newsletteru z dialogu „Nadhodnoceno“, kalibrace redakční politiky
  se schválením čtenářem.
- Stav enginu je vidět: počet redakčně nezpracovaných zpráv, synchronizace, probíhající redakce, chyby a neúplnost.

## Capabilities and Constraints

- Engine běží jen na localhostu (loopback, přísná CSP `default-src 'self'`, žádné externí zdroje ani fonty, žádné
  inline styly ani skripty). **Otevřené:** jak se k vydání dostane mobil, když server přijímá jen loopback – zatím
  nerozhodnuto, nepředjímat.
- Obsah pošty je nedůvěryhodný vstup: vykresluje se jen jako React text, nikdy jako HTML, bez vzdálených obrázků.
  Odkazy se otevírají až na kliknutí po ověření proti originálu.
- Stack je daný: React 19, Vite, Tailwind 4, shadcn/ui (Radix) v `engine/web/`, build obsluhuje engine.
- Žádná AI akce bez výslovného kliknutí mimo plánovanou redakci; rozpočty modelů mají tvrdé stropy a jejich
  vyčerpání se v UI projevuje odložením placených operací.
- Terminologie: vydání, uzávěrka, rubrika, položka/sdělení, zdrojová zpráva, redakční delta, Jev, Vyřízeno,
  Uloženo na později, Zjisti víc, Vysvětli, kalibrace redakce.

## Brand Commitments

- Název **ReMail**. Veškeré UI česky s úplnou diakritikou; přirozená, věcná redakční čeština.
- Paradigma **redakční titulní stránky** (masthead, rubriky, anotace), ne seznam e-mailů ani administrační dashboard.
- K3/4 (tokeny v `engine/web/src/index.css`) je **současný výchozí bod, ne závazná identita**; budoucí redesign je
  přípustný, ale musí zachovat paradigma titulní stránky.
- Neschovávat nejistotu: předběžný nebo nejistý závěr se tak i prezentuje; tvrzení odesílatele není fakt.

## Evidence on Hand

- Produktové dokumenty: `.devdoc/ReMail_podstata_sluzby_a_vize.md`, `.devdoc/ReMail_produktove_zadani_v1_4.md`,
  `.devdoc/ReMail_Engine_0.1_zadani_rev2.md` (§7 UI), architektura `.devdoc/ReMail_Engine_0.1_architektura.md`.
- Vizuální reference: K3/4 (převzetí `.devdoc/ReMail_Engine_0.1_prevzeti_ui_bootstrap.md`), prototyp
  `.devdoc/ReMail_UX_prototyp_v5.html`; odchylky od K3/4 v `engine/web/README.md`.
- Mock data pro offline vývoj UI: `engine/web/src/mocks/` (smyšlená, domény example.*).
- Neexistují: zákazníci, reference, metriky užití od jiných lidí, ceník. Nevymýšlet je.

## Product Principles

1. **Sdělení, ne e-mail.** UI organizuje význam; e-mail je dohledatelný zdroj, nikdy primární jednotka.
2. **Výběr nesmí skrývat nevratně.** Vše, co redaktor nevyzdvihl, zůstává dosažitelné (zdrojové zprávy, „nepoužito“).
3. **Nejdřív to, co nesmí zapadnout, pak to, co stojí za čtení** – bez nucení cokoli odbavit.
4. **Dohledatelnost a korekce u každé položky:** originál, zpětná vazba, kalibrace jen se souhlasem čtenáře.
5. **Objevování je rovnocenné povinnostem** a zaslouží si prostor k zaujetí, ne zbytkové místo.
