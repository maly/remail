---
name: ReMail
description: Redakční titulní stránka osobní pošty – vydání a redakční nástroje na jednom stole.
colors:
  ultramarine: "#2341c9"
  ultramarine-deep: "#1a2f96"
  blue-wash: "#e9edfb"
  vermilion-alert: "#c8321b"
  press-ink: "#10131a"
  detail-graphite: "#2b303b"
  margin-grey: "#5d6577"
  rule-grey: "#dde1ea"
  sheet-white: "#ffffff"
  sunk-grey: "#f3f5f9"
  highlighter: "#fff1a8"
typography:
  display:
    fontFamily: "Georgia, \"Times New Roman\", serif"
    fontSize: "40px"
    fontWeight: 400
    lineHeight: 1.1
    letterSpacing: "-1.2px"
  headline:
    fontFamily: "system-ui, -apple-system, \"Segoe UI\", sans-serif"
    fontSize: "20px"
    fontWeight: 700
    lineHeight: 1.3
    letterSpacing: "-0.4px"
  title:
    fontFamily: "Georgia, \"Times New Roman\", serif"
    fontSize: "21px"
    fontWeight: 400
    lineHeight: 1.25
  body:
    fontFamily: "system-ui, -apple-system, \"Segoe UI\", sans-serif"
    fontSize: "15px"
    fontWeight: 400
    lineHeight: 1.55
  label:
    fontFamily: "system-ui, -apple-system, \"Segoe UI\", sans-serif"
    fontSize: "10px"
    fontWeight: 650
    letterSpacing: "1.6px"
  meta:
    fontFamily: "system-ui, -apple-system, \"Segoe UI\", sans-serif"
    fontSize: "12px"
    fontWeight: 400
  code:
    fontFamily: "ui-monospace, Consolas, monospace"
    fontSize: "13px"
    lineHeight: 1.5
rounded:
  sm: "3px"
  md: "5px"
  lg: "8px"
spacing:
  xs: "6px"
  sm: "10px"
  md: "14px"
  lg: "22px"
  xl: "34px"
components:
  button-primary:
    backgroundColor: "{colors.ultramarine}"
    textColor: "{colors.sheet-white}"
    rounded: "{rounded.md}"
    padding: "7px 13px"
  button-primary-hover:
    backgroundColor: "{colors.ultramarine-deep}"
  button-secondary:
    backgroundColor: "{colors.sheet-white}"
    textColor: "{colors.press-ink}"
    rounded: "{rounded.md}"
    padding: "6px 12px"
  button-danger:
    backgroundColor: "{colors.vermilion-alert}"
    textColor: "{colors.sheet-white}"
    rounded: "{rounded.md}"
    padding: "7px 13px"
  item-action:
    backgroundColor: "{colors.sheet-white}"
    textColor: "{colors.ultramarine}"
    rounded: "{rounded.sm}"
    padding: "1px 8px"
    typography: "{typography.meta}"
  chip-source:
    backgroundColor: "{colors.sheet-white}"
    textColor: "{colors.ultramarine}"
    rounded: "{rounded.sm}"
    padding: "1px 6px"
  live-bar:
    backgroundColor: "{colors.blue-wash}"
    textColor: "{colors.press-ink}"
    padding: "11px 14px"
  input-text:
    backgroundColor: "{colors.sheet-white}"
    textColor: "{colors.press-ink}"
    rounded: "{rounded.md}"
    padding: "5px 8px"
---

# Design System: ReMail

Zdroj pravdy: `engine/web/src/index.css` (tokeny K3/4 a třídy kompozice) a `engine/web/src/components/ui/` (shadcn/ui
přebarvené přes tytéž proměnné). Hodnoty ve frontmatteru jsou světlé schéma; tmavé schéma je v sidecaru
`.impeccable/design.json` (`colorMeta.*.dark`).

## Overview

**Creative North Star: "Redakční stůl"**

ReMail je pracovní výtisk redaktora položený na stole. Uprostřed leží vydání: masthead, čtyři rubriky pod silnou
linkou, serifové titulky a hutný bezpatkový text. Kolem něj jsou nástroje, které z vydání dělají pracovní dokument –
zdroje, korekce, rešerše, vysvětlení, kalibrace. Nástroje jsou vidět a jsou na dosah, ale vydání vede: čtenář nejdřív čte,
teprve potom zasahuje.

Stránka je papírová a plochá. Struktura vzniká linkami a typografií, ne kartami a stíny. Barva nese stav, ne výzdobu:
jeden ultramarín pro odkazy, akce a „v pořádku“, jedna rumělková pro varování a chyby. Hustota je novinová – úzké mezery mezi
řádky metadat, velkorysé mezery mezi rubrikami.

Současná podoba vychází z referenčního vydání K3/4 a je výchozím bodem, ne zakonzervovanou identitou (viz PRODUCT.md).
Redesign je přípustný, pokud zachová paradigma titulní stránky.

**Key Characteristics:**
- Bílý list jako plocha i ovládání, zapuštěná šedá (`--sunk`) jen pro vnořené bloky.
- Serif pro to, co se čte jako zpráva (titulek vydání, titulky položek, nadpisy dialogů); sans pro vše ostatní.
- Linky jako hlavní stavební prvek: 2px inkoust pod mastheadem, 1px inkoust pod rubrikou, 1px šedá mezi položkami.
- Levý barevný pruh 3px jako univerzální značka stavu (modrá = informace/živé, rumělková = varování, šedá = neutrální).
- Jediný akcent; žádné gradienty, ikonové sady ani ilustrace.

## Colors

**Modrotisk** (pokyn uživatele 29. 11. 2026, nahrazuje původní šedomodrý papír se modrým akcentem, který působil jako
generická „AI béžová“): čistě bílý list, modročerný inkoust, jediný sytý ultramarín pro interakci a jedna rumělková výstraha.
Chladné a ostré jako tištěný deník, žádný teplý podtón.

### Primary
- **Ultramarín** (#2341c9): odkazy, aktivní záložka, primární tlačítko („Vydat teď“), tečka synchronizované schránky,
  horní pruh autentizační karty, hotové fáze buildu, kurzor a výběr textu. Hover primárního tlačítka **Hluboký ultramarín** (#1a2f96).
- **Modrý nádech** (#e9edfb): tónová plocha pro „živé“ a vybrané – pruh stavu, zvýraznění položky po skoku
  (`flash`), zvolené tlačítko zpětné vazby, aktuální vydání v navigaci, otázka rešerše, blok vysvětlení.

### Secondary
- **Rumělková výstraha** (#c8321b): neúplné vydání, vypršelá autorizace, selhaná rešerše, smazání (`primary.danger`),
  odebraný text v diffu kalibrace. Nikdy dekorativně.

### Neutral
- **Modročerný inkoust** (#10131a): text, silné linky mastheadu a rubrik.
- **Grafit detailu** (#2b303b): rozbalený detail položky a text vysvětlení – o stupeň tišší než hlavní text.
- **Šedá okraje** (#5d6577): metadata, eyebrow, neaktivní záložky, popisky, „nepoužito“.
- **Šedá linka** (#dde1ea): linky mezi položkami, rámečky ovládání, výchozí levý pruh.
- **Bílý list** (#ffffff, `--paper` i `--white`): pozadí stránky i plochy ovládání – tlačítka, čipy, karty, panel, dialog.
- **Zapuštěná šedá** (#f3f5f9, `--sunk`): vnořené bloky uvnitř listu (`panel-pre`, stav vyřízení, diff, rozhodnuté karty).
- **Zvýrazňovač** (#fff1a8): jen `<mark>` citovaného úseku ve zdrojové zprávě.

Tmavé schéma: papír #0d1017, plochy #151a24, zapuštěné #0f131b, text #e6e9f0, šedá #8e97a8, linka #2a3140,
akcent #8ea2ff (hover #b3c0ff), nádech #1b2340, výstraha #ff8a6b, zvýrazňovač #4a4216.

### Named Rules
**The Status-Only Color Rule.** Barva smí nést jen stav nebo interaktivitu. Modrá = odkaz, akce, v pořádku, vybrané;
rumělková = problém. Nový prvek, který potřebuje „trochu barvy“ bez významu, ji nedostane.

**The Left Rule.** Stav bloku se ohlašuje levým pruhem 3px (`.live`, `.notice`, `.boot`, `.explain-block`, `.pol-card`,
`.done-state`, toast). Nový stavový blok použije tentýž pruh, ne ikonu ani barevné pozadí přes celou plochu.

**The Two Schemes Rule.** Každý barevný token má tmavý protějšek (`prefers-color-scheme: dark`); míchané odstíny se
tvoří přes `color-mix()` z tokenů, aby fungovaly v obou schématech. Žádná pevná barva mimo tokeny.

## Typography

**Display Font:** Georgia (s „Times New Roman“, serif)
**Body Font:** system-ui (s -apple-system, „Segoe UI“, sans-serif)
**Label/Mono Font:** ui-monospace (s Consolas, monospace)

**Character:** Novinová dvojice: klasický serif pro to, co je zpráva, neutrální systémový sans pro práci kolem ní.
Žádné externí fonty – CSP enginu je nepovoluje.

### Hierarchy
- **Brand** (760, 24px, letter-spacing −1.5px): logotyp „Re“ tučně, „Mail“ 450 modře. Jen v mastheadu.
- **Display** (serif 400, 40px / 1.1, −1.2px; na mobilu 32px): titulek vydání („Sobota 28. listopadu · ranní vydání“).
- **Headline** (sans 700, 20px, −0.4px): název rubriky nad linkou z inkoustu; také titulek nastavení.
- **Title** (serif 400, 21px / 1.25): titulek položky, nadpis dialogu, panelu inicializace; 20px v kartě kalibrace;
  26px v prázdném stavu.
- **Body** (sans 400, 15px / 1.55): text položky (`pre-wrap`), max. šířka daná sloupcem 1080px; rešerše a vysvětlení 13–14px.
- **Label** (sans 650, 10px, 1.6px, VERZÁLKY): eyebrow („RANNÍ VYDÁNÍ“). Nadpisy menších sekcí („PŘIHLÁŠENÍ A OVĚŘENÍ“)
  13px, 1.2px, verzálky, šedá okraje.
- **Meta** (sans 400, 11–13px, šedá okraje): uzávěrka, řádek zdrojů, časy, čísla položek.
- **Code** (mono 13px / 1.5): text zdrojové zprávy, profil a prompt; OTP kód 22px s prostrkáním 2px.

### Named Rules
**The Serif Means News Rule.** Serif patří jen obsahu, který se čte jako sdělení (titulek vydání, položky, dialogu).
Ovládání, metadata a nadpisy rubrik jsou vždy sans.

## Layout

Jeden sloupec max. 1080px, vycentrovaný, s okraji 28px nahoře, 20px po stranách a 80px dole. Pořadí shora: masthead
(brand + „Nastavení“, eyebrow, titulek, meta, upozornění na neúplnost, navigace vydání) → pruh stavu → autentizační
karty → záložky (Vydání / Všechny zprávy / Uloženo na později) → čtyři rubriky v pevném pořadí → sekce Vyřízeno.

Rytmus: rubriky od sebe 34px, položka 16px nahoře / 14px dole, oddělená linkou. Řádky metadat a akcí mají mezery
6px × 12px a zalamují se (`flex-wrap`). Zpětná vazba je na desktopu odsazená vpravo (`margin-left: auto`).

Responzivita (jediný zlom 640px): titulek 32px, zpětná vazba se zarovná vlevo pod akce, adresy schránek se smí
zalomit, autentizační karty se skládají pod sebe. Navigace vydání má šipky „← Starší“ / „Novější →“ v jednom řádku
a štítky vydání ve vodorovném pásu pod nimi, posunutém na aktuální vydání. Tlačítka pruhu stavu jdou přes celou šířku
(vedle sebe, když se vejdou; min. výška 40px). „Všechny zprávy“ se z tabulky mění na bloky oddělené linkou
(ref + čas + „Chybí“, předmět, „Citováno v“); sloupec odesílatele odpadá. Stránka se nikdy neposouvá do strany.
Panel zdroje/rešerše je `min(720px, 100%)` zprava, dialog `min(520px, 100% − 2rem)`.

Dotyk (`pointer: coarse`): pole a textarea mají 16px (iOS Safari jinak přiblíží stránku), zavírací „×“ panelu a dialogu
má neviditelnou cílovou plochu rozšířenou o 12px. Akce položek se pro dotyk nemění (The Quiet Tools Rule).

**The Reading Column Rule.** Vydání je vždy jeden sloupec; postranní panely a druhé sloupce se otevírají jen jako vrstva
(sheet) nad stránkou, nikdy trvale vedle textu.

## Elevation & Depth

Stránka je plochá. Hloubka v obsahu vzniká linkami, tónovou plochou (modrý nádech, papír vs. bílý list) a levým pruhem.
Stín se dnes objevuje jen u vrstev nad stránkou. Jde o popis současného stavu, ne o zákaz – rozhodnutí je otevřené.

### Shadow Vocabulary
- **Panel** (`box-shadow: -8px 0 30px var(--shadow)`): vyjížděcí panel zdroje a rešerše zprava; overlay `black/10`.
- **Dialog** (`box-shadow: 0 8px 30px var(--shadow)`): modální dialog; overlay `black/25`.
- **Toast** (`box-shadow: 0 4px 18px var(--shadow)`): chyba uložení, „Vyřízeno“ s možností vrátit.

`--shadow` je `rgba(0,0,0,.08)` ve světlém a `rgba(0,0,0,.45)` v tmavém schématu.

## Shapes

Téměř ostré tvary. Čipy, akce položek a filtry 3px, tlačítka, pole a textarea 5px, větší plochy 8px (rezervováno).
Karty, panel, dialog a stavové bloky mají rohy ostré (0) – drží je linka a pruh, ne zaoblení. Kruh jen pro stavovou
tečku 7px a spinner. Rámečky 1px šedá linka; na hover přejdou do modré.

## Components

### Buttons
- **Shape:** mírně zaoblené (5px).
- **Primary:** modrá plocha, bílý text 650, padding 7px × 13px; hover hlubší zeleň; disabled opacity .55.
  Na obrazovce je jedno – ve vydání „Vydat teď“, v nastavení „Aplikovat přijaté“ (bez otevřených návrhů „Analyzovat
  zpětnou vazbu“). Akce na kartách („Přijmout“, „Upravit“) jsou sekundární.
- **Secondary:** bílý list, rámeček šedá linka, padding 6px × 12px; hover rámeček modrý.
- **Danger:** primární tvar v rumělkové (jen nevratné kroky kalibrace).
- **Link button:** modrý text 650 12–13px, hover podtržení (navigace vydání, „Znovu autorizovat“).
- **Focus:** všude `outline: 2px solid` modrá s odsazením 1–2px.

### Item actions (signature)
Řádek pod textem položky: „Zdroje:“ s čipy `#n`, číslo položky (kopíruje se klikem), odkazy z originálu,
„Zjisti víc“, „Vyřízeno“ a vpravo zpětná vazba (Podhodnoceno / Nadhodnoceno / Faktická chyba). Všechny akce jsou
drobné rámečkové štítky (12px, 3px, padding 1px × 7–8px) na bílém listu; aktivní stav = modrý nádech + modrý rámeček.
Nad řádkem je tichý řádek „Vysvětlit pojmy“ / „Zeptat se k položce…“ (tečkovaně podtržené odkazy). Na mobilu se řádek
zalamuje, štítky se nezvětšují.

**The Quiet Tools Rule.** Akce položky jsou tiché a podružné; tato podoba je potvrzená (28. 11. 2026) a nemá se
zvětšovat ani zvýrazňovat. Titulek a text položky vždy vedou.

### Chips
- **Zdroj (`#2`, `#5.2`):** bílý list, rámeček šedá linka, modrý text, 3px; hover modrý rámeček; otevře zdroj v panelu
  se zvýrazněným úsekem.
- **Badge kalibrace:** 11px 650 šedá; přijato/použito = modrý nádech + modrý rámeček; varování = rumělkový rámeček; zamítnuto =
  přeškrtnutí.

### Cards / Containers
- **Položka vydání:** není karta – blok mezi linkami, titulek serif, záložka „Uložit na později“ vpravo nahoře.
- **Autentizační karta:** bílý list, rámeček linka, horní pruh 3px modrý, 220–340px, kód monospace 22px. Kartou jsou jen
  čerstvé zprávy (do 15 min, se stářím „před N min“ modře); starší z posledních 24 h jsou sbalené do jednoho řádku.
- **Pruh stavu (`.live`), dva režimy:** ve zdravém stavu (všechny schránky v pořádku, nic neběží, rozpočet v cíli, žádná
  chyba) **tichý řádek** (`.live.quiet`): bez plochy a pruhu, jen linka dole – počet nezpracovaných, další vydání, rozbalení
  „N schránek v pořádku“ (schránky a rozpočet) a tlačítka. Jakmile je co hlásit nebo něco běží, **plný pruh**: modrý nádech,
  levý pruh modrý (rumělkový při problému), tečky schránek, fáze buildu jako segmenty 14 × 4px, vpravo „Synchronizovat
  teď“ a „Vydat teď“. Metadata na modrý nádechi jsou o stupeň tmavší než `--muted` (AA).
- **Vyřízeno v relaci:** na místě položky zůstane řádek (`role="status"`) „Vyřízeno: titulek · e-maily archivované
  v Gmailu“ s „Vrátit“ a fokus přejde sem. Jiné potvrzení (toast) není. Částečný výsledek se ukazuje pod titulkem položky
  a fokus přejde na „Dokončit archivaci“. Na mobilu má tichý řádek pruhu stavu tlačítka „Synchronizovat teď“ a „Vydat
  teď“ v rozbalení.
- **Upozornění (`.notice`):** bílý list, rámeček linka, levý pruh rumělkový (info = modrý).
- **Karta návrhu kalibrace:** bílý list, levý pruh linka → modrý po přijetí; rozhodnuté karty na zapuštěné šedé.
- **Vyřízené:** položka s opacity .62; sekce „Vyřízeno (N)“ jako ztlumený seznam titulků s rozbalením.

### Inputs / Fields
- **Style:** bílý list, rámeček šedá linka, 3–5px, padding 3–8px; textarea profilu/promptu v monospace 13px.
- **Focus:** modrý outline 2px.

### Navigation
- **Záložky:** text 600 šedá, aktivní inkoust s 2px modrou linkou dole; řádek s 1px linkou, mezery 22px.
- **Navigace vydání:** „← Starší“ / „Novější →“ jako link buttony, mezi nimi štítky vydání (aktuální = modrý nádech + modrý
  rámeček, neúplné s ⚠).
- **Nastavení:** jediný odkaz v mastheadu vpravo (modrý 650 13px).

### Source panel
Vyjížděcí list zprava (bílý list, levá linka, stín panelu): hlavička zprávy, text v monospace na zapuštěné šedé, citované úseky
zvýrazňovačem. Stejný list hostí rešerši (otázky, odpovědi v Markdownu, zdroje, navazující otázky).

## Do's and Don'ts

### Do:
- **Do** brát barvy jen z tokenů v `index.css` a nové odstíny míchat přes `color-mix()` z nich, aby fungovaly v obou schématech.
- **Do** oddělovat obsah linkami (2px / 1px inkoust, 1px šedá) a stav levým pruhem 3px.
- **Do** psát titulky zpráv serifem Georgia, vše ovládací sans.
- **Do** držet akce položek jako drobné rámečkové štítky 12px v řádku pod textem (The Quiet Tools Rule).
- **Do** dát každému interaktivnímu prvku viditelný `:focus-visible` (2px modrá).
- **Do** vracet fokus na prvek, který otevřel dialog nebo panel (`useReturnFocus` v `ui/`); nový překryv staví na `ui/` primitivech.
- **Do** pojmenovat vrácení vždy „Vrátit“ (přívlastek jen tam, kde je nutný: „Vrátit znovu“); „Zrušit přijetí“ návrhu je
  jiná akce. Technická ID verzí čtenáři ukazovat jako datum, ID jen v `title`.

### Don't:
- **Don't** používat externí fonty, obrázky ani ikonové knihovny – CSP enginu (`default-src 'self'`) je zablokuje.
- **Don't** vkládat inline `<style>` ani komponenty, které ho vkládají (např. overlay Radixu s `react-remove-scroll`).
- **Don't** obalovat položky vydání do karet se stínem; vydání je titulní stránka, ne dashboard.
- **Don't** dávat barvu bez stavového významu (The Status-Only Color Rule).
- **Don't** otevírat druhý trvalý sloupec vedle vydání; doplňky jsou vrstva nad stránkou.
