# AGENTS.md — ReMail Test 1 a 2, ReMail Engine 0.1

Instrukce pro AI agenty (Claude Code, Codex, …) v tomto repozitáři. `CLAUDE.md` je symlink na tento soubor.
Komunikace s uživatelem, README i dokumentace jsou česky, s úplnou diakritikou; kód, identifikátory a komentáře v kódu anglicky.

## Co to je

Samostatný **lokální testovací nástroj**, ne první verze ReMailu. Připojí několik Gmail schránek a nad jejich
příchozí poštou ověřuje deterministické maskování URL (`[URL]`). Výsledky slouží k rozhodnutí o dalších pravidlech
a později k experimentům s Jevem.

- Původní Test 1: zadání `.devdoc/ReMail_Test1_Gmail_a_maskovani.md`, report `.devdoc/ReMail_Test1_report.md`
  (1 účet, 1 172 zpráv, 7 051 URL, 0 chyb). Jeho režim „vzorek z Gmailu“ (`data/sample-vN.json`, texty
  čtené z Gmailu) byl **odstraněn**; platná pravidla výběru převzala cache.
- **Úprava Testu 1 – lokální cache zpráv** (aktuální stav): zadání `.devdoc/ReMail_Test1_cached.md`,
  report `.devdoc/ReMail_Test1_cache_report.md` (4 účty, 2 255 zpráv, 80 % se zásahem, 25 741 URL, 0 chyb).
  Krok 2 spočítá příchozí poštu za posledních N dní ve všech účtech, krok 3 stáhne nejvýš 5 000 globálně
  nejnovějších do `.cache/`. Zadání uvádí 45 dní; na pokyn uživatele (21. 11. 2026) je výchozí okno **90 dní**. Na pokyn uživatele (25. 11. 2026) lze kontrolu spustit i s oknem **48 hodin** (`hours: 48`). Testy maskování a Jevu čtou **výhradně z cache**.
- **Test 2 – Jev L0**: zadání `.devdoc/ReMail_Test2_Jev_L0_zadani.md`, dimenze `.devdoc/ReMail_L0_dimenzie.md`,
  report `.devdoc/ReMail_Test2_Jev_L0_report.md`. Detail zprávy umí jednu zprávu na kliknutí klasifikovat Jevem
  (pět dimenzí L0 v jednom požadavku `choice`) a zobrazit výsledek. Na pokyn uživatele (21. 11. 2026) navíc
  „Vyhodnotit zobrazené“ = zprávy zobrazené stránky přehledu (max. 100), a přehled ukazuje výsledky dimenzí.

- **ReMail Engine 0.1** (`engine/`, od 26. 11. 2026): osobní redaktor příchozí pošty – průběžná synchronizace všech
  schránek, dvě vydání denně (07:00 a 15:00 Europe/Prague) a ad hoc vydání, Jev, segmentace newsletterů, webové UI.
  Zadání `.devdoc/ReMail_Engine_0.1_zadani_rev2.md`, **autoritativní architektura** `.devdoc/ReMail_Engine_0.1_architektura.md`
  (převzetí `…_prevzeti_modely.md`, `…_prevzeti_ui_bootstrap.md`). Testovací nástroj zůstává beze změny vedle něj.
  **Korekce po vydání č. 1** (`.devdoc/ReMail_Engine_0.1_korekce_vydani1.md`): čekání na předzpracování před freeze
  (`work/preprocess.ts`, ≤ 120 s), prompt `editor.system.v3.md`, profil `profile-V4.md`, diagnostický `rebuild`.
  **Korekce odkazů** (`.devdoc/ReMail_Engine_0.1_korekce_odkazy.md`, report `…_korekce_odkazy_report.md`): odkazy
  z HTML části originálu (`text/links.ts`, `edition/links.ts`) čtené při buildu, v artefaktech jen HMAC cíle a sanitizovaný
  kontext, otevření až na kliknutí po ověření proti originálu (`POST /api/links/resolve`); prompt `editor.system.v4.md`.
- **Provoz enginu** (od 1. 12. 2026): běží na domácím serveru `home` (192.168.1.250) bez Dockeru jako služba systemd
  uživatele, přístup z LAN (`ENGINE_LAN_HOSTS`). Postup nasazení nové verze, zařízení serveru, OAuth a migrace dat:
  `.devdoc/ReMail_Engine_nasazeni_home.md`. Lokální instanci na desktopu nespouštět.
- **V0.2 „Zjisti víc“** (od 26. 11. 2026): zadání `.devdoc/ReMail_V0.2_Zjisti_vic_zadani.md`, experiment
  `experiments/zjisti-vic/` (report `.devdoc/ReMail_V0.2_Zjisti_vic_report.md`), implementace `engine/src/research/`, report
  `.devdoc/ReMail_V0.2_Zjisti_vic_implementace_report.md`. Rešerše položky na kliknutí přes Claude Code headless (OAuth),
  vlastní denní rozpočet, konverzace přes `--resume`. Kolekce „K návratu“ se jmenuje **Uloženo na později**.
- **V0.2 „Vysvětli“** (od 26. 11. 2026): zadání `.devdoc/ReMail_V0.2_Vysvetli_zadani.md`, report
  `.devdoc/ReMail_V0.2_Vysvetli_implementace_report.md`. Redaktor navrhuje pojmy (`terms`, prompt `editor.system.v5.md`,
  schéma `editor.schema.v3.json`, assembler v3); vysvětlení pojmu nebo odpověď na vlastní otázku na kliknutí přes
  `engine/src/explain/` (runner, politika, společný rozpočet, druh volání `explain`, migrace `schema_v7.sql`).
- **V0.2 „Vyřízeno“** (od 27. 11. 2026): zadání `.devdoc/ReMail_V0.2_Vyrizeno_zadani.md`, report
  `.devdoc/ReMail_V0.2_Vyrizeno_implementace_report.md`. Na kliknutí odebere štítek `INBOX` zdrojovým zprávám položky
  (scope `gmail.modify`, jediná zápisová operace enginu) a položku skryje; vrácení obnoví `INBOX` jen tam, kde ho operace
  odebrala. `engine/src/edition/done.ts`, migrace `schema_v8.sql`. Vyřízené položky vydání ukazuje sekce **Vyřízeno (N)**
  na konci vydání (pokyn 28. 11. 2026, jen prezentace: titulky, rozbalení původní položky, „Zrušit vyřízení“;
  `engine/web/src/components/Edition.tsx`), dřívější přepínač „Zobrazit vyřízené“ zanikl.
- **V0.2 „Příchozí pošta“** (od 1. 12. 2026): zadání `.devdoc/ReMail_V0.2_Prichozi_posta_zadani.md`, plán `…_plan.md`, report
  `.devdoc/ReMail_V0.2_Prichozi_posta_implementace_report.md`. Cíl: vypnout poštovního klienta. Záložka **Příchozí (N)**
  = zprávy `pending` bez vyřízení (předmět, odesílatel, účet, stáří; maskované jako panel přihlášení, kód skrytý i před
  Jevem), obnova přes `StatusDto.incomingRev` (jen čísla). Panel „Přihlášení a ověření“ se nesbaluje. **Vyřízeno pro jednu
  zprávu** (`done_ops.kind = 'message'`, migrace `schema_v11.sql`) v obou místech, sekce „Vyřízeno (N)“ za 24 h. Vyřízená
  zpráva (`HANDLED_MESSAGE_SQL` v `done.ts`: `archiving|done|partial`) nejde do snímku buildu (`build_skipped`) a publikace
  ji označí jako zpracovanou, jen pokud je pořád vyřízená. `engine/web/src/components/Incoming.tsx`, `DoneMessages.tsx`.
- **V0.2 „Kalibrace redakce“** (od 27. 11. 2026): zadání `.devdoc/ReMail_V0.2_Kalibrace_redakce_zadani.md`, návrh řešení
  `.devdoc/ReMail_V0.2_Kalibrace_redakce_navrh.md`. Profil a redakční prompt jsou dokumenty redakční politiky s neměnnými
  verzemi v `policy_versions` (seed z `engine/frozen/`, aktivní = nejnovější); build si verze zafixuje při startu. Analytik
  (druh volání `calibrate`, prompt `engine/src/policy/calibrate.system.v1.md`) na kliknutí vyhodnotí zpětnou vazbu a navrhne
  přesné změny; novou verzi vytvoří engine až po schválení čtenářem (`apply`, `revert`). `engine/src/policy/`, migrace `schema_v9.sql`.
- **V0.2 „Odhlášení newsletteru“** (od 28. 11. 2026): zadání `.devdoc/ReMail_V0.2_Odhlaseni_newsletteru_zadani.md`, report
  `.devdoc/ReMail_V0.2_Odhlaseni_newsletteru_implementace_report.md`. Odhlašovací odkaz (`List-Unsubscribe`, HTML, text) se
  detekuje lokálně, ke zprávě se uloží jen HMAC; v dialogu „Nadhodnoceno“ tlačítko „Odhlásit mě z tohoto newsletteru“ otevře
  ověřený cíl v nové záložce. `engine/src/text/unsubscribe.ts`, `engine/src/edition/unsubscribe.ts`, migrace `schema_v10.sql`.

**Princip:** nejjednodušší řešení, které experiment umožní. Nepředjímat další etapy, nestavět nové subsystémy,
rozšiřovat existující implementaci.

## Tvrdá pravidla (neporušovat)

**Platnost:** pravidla v tomto oddílu platí pro testovací nástroj (`src/`, `public/`, `test/`). Pro `engine/` pravidla
„AI jen na kliknutí“, „žádný polling“ a „ukládání = JSON soubory“ nahrazuje zadání enginu (oddíl *Pravidla enginu* níže).
Beze změny platí pro obojí: Gmail jen `gmail.readonly` a HTTP `GET` (jedinou výjimkou je „Vyřízeno“ v enginu, viz
*Pravidla enginu*), jen localhost (výjimkou je přístup enginu z domácí LAN, viz *Pravidla enginu*), `techError()`, obsah pošty nikdy
jako HTML, klíče jen na serveru a nikdy v logu, data ani tajemství nepatří do Gitu.

- **Pouze ekosystém Node.js.** Žádný databázový server, Redis, fronty ani další služby. Ukládání = JSON soubory.
- **Gmail jen číst.** Scope výhradně `gmail.readonly`, aplikace volá pouze HTTP `GET`. Nic nezapisovat, nepřesouvat, neoznačovat.
- **AI model jen v rozsahu Testu 2.** Jedinou výjimkou je Jev (TypeSafe System One, `jev-1.14.0`), vždy jen na výslovné
  kliknutí: jedna zpráva v detailu, nebo zobrazená stránka přehledu (max. 100, vždy se přehodnotí). Posílá se jen
  **předmět a tělo po maskování URL a normalizaci** (`prepareAiText`; žádný odesílatel, účet, ID). Žádné automatické ani celokorpusové volání.
  Testy Jev nikdy nevolají (mock `fetch`). Jinak obsah zpráv neopouští počítač.
- Klíč `TYPESAFE_API_KEY` jen na serveru (`src/config.js`), nikdy ve frontendu, v uložených souborech ani v logu.
- **Jen localhost.** `HOST` musí být loopback (vynucuje `src/config.js`), server odmítá cizí hlavičku `Host` (DNS rebinding),
  OAuth authorization-code flow s ověřením `state` a callbackem na `http://localhost:<port>/auth/google/callback`.
- **Texty zpráv:**
  - `data/` (tokeny, výsledky běhů) **nesmí obsahovat text zpráv** — jen ID, časy, počty, technické chyby.
    `persistableRun()` odstraňuje `from`/`subject` před zápisem.
  - `.cache/` text zprávy obsahovat **smí** (úprava Testu 1): `account`, `id`, `internalDate`, `receivedAt`, `from`, `subject`,
    `body` (prostý text **před maskováním**), `textExtractionVersion` (verze pravidel převodu; chybí = 1).
    Neukládat přílohy, štítky, stav přečtení, HTML ani cíle odkazů (`href`).
  - `.cache/jev/<účet>/<id>/<0001>.json` = vyhodnocení Jevem: ID korpusu/účtu/zprávy, čas, model, přesný požadavek
    (tj. maskovaný předmět a tělo) a kompletní původní odpověď. Každé vyhodnocení = nový soubor (`wx`), nic se nepřepisuje.
  - Maskované verze se jinak neukládají nikde. Texty zpráv, tokeny ani klíče nikdy nelogovat.
  - Chyby Jevu jen jako status a technický `detail` (`JevError`); `detail[].input` může obsahovat text zprávy, proto se zahazuje.
- **Chyby redukovat přes `techError()`** (`src/util.js`) — surová Gaxios chyba nese hlavičku `Authorization`.
- **Frontend vkládá obsah zpráv jen přes `textContent`**, nikdy jako HTML. Přísná CSP, žádné externí zdroje.
- `data/`, `.cache/`, `.env`, `engine-data/`, `.env.engine` a `spike/` jsou v `.gitignore` a nesmějí se dostat do Gitu.
- Mimo rozsah testovacího nástroje: klasifikace celého korpusu nebo bez kliknutí, L1/L2, prahy jistoty, automatická rozhodnutí, ruční kategorizace, OTP detekce, přílohy, štítky, **průběžná synchronizace / polling / automatická aktualizace cache**,
  redakční dashboard, bezpečnostní rozhodování.

## Pravidla enginu (`engine/`)

- **Node.js ≥ 24, TypeScript bez buildu** (nativní odstraňování typů, `erasableSyntaxOnly`: žádný `enum`, `namespace`
  ani parametrové vlastnosti). `npm -w engine run typecheck` musí projít.
- **Úložiště:** SQLite přes `node:sqlite` (`engine/src/db.ts`, WAL, `synchronous=FULL`) je autoritativní provozní stav
  (kurzory, členství zpráv v deltách, publikace, rozpočtové rezervace). Diagnostické artefakty jsou JSON soubory v
  `<ENGINE_DATA_DIR>/artifacts/` (zápis `wx`, fsync, SHA-256 v DB, nic se nepřepisuje). Žádný databázový server, Redis,
  broker ani další služby.
- **Automatická synchronizace je povolená:** poller každých `SYNC_INTERVAL_S` (30 s, pokyn 26. 11. 2026) a na začátku každého buildu, History
  API a rescan od pevného `activation_from`. Gmail dál jen `gmail.readonly` a HTTP `GET`.
- **Vyřízeno (`engine/src/edition/done.ts`)**: jediné dvě mutace Gmailu – odebrání a vrácení štítku `INBOX` jedné zprávy
  (`setInbox` v `src/gmail.js` jen s `inboxWrite`, scope `gmail.modify`; testovací nástroj zůstává read-only). Zápisový port
  `GmailInboxPort` dostává jen služba Vyřízeno, jen na výslovné kliknutí přes API; žádný model, agent, worker ani plánovač
  (hlídá `engine/test/done.test.ts`). Stav v `done_ops`/`done_op_messages` (bez textu pošty), vrácení jen tam, kde `INBOX`
  odebrala tato operace a zprávu nedrží jiná vyřízená položka ani vyřízená zpráva. Operace je položka vydání nebo jedna
  zpráva (V0.2 „Příchozí pošta“) – stejná fronta, obnova i pravidlo vracení. Build vyřízené zprávy přeskakuje
  (`build_skipped`). Testy jen nad `FakeGmail.inbox`.
- **Modely automaticky, ale jen v rozpočtu:** redaktor a segmentátor přes OpenRouter (zmrazená konfigurace v
  `engine/src/config.ts`, endpoint `deepinfra/fp8/priority` se zálohami `cohere/fp8` a `crusoe/fp8`, ZDR, kontrola politik před každým voláním) a Jev nad
  `pending` zprávami. Před každým voláním vzniká rezervace v `budget_ledger` (strop `BUDGET_CAP_USD`, 5 USD na den
  Europe/Prague); odmítnutí znamená, že se nic neodešle. Vstupy modelů jdou výhradně přes `TextPipeline`
  (`engine/src/text/`): maskování URL, redakce tajemství a kódů, normalizace. Lokální mapa odkazů a kódy nikdy
  neopouštějí server.
- **Text zpráv** smí být jen v tabulce `message_content` (originál před maskováním, chráněný jako cache testovacího
  nástroje) a v maskovaných artefaktech buildů a volání. Nikdy v logu, v SSE, v chybových hláškách ani ve `fail_detail`.
  Kódy z autentizačních zpráv se neukládají nikde; detail je extrahuje za běhu (`no-store`).
  Cíle odkazů z HTML části (`<a href>`) se neukládají nikde (DB, artefakty, log) a nikdy nejdou modelu: build je čte z
  originálu do dočasné mapy, manifest nese jen HMAC (`link-hmac.key`, 0600) a sanitizovaný kontext; cíl se zpřístupní jen
  na výslovné kliknutí po novém `getFull` a shodě HMAC.
- **Klíče** (`OPENROUTER_API_KEY`, `TYPESAFE_API_KEY`, `GOOGLE_CLIENT_SECRET`) jen v `config.secrets` (neenumerovatelné,
  `JSON.stringify` je nevypíše), nikdy v API, artefaktech ani logu. Konfigurace v `.env.engine` (vzor `.env.engine.example`).
- **Jen localhost:** `ENGINE_HOST` je loopback; `0.0.0.0` jen s `ENGINE_DOCKER=1` (kontejner s portem publikovaným na
  `127.0.0.1:3100`). Server přijímá jen `Host` `localhost|127.0.0.1|[::1]:<port>`, mutace jen s přesným loopback `Origin`
  a `application/json`, bez CORS, s CSP `default-src 'self'; img-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'`.
  Diagnostika (`/api/diag/*`) není v UI a podléhá stejným ochranám.
  **Výjimka – domácí LAN** (pokyn uživatele 1. 12. 2026, server `home`): s `ENGINE_LAN_HOSTS` (výslovný seznam jmen nebo
  IPv4 bez portu, např. `192.168.1.250`) smí být `ENGINE_HOST=0.0.0.0` i mimo Docker a server přijímá i tato jména jako
  `Host` a `Origin` (`http://<jméno>:<port>`). Engine nemá přihlášení – kdo dosáhne na adresu v LAN, čte poštu a může
  vyřizovat a utrácet rozpočet. Bez `ENGINE_LAN_HOSTS` platí čistý loopback; `*` ani rozsahy nejsou přípustné.
  OAuth redirect zůstává `http://localhost:<port>` (Google jinou `http` adresu nepřijme), reautorizace tedy přes localhost.
- **Bootstrap** (import T20, aktivační kontrola, hranice historické pošty) jen na výslovný pokyn uživatele; hranice se nikdy
  nepotvrzuje automaticky. Dokud není rozřešen, žádné vydání nevznikne.
- **Vysvětli (`engine/src/explain/`)**: jen na výslovné kliknutí, stejná cesta jako redaktor, model DeepSeek V4 Pro s nízkým reasoningem (`FROZEN_MODELS.explainer`, pokyn 27. 11. 2026; `runOpenRouter('explain')`,
  politika, `budget_ledger`); bez nástrojů a webu. Vstup = pojem z `ViewItem.terms` nebo otázka po `TextPipeline.prepare`,
  text položky a `prepared.json` buildu, odkazy jen `[URL]`. Odpovědi v tabulce `explanations` (model, ne pošta), životnost
  podle položky (`sweep`). Neukládá položku, nemění rešerši.
- **Rešerše (`engine/src/research/`)**: jediný další model mimo OpenRouter a Jev; jen na výslovné kliknutí, přes `claude -p`
  s izolací z experimentu (`--safe-mode`, jen `WebSearch`/`WebFetch`, WebFetch na localhost a privátní sítě zakázán,
  povolené proměnné prostředí, prázdný sandbox). Vstup jen přes `buildResearchInput` (`sanitizeUrl`, `scrubText`,
  `assertClean`); sanitizované obsahové URL položky (i z HTML části) smí agentovi a do `request.json` rešerše – vědomá
  výjimka V0.2 z pravidla o cílech odkazů. Vlastní rozpočet `research_ledger` (nikdy `budget_ledger`), ceny = ekvivalent
  ceníku API. Testy používají `FakeResearchAgent`, nikdy skutečný CLI; živé rešerše jen na výslovný pokyn.
- `engine/frozen/` (prompt, schéma, profil) se nemění: SHA-256 se při startu ověřuje proti `PROVENANCE.json`; změna promptu
  mimo kalibraci = nová verze souborů a provenance. `engine/src/types.ts` mění jen orchestrátor.
- **Profil čtenáře je jen lokální** (jako `.env`): `engine/frozen/profile-V*.md` a `engine/frozen/PROVENANCE.json` jsou
  v `.gitignore`, do Gitu patří jen vymyšlené vzory `*.example` (`PROVENANCE.json.example` = stejné položky, u profilů hashe
  vzorů). Testy běží vždy nad vzory (`engine/test/frozenExample.ts` přes `--import`, `ENGINE_FROZEN_DIR`), nikdy nad
  skutečným profilem a nikdy ho necitují; změna promptu či schématu se zapisuje do obou souborů provenance.
- **Kalibrace redakce (`engine/src/policy/`)**: profil a prompt redaktora se berou z `policy_versions` (neměnné řádky,
  triggery, SHA-256 ověřené při použití); soubory `frozen/` jsou jen jejich výchozí verze. Nová verze vzniká **jen** na výslovné
  schválení uživatelem (`apply` přijatých návrhů, `revert`) přes API s ochranami serveru; analytik (model) ani nic automatického
  verzi nevytváří ani nemění. Build používá verze zafixované při svém startu (`builds.prompt_version_id`/`profile_version_id`).
  Analytik jen na kliknutí přes `runOpenRouter('calibrate')`, politiku a `budget_ledger`; vstup jen maskovaný (TextPipeline,
  `prepared.json`, `[URL]`), nikdy cíle odkazů, účet ani ID zprávy. Šablona promptu musí mít `{{kontext}}` a `{{profil}}` právě jednou.
- **Odhlášení newsletteru (`engine/src/text/unsubscribe.ts`, `engine/src/edition/unsubscribe.ts`)**: detekce lokálně nad
  originálem (sync, doplnění buildem), bez modelu; v `message_unsubscribe` jen HMAC cíle a zdroj, cíl nikde. Nabídka jen v dialogu
  zpětné vazby `overrated` (jen DB); cíl až na kliknutí po novém `getFull` a shodě HMAC, otevírá ho prohlížeč, server nikdy.
  Nejde žádnému modelu ani rešeršnímu agentovi.
- **Testy enginu nikdy nevolají síť:** Gmail, OpenRouter, Jev i hodiny jsou fakes (`engine/test/fakes/`), SQLite je
  skutečná v dočasném adresáři. Živý smoke test (`npm -w engine run smoke`) a placený `rerun` či `rebuild` jen na výslovný pokyn.
- Web (`engine/web/`, samostatný npm projekt) vykresluje obsah jen jako React text, bez `dangerouslySetInnerHTML`;
  z enginu importuje jen `import type` z `engine/src/types.ts`.

## Pravidla dat

- **Výběr zpráv**: příchozí pošta bez ohledu na archivaci, štítek a přečtenost; vyloučit `SENT`, `DRAFT`,
  `SPAM`, `TRASH` a zprávy s předmětem přesně `Souhrn newsletterů YYYY-MM-DD` (vlastní souhrny uživatele, pokyn
  22. 11. 2026; `isExcludedSubject`, vyřazené už při kontrole, tedy před losováním i extrakcí v testech). Globálně napříč účty, řazení podle `internalDate` sestupně, při shodě účet a pak message ID
  (`compareMessages`). **Žádné kvóty na účty, vážení ani náhoda.**
- Časová hranice se fixuje **před prvním dotazem**; později doručená pošta do výběru nepatří.
- Gmail `messages.list` nevrací zprávy přesně podle `internalDate` a `after:`/`before:` nejsou přesné — autoritativní je
  filtr podle `getMetadata` (štítky, `internalDate` a hlavička `Subject`). Počty se počítají ze skutečně nalezených zpráv, ne z `resultSizeEstimate`.
- **Datum přijetí = `internalDate`**, ne hlavička `Date`.
- Cache: okno a kandidáti v `.cache/scan.json`; krok 3 čte jen z něj (stejná hranice). Jedna zpráva = jeden soubor
  `.cache/messages/<účet>/<id>.json` → opakované stažení neduplikuje a nic už staženého znovu nestahuje.
  Chyba jedné zprávy se zapíše do `manifest.json` a stahování pokračuje.
- Maskování (`src/mask.js`): jediné pravidlo — každé URL rozpoznané `linkifyjs` → `[URL]`, v předmětu i těle, **až po převodu
  na prostý text**. E-mailové adresy ani nic jiného nemaskovat. Není to anonymizace. Nepsat vlastní URL parser.
- Vstup AI = `prepareAiText()` (`src/mask.js`, pokyn 24. 11. 2026): maskování URL → případně další redakce (T11: kódy)
  → `normalizeText()`: CRLF/CR → LF; řádky jen z whitespace, citačních `>` a neviditelné výplně preheaderu → prázdné;
  ořez konců řádků; úvodní odsazení zůstává jen u položek seznamu, tabulkových řádků a jejich odsazeného pokračování;
  vnitřní mezery se nemění; víc prázdných řádků → jeden; ořez celého textu. Deterministické, idempotentní, jen nad
  skutečnými řídicími znaky. Cache, uložená vyhodnocení ani výstupy experimentů se nepřepisují. `maskUrls` sám
  (převod na text, UI diff, statistiky běhu) normalizaci nedělá.
- Převod na text (`src/message.js`, verze `TEXT_EXTRACTION_VERSION` = 2): `multipart/alternative` → výchozí `text/plain`;
  HTML (`html-to-text`, bez `href`, bez obrázků) jen když plain je prázdný, nebo podle `htmlReason()`:
  - **A** náhradní plain: < 20 obsahových slov, pokrývá < 50 % obsahových slov HTML a HTML má ≥ 10 obsahových slov;
  - **B** totéž, ale místo ≥ 10 slov fráze typu „zobrazit v prohlížeči“ (`STUB_PHRASE`);
  - **C** šablona místo textu: plain **začíná** `<!DOCTYPE`/`<html`/`<!--`, má ≥ 25 % balastu (markup, CSS, base64),
    HTML < 5 % a HTML zachová ≥ 80 % obsahových slov plainu. **Na skutečných zprávách zatím neověřeno.**
  - Délka HTML sama nerozhoduje; HTML jen s obrázky plain nenahradí; HTML mimo odpověď Gmailu nesmí shodit zprávu
    s neprázdným plain. Přílohy se přeskakují. Tělo mimo odpověď Gmailu → chyba `body_not_inline`, ne prázdný text.
  - Verze 1 = záznamy cache bez `textExtractionVersion` (plain vždy přednostně). Existující cache se nepřevádí ani nepřepisuje;
    nová pravidla platí jen pro nově stažené zprávy. Změna pravidel převodu = zvýšit `TEXT_EXTRACTION_VERSION`.
- Gmail API limit: requesty se tempují na 25/s na účet (`createPacer`), při rate limitu se celý účet přibrzdí a opakuje.

## Mapa kódu

| Soubor | Účel |
|---|---|
| `src/config.js` | konfigurace z env (`.env`, viz `.env.example`), vynucení loopbacku |
| `src/gmail.js` | OAuth, tokeny, read-only Gmail klient, pacing + retry |
| `src/store.js` | JSON soubory v `data/` (tokeny, běhy); `jsonFiles()` = atomický zápis |
| `src/cache.js` | výběr (`collectAccount`, `compareMessages`), krok 2 `scanWindow`, krok 3 `downloadCorpus`, `.cache/` vč. `jev/` |
| `src/message.js` | MIME → prostý text, hlavičky |
| `src/mask.js` | maskování URL + diff segmenty, normalizace a společný vstup AI (`prepareAiText`) |
| `src/run.js` | běh maskování nad korpusem (`runCorpus`), zdroj textu `cacheSource`, statistiky |
| `src/jev.js` | Jev L0: dimenze (`DIMENSIONS`), `buildRequest`, HTTP klient `createJev` (injektovatelný `fetch`), `evaluateMessage` |
| `src/server.js` | Express API + jeden background job naráz (scan / download / run) |
| `public/` | jednoduchá stránka bez frameworku |
| `test/` | `node:test`, Gmail i Jev se nahrazují fake objekty — testy nikdy nevolají skutečný Gmail ani Jev |

**Engine (`engine/`)** – podrobně `.devdoc/ReMail_Engine_0.1_architektura.md` §3:

| Soubor | Účel |
|---|---|
| `engine/src/main.ts` | proces serveru: `.env.engine`, konfigurace, kompozice, start, vypnutí (SIGINT/SIGTERM) |
| `engine/src/compose.ts` | kompoziční kořen: DB → instance a recovery → služby → plánovač, poller, workery, API |
| `engine/src/cli.ts` | `status`, `import-tokens`, `import-t20`, `activation-scan`, `boundary`, `historicalize`, `replay`, `rerun`, `rebuild`, `links`, `smoke` |
| `engine/src/api/` | Express REST a SSE (`server.ts` ochrany a statika, `routes.ts`, `sse.ts` invalidace a `status`) |
| `engine/src/config.ts` `types.ts` `db.ts` `schema.sql` `artifacts.ts` `budget.ts` `instance.ts` | základ (WP1) |
| `engine/src/gmail/` `sync/` `bootstrap/` | Gmail port nad `src/gmail.js`, synchronizace, bootstrap T20 (WP2) |
| `engine/src/text/`, `engine/frozen/` | příprava textu, redakce tajemství, vstup redaktora, řezy T22/C, extrakce odkazů z HTML (`links.ts`); zmrazené prompty (WP3) |
| `engine/src/models/` `work/` | OpenRouter, politika, ceny, runner, Jev; workery Jevu a segmentace (WP4) |
| `engine/src/edition/`, `scheduler.ts` | build, validace, assembler, publikace, dotazy, zpětná vazba, K návratu (`saved.ts`, migrace `schema_v2.sql`), odkazy z HTML (`links.ts`: klíč HMAC, čtení originálů, ověřené otevření), diagnostika; plánovač (WP5) |
| `engine/src/text/unsubscribe.ts`, `engine/src/edition/unsubscribe.ts` | V0.2 „Odhlášení newsletteru“: detekce odhlašovacího odkazu, záznam (HMAC), nabídka a ověřený cíl; migrace `schema_v10.sql` |
| `engine/src/edition/done.ts` | V0.2 „Vyřízeno“: archivace zdrojů položky (odebrání `INBOX`), dokončení, vrácení, obnova po pádu; migrace `schema_v8.sql`; V0.2 „Příchozí pošta“: vyřízení jedné zprávy, `HANDLED_MESSAGE_SQL`, migrace `schema_v11.sql` (`done_ops.kind`, `build_skipped`) |
| `engine/web/src/components/Incoming.tsx`, `DoneMessages.tsx` | V0.2 „Příchozí pošta“: záložka Příchozí, vyřízení zprávy a sekce Vyřízeno (N); API `GET /api/incoming`, `GET /api/done-messages`, `POST`/`DELETE /api/done-message/:account/:gmailId` |
| `engine/src/policy/` | V0.2 „Kalibrace redakce“: `store.ts` (verze politiky: seed z `frozen/`, aktivní verze, štítky, zafixování buildem, dohledání verze starého vydání podle SHA), `diff.ts` (řádkový LCS), `input.ts` (vstup a tělo požadavku analytika, prompt `calibrate.system.v1.md`, schéma výstupu), `service.ts` (analýza na pozadí, validace návrhů, životní cyklus zpětné vazby, rozhodnutí, `apply`, `revert`, přehled); migrace `schema_v9.sql` |
| `engine/src/explain/` | V0.2 „Vysvětli“: `input.ts` (vstup a tělo požadavku, prompt `explain.system.v2.md`), `service.ts` (uložení, připojení k běžícímu volání, obnova, úklid); migrace `schema_v7.sql` |
| `engine/src/research/` | V0.2 „Zjisti víc“: `agent.ts` (argumenty a proces `claude -p`, prostředí, parser streamu), `input.ts` (vstup z položky), `sanitize.ts`, `budget.ts` (rešeršní rozpočet), `service.ts` (fronta, souběh, zrušení, opakování, obnova, mazání), prompt `research.system.v1.md`; migrace `schema_v6.sql` |
| `engine/src/smoke.ts` | živý smoke test (jen na pokyn) |
| `engine/web/` | React, Vite, Tailwind 4, shadcn/ui; build do `engine/web/dist` (obsluhuje server) |
| `engine/test/` | `node:test` nad `*.test.ts`, `harness.ts` = celé služby s fakes |
| `engine/Dockerfile`, `compose.yaml`, `.dockerignore` | kontejner (ne-root, data ve volume `./engine-data:/data`) |

Jediný korpus testovacího nástroje je aktuální cache (`.cache/manifest.json`, id `cache-<čas kontroly>`). Gmail volají jen kontrola
a stažení; běh, seznam i detail zprávy čtou jen z `.cache/`. Výsledek běhu je v `data/runs/<id korpusu>.json`.

## Příkazy

```bash
npm install
npm start      # http://localhost:3000 (Node >= 22.9, načte .env)
npm test       # jednotkové testy, bez Gmailu
```

Engine:

```bash
cp .env.engine.example .env.engine        # OAuth klient, OPENROUTER_API_KEY, TYPESAFE_API_KEY
npm -w engine start                       # http://localhost:3100 (Node >= 24, načte .env.engine)
npm -w engine test                        # testy enginu (fakes, bez sítě)
npm -w engine run typecheck
npm -w engine run cli -- <příkaz>         # viz README, sekce ReMail Engine 0.1
npm --prefix engine/web ci && npm --prefix engine/web run build   # UI → engine/web/dist
npm --prefix engine/web test              # testy UI (vitest)
docker compose up -d --build              # kontejner, data v ./engine-data
npm -w engine run smoke                   # ŽIVÝ smoke test – jen na výslovný pokyn
```

Konfigurace testovacího nástroje: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `HOST`, `PORT`, `GOOGLE_REDIRECT_URI`, volitelně `DATA_DIR`,
`CACHE_DIR` (`.cache`), `CACHE_DAYS` (90), `CACHE_LIMIT` (5000), `TYPESAFE_API_KEY` (Jev, Test 2).
OAuth klient je typu Web application v režimu External/Testing → refresh tokeny vyprší po 7 dnech („Znovu autorizovat“).

## Postup práce

- Před změnou chování přidat/upravit test v `test/` (fake Gmail); `npm test` musí projít.
- Engine: test v `engine/test/` (fakes, dočasná data); `npm -w engine test`, `npm -w engine run typecheck` a `npm test`
  musí projít. UI enginu ověřovat offline: `ENGINE_DATA_DIR` v dočasném adresáři, bez tokenů a klíčů.
- UI ověřovat offline: server s `DATA_DIR`/`CACHE_DIR` v dočasném adresáři a ručně připravenými JSON soubory,
  aby se nesahalo na skutečné tokeny a poštu.
- Skutečný Gmail (stahování pošty uživatele) ani skutečný Jev spouštět jen na výslovný pokyn.
- Při změně ukládání nebo pravidel aktualizovat `README.md` (sekce Co se ukládá / Cache zpráv; engine: sekce ReMail Engine 0.1).
- Commitovat jen na požádání.
