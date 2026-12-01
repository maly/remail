# ReMail — Test 1: Gmail cache a maskování URL, Test 2: Jev L0

Lokální testovací nástroj: připojí několik Gmail schránek (jen `gmail.readonly`), stáhne do lokální cache
příchozí zprávy za posledních 90 dní (nejvýš 5 000 nejnovějších) a nad nimi opakovaně ověřuje maskování URL (`[URL]`)
bez dalšího stahování z Gmailu. Test 2 umí jednotlivou zprávu z cache na výslovný pokyn klasifikovat Jevem (L0).
Nejde o první verzi ReMailu. Gmail se nikdy nemění: aplikace u něj volá jen HTTP `GET`. AI modelu se posílá jen to,
co popisuje sekce *Jev L0*.

## Spuštění

Vyžaduje Node.js 22.9 nebo novější.

```bash
npm install
cp .env.example .env      # doplnit GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET a pro Test 2 TYPESAFE_API_KEY
npm start                 # http://localhost:3000
npm test                  # jednotkové testy (bez Gmailu)
```

Server poslouchá jen na loopbacku. `HOST` musí být `127.0.0.1`, `localhost` nebo `::1`, jinak se nespustí.
Požadavky s jinou hlavičkou `Host` než `localhost`, `127.0.0.1` nebo `[::1]` s nastaveným portem odmítá.

## Nastavení Google Cloud (jednorázově)

1. V [Google Cloud Console](https://console.cloud.google.com/) vytvořte projekt, nebo vyberte existující.
2. **APIs & Services → Library → Gmail API → Enable.**
3. **Google Auth Platform → Branding / Audience** (dříve *OAuth consent screen*):
   - User type **External** (nebo **Internal**, jde-li jen o účty vlastní Google Workspace organizace),
   - vyplňte název aplikace a kontaktní e-mail,
   - Publishing status ponechte **Testing**,
   - do **Test users** přidejte **každý** Gmail účet, který chcete připojit.
4. **Data Access → Add or remove scopes:** přidejte `https://www.googleapis.com/auth/gmail.readonly` a nic dalšího.
5. **Clients → Create client:**
   - Application type **Web application**,
   - **Authorized redirect URIs:** `http://localhost:3000/auth/google/callback`.
     Hodnota se musí **přesně** shodovat s `GOOGLE_REDIRECT_URI` v `.env`, včetně hostu, portu i lomítek.
     Pro `http://localhost` Google nevyžaduje HTTPS.
6. Client ID a Client secret vložte do `.env`.

Při změně portu změňte `PORT` i `GOOGLE_REDIRECT_URI` a stejnou URI zaregistrujte u klienta.

> V režimu **External / Testing** vyprší refresh tokeny pro `gmail.readonly` po 7 dnech.
> Účet se pak zobrazí jako „vyžaduje novou autorizaci" a stačí kliknout na **Znovu autorizovat**.

## Použití

1. **Připojit Gmail účet.** Google vždy nabídne výběr účtu. Opakováním připojíte další schránky (počet není omezen).
   **Ověřit stav účtů** vyzkouší, že uložený přístup stále platí.
2. **Zjistit počet zpráv za posledních 90 dní** (`CACHE_DAYS`). Zafixuje okno `[teď − 90 dní, teď]` a v každém účtu spočítá
   skutečně nalezené příchozí zprávy (projde všechny stránky `messages.list` a každou zprávu ověří přes
   `messages.get`, nespoléhá na `resultSizeEstimate`). Zobrazí počty po účtech, celkem a kolik se stáhne
   při limitu 5 000. Okno a seznam kandidátů (jen ID a časy) uloží do `.cache/scan.json`.
   Trvá zhruba (počet zpráv v největším účtu ÷ 25) sekund.
   Vedle je **Zjistit počet zpráv za posledních 48 hodin** — totéž s oknem `[teď − 48 h, teď]` (v `scan.json`
   navíc `hours: 48`). Obě tlačítka přepisují tutéž `scan.json`; krok 3 pak stáhne okno poslední kontroly
   a jeho manifest se stane aktuálním korpusem. Dříve stažené zprávy z delšího okna v `.cache/messages/` zůstávají.
3. **Stáhnout do cache.** Ze `scan.json` vezme 5 000 globálně nejnovějších kandidátů, tedy přesně stejné okno,
   a stáhne je. Zpráva, která už v cache je, se znovu nestahuje. Selže-li jednotlivá zpráva, zapíše se do
   manifestu mezi chyby a stahování pokračuje; opakované stažení zkusí znovu jen chybějící zprávy.
   Nakonec zapíše `.cache/manifest.json`.
4. **Spustit běh nad cache.** Pro každou zprávu korpusu načte z cache předmět a tělo a zamaskuje URL.
   Gmail se nevolá. Opakovaný běh používá stále stejný korpus, dokud se nestáhne nový.
5. **Zprávy.** Filtr změněno / nezměněno / chyba a hledání podřetězce (bez ohledu na velikost písmen)
   v původním, nemaskovaném odesílateli, předmětu a těle. Kliknutím na řádek se zpráva načte z cache
   a zobrazí se originál, maskovaná verze, rozdíly a uložený výsledek Jevu (viz níže).

Cache se sama neaktualizuje. Novou poštu přinese až nová kontrola a nové stažení.

## Pravidla výběru

- Zahrnuje příchozí poštu bez ohledu na archivaci, štítek a přečtenost.
- Vylučuje štítky `SENT`, `DRAFT`, `SPAM` a `TRASH` a zprávy s `internalDate` mimo okno.
- Vylučuje zprávy s předmětem přesně `Souhrn newsletterů YYYY-MM-DD` (vlastní souhrny newsletterů). Kontrola je
  vyřadí už při počítání. Pokud by se taková zpráva objevila ve starší kontrole, stažení ji přeskočí, neuloží ji
  a započte ji do `excluded` v `manifest.json`. Zprávy, které už v cache byly, se 22. 11. 2026 jednorázově
  odstranily (108 zpráv a 58 složek vyhodnocení Jevem). Záznam je v `pruned` v `scan.json` a `manifest.json`.
- Výběr je globální napříč účty a řadí se podle `internalDate` sestupně, při shodě podle účtu a pak message ID.
  Kvóty ani náhodný výběr se nepoužívají. Je-li zpráv méně než limit, stáhnou se všechny.
- Selže-li při kontrole kterýkoli účet nebo zpráva (kromě zprávy mezitím smazané, 404), kontrola se přeruší
  a `scan.json` se nezmění.
- Dotazy na Gmail jsou omezeny na 25 za sekundu na účet. Při limitu API se celý účet přibrzdí a dotaz se opakuje.

## Převod na text a maskování

- `multipart/alternative`: výchozí volba je `text/plain`. Alternativy se neduplikují. Místo plainu se použije čitelný
  text z `text/html`, pokud:
  - plain je prázdný;
  - **plain je jen náhradní text**: má méně než 20 obsahových slov a pokrývá méně než 50 % obsahových slov HTML,
    zároveň HTML má aspoň 10 obsahových slov (A) nebo plain obsahuje frázi typu „zobrazit v prohlížeči“ (B);
  - **plain je technický balast šablony** (C): obsahuje HTML dokument, HTML komentář nebo dlouhý běh base64, aspoň
    25 % textu tvoří markup, CSS nebo base64, HTML má méně než 5 % balastu a zachová aspoň 80 % obsahových slov plainu.

  Délka HTML sama o sobě nerozhoduje a HTML jen s obrázky plain nikdy nenahradí. Pravidlo platí pro nově stažené
  zprávy (`textExtractionVersion: 2`); zprávy už uložené v `.cache/` se znovu nepřevádějí a zůstávají ve verzi 1.
  Větev C je ověřená jen na syntetických zprávách, na skutečných zatím ne.
- HTML převádí `html-to-text`: z odkazu zůstane jen viditelný popisek (`href` se zahazuje) a obrázky se vynechají.
- Přílohy (části s názvem souboru nebo `Content-Disposition: attachment`) a netextové části se přeskakují
  a nikdy se nestahují.
- URL hledá knihovna `linkifyjs` (`http(s)://`, `www.`, doména bez schématu). E-mailové adresy se nemaskují.
  Nic jiného se nemaskuje. **Nejde o anonymizaci.**
- **Normalizace vstupu AI** (jen pro text posílaný modelu, ne pro zobrazení ani cache): po maskování se sjednotí konce
  řádků, odstraní se řádky obsahující jen mezery, citační znaky `>` nebo neviditelnou výplň preheaderu, ořežou se
  mezery na koncích řádků a úvodní odsazení (kromě seznamů, tabulek a jejich pokračování), víc prázdných řádků se
  sloučí do jednoho a ořízne se celý text. Mezery uvnitř řádku zůstávají. Na korpusu 4 280 zpráv ušetří 12,9 % bajtů
  textu, odhadem však jen ≈ 3 % tokenů (`.devdoc/ReMail_sanitizace_report.md`).

## Jev L0 (Test 2)

V detailu zprávy tlačítko **Vyhodnotit Jevem** pošle zprávu klasifikátoru Jev (TypeSafe System One, model `jev-1.14.0`,
`POST https://api.typesafe.ai/v1/systemone`) a zobrazí pět dimenzí L0 (`.devdoc/ReMail_L0_dimenzie.md`): vybranou hodnotu,
confidence a po rozbalení pravděpodobnosti všech možností seřazené sestupně. Po prvním vyhodnocení se tlačítko změní
na **Vyhodnotit znovu**; každé opakování vytvoří nový záznam a předchozí zůstane.

- Odesílá se **jen** předmět a tělo zprávy **po maskování URL a normalizaci** (`state: { subject, body }`); odesílatel, účet ani ID ne.
  Všech pět dimenzí je v jednom požadavku jako pět otázek typu `choice`; možnosti nesou významy ze specifikace L0.
- Jev se volá jen po kliknutí. Otevření detailu jen načte uložený výsledek.
- **Vyhodnotit zobrazené** (sekce Zprávy) znovu vyhodnotí všechny zprávy právě zobrazené stránky přehledu (nejvýš 100,
  podle filtru a hledání) jako background job s průběhem, 4 požadavky souběžně. Každá zpráva dostane nové vyhodnocení,
  předchozí zůstanou uložená. Chyba jedné zprávy dávku nezastaví a neuloží se. Celý korpus se nikdy nevyhodnocuje.
- V přehledu zpráv mají vyhodnocené zprávy u každé dimenze hodnotu z posledního vyhodnocení, podbarvenou podle
  confidence: světle červená pod 60 %, žlutá 60–80 %, zelená 80–95 %, modrá 95 % a víc (přesná hodnota po najetí myší).
- API klíč `TYPESAFE_API_KEY` (v `.env`) zná jen server; prohlížeč dostane pouze informaci, zda je nastaven.
  Bez klíče tlačítko vrátí srozumitelnou chybu, zbytek aplikace funguje. Po změně `.env` je nutný restart serveru.
- Chyby API (neplatný klíč, limit, přetížení, zpráva delší než kontext modelu – 32k tokenů na otázku) se zobrazí
  v detailu a nic se neuloží. Zprávy se nezkracují.

## Co se ukládá (adresář `data/`, mimo Git)

| Soubor | Obsah |
|---|---|
| `tokens.json` | OAuth tokeny podle e-mailu účtu (mode 0600, na Windows platí ACL uživatelského profilu) |
| `runs/<korpus>.json` | poslední běh nad korpusem cache: stav, počet URL a technický důvod chyby pro každou zprávu, souhrnné počty |

V `data/` nejsou žádné texty zpráv. Maskované verze se neukládají jinde než v požadavcích Jevu v `.cache/jev/`
(viz níže). Texty zpráv ani klíče se nelogují.

## Cache zpráv (adresář `.cache/`, mimo Git)

**Obsahuje texty zpráv.** Adresář je v `.gitignore`. Smazáním `.cache/` se cache celá zahodí.

| Soubor | Obsah |
|---|---|
| `scan.json` | poslední kontrola: okno (`from`, `cutoff`), limit, počty po účtech, seznam kandidátů `account`, `id`, `internalDate` |
| `manifest.json` | stažený korpus: okno, počty nalezených, vybraných, nově stažených a už uložených zpráv, chyby, seznam ID |
| `messages/<účet>/<id>.json` | jedna zpráva: `account`, `id`, `internalDate`, `receivedAt` (datum přijetí), `from`, `subject`, `body`, `textExtractionVersion` (verze pravidel převodu na text; u starších záznamů chybí = verze 1) |
| `jev/<účet>/<id>/<0001>.json` | jedno vyhodnocení Jevem: `corpusId`, `account`, `id`, `evaluatedAt`, `requestedModel`, `model` (verze z odpovědi), `endpoint`, `request` (přesné tělo požadavku, tj. maskovaný a od 24. 11. 2026 normalizovaný předmět a tělo; bez klíče), `response` (kompletní původní JSON odpověď včetně `answers`, `probabilities`, `confidence`, `usage`) |

`body` je původní prostý text (pravidla viz *Převod na text*) **před maskováním URL**. Přílohy, štítky,
stav přečtení ani původní HTML se neukládají. Datum přijetí je `internalDate` z Gmailu, ne hlavička `Date`.
Vyhodnocení Jevem jsou oddělená od zpráv i manifestu; soubor se zakládá výhradně jako nový (`wx`), takže opakované
vyhodnocení nikdy nepřepíše předchozí. Zprávy ani manifest se při vyhodnocení nemění.
Odpojení účtu: smažte jeho záznam z `data/tokens.json` a přístup odvolejte na <https://myaccount.google.com/permissions>.

## ReMail Engine 0.1 (`engine/`)

Osobní redaktor příchozí pošty: průběžně synchronizuje všechny připojené schránky (čtení přes HTTP `GET`; jedinou
změnou v Gmailu je odebrání či vrácení štítku `INBOX` na výslovné kliknutí „Vyřízeno“, viz níže; každých 30 sekund a hned na tlačítko „Synchronizovat teď“), dvakrát denně (07:00 a 15:00 Europe/Prague) a na tlačítko „Vydat teď“ sestaví vydání nad poštou, která ještě
nebyla v žádném vydání, a zobrazí ho ve webovém UI. Na testovacím nástroji výše nezávisí za běhu (vlastní data,
vlastní port 3100), znovu používá jen jeho moduly pro Gmail, převod na text, maskování a Jev. Zadání
`.devdoc/ReMail_Engine_0.1_zadani_rev2.md`, architektura `.devdoc/ReMail_Engine_0.1_architektura.md`.

Zmeškaný slot (např. počítač spal) se dožene do `SCHEDULE_CATCHUP_MIN` (180 min). Když se při buildu nesynchronizuje
žádný účet (typicky síť hned po probuzení), build synchronizaci opakuje po 10 s v rámci `BUILD_SYNC_TIMEOUT_S`; kdyby
přesto skončil prázdný, plánovač ho bezplatně zopakuje po 15 minutách se stejným označením slotu, jakmile čeká pošta
(incident 27. 11. 2026: ranní vydání v 7:35 skončilo prázdné kvůli `ENOTFOUND`).

### Nastavení (jednorázově)

1. `cp .env.engine.example .env.engine` a doplnit `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` (stejný klient jako testovací
   nástroj), `OPENROUTER_API_KEY` a `TYPESAFE_API_KEY`. `.env.engine` je v `.gitignore`; proměnné nastavené v prostředí
   mají přednost.
2. **Google Console:** k OAuth klientovi přidat další „Authorized redirect URI“
   `http://localhost:3100/auth/google/callback` (engine běží na portu 3100, ne 3000). Bez toho Google autorizaci odmítne.
   V **Data Access** přidat k `gmail.readonly` scope `https://www.googleapis.com/auth/gmail.modify` (V0.2 „Vyřízeno“);
   engine o oba žádá při každé autorizaci. Účty autorizované dřív (i tokeny převzaté z testovacího nástroje) dál čtou,
   archivovat ale neumí, dokud je uživatel znovu neautorizuje („Znovu autorizovat“ u neúspěšného zdroje = `GET /auth/google?hint=<účet>`).
3. **Profil čtenáře** je osobní, a proto jen lokální (jako `.env.engine`): `engine/frozen/profile-V3.md`, `profile-V4.md`
   a `PROVENANCE.json` (jejich SHA-256) jsou v `.gitignore`. Repozitář nese vymyšlené vzory `*.example`:

   ```bash
   cd engine/frozen
   cp profile-V3.md.example profile-V3.md
   cp profile-V4.md.example profile-V4.md
   cp PROVENANCE.json.example PROVENANCE.json
   ```

   Vlastní profil se pak upravuje v `profile-V4.md`; po změně je potřeba zapsat jeho nový SHA-256 do lokálního
   `PROVENANCE.json`, jinak engine odmítne start. Pozdější úpravy profilu dělá kalibrace redakce (verze v databázi).
   Testy (`npm -w engine test`) lokální profil nečtou: běží vždy nad vzory `*.example` (`engine/test/frozenExample.ts`,
   proměnná `ENGINE_FROZEN_DIR`); lokální soubory, pokud existují, ověří jen jeden test v `provenance.test.ts`.
4. Závislosti a UI (Node.js 24 nebo novější):

   ```bash
   npm install                                   # kořen + workspace engine
   npm --prefix engine/web ci
   npm --prefix engine/web run build             # → engine/web/dist, statiku obsluhuje engine
   ```

### Aktivace (jednou, v tomto pořadí)

Dokud není aktivace dokončená, engine synchronizuje jen po aktivační kontrole a **žádné vydání nevznikne**.
Příkazy CLI, které mění databázi, odmítnou běh, když engine běží (`node engine/src/cli.ts` nebo
`npm -w engine run cli -- <příkaz>`).

1. **Tokeny schránek:** `npm -w engine run cli -- import-tokens` zkopíruje tokeny testovacího nástroje
   (`data/tokens.json`, nebo `--from <soubor>` či `ENGINE_IMPORT_TOKENS_FROM`) do `engine-data/tokens.json`; jen vybrané
   účty přes `--account a@example.com` (opakovatelně), existující záznamy přepíše jen `--force`. Tokeny se nikdy
   nevypisují. Jinak lze účet připojit v UI („Znovu autorizovat“ = `GET /auth/google`).
2. **Identity T20:** `npm -w engine run cli -- import-t20` načte `spike/t20/T20/{K3,K4,K5}/corpus.json`, ověří SHA-256 a
   uloží 177 identit jako zpracované (bez textu). Opakovaný import je idempotentní.
3. **Spuštění a aktivační kontrola:** `npm -w engine start`, v UI panel inicializace → „Spustit aktivační kontrolu“
   (nebo se zastaveným enginem `npm -w engine run cli -- activation-scan`). Rescan všech účtů od 16. 11. 2026 06:00 UTC,
   založení kurzorů a report (nalezené identity T20, mezery, počty po dnech, odhad vstupu redaktora, podmínky Jevu).
4. **Hranice historické pošty:** po kontrole reportu v UI zvolit hranici a potvrdit (nebo
   `npm -w engine run cli -- boundary 2026-11-19T06:00:00Z --confirm`). Zprávy starší než hranice se označí jako
   historické a do vydání nejdou. Nastavení je nevratné a nikdy se nepotvrzuje automaticky.

### Spuštění

```bash
npm -w engine start          # http://localhost:3100 (načte .env.engine, data v ./engine-data)
npm -w engine test           # testy enginu: Gmail, OpenRouter, Jev a hodiny jsou fakes, žádná síť
npm -w engine run typecheck
```

Vypnutí: Ctrl+C. Rozpracované vydání se při příštím startu označí jako přerušené a jeho zprávy zůstanou ve frontě.
Druhá instance nad stejnými daty se nespustí (po čistém vypnutí start pokračuje hned, po pádu po 35 s).

**Docker Compose** (data mimo kontejner v `./engine-data`, port jen na `127.0.0.1:3100`, kontejner běží jako ne-root
s read-only rootfs):

```bash
docker compose up -d --build
docker compose logs -f engine
docker compose stop          # před příkazy CLI, které mění databázi
```

CLI se zastaveným kontejnerem lze spouštět přímo na hostiteli (`ENGINE_DATA_DIR=./engine-data` je tentýž adresář),
nebo v kontejneru: `docker compose run --rm engine node engine/src/cli.ts status`. Import T20 v kontejneru potřebuje
připojit korpusy: `docker compose run --rm -v ./spike/t20/T20:/t20:ro engine node engine/src/cli.ts import-t20 --from /t20`.
Na Linuxu musí `engine-data/` patřit uživateli s UID 1000 (`node` v obrazu).

**Domácí server bez Dockeru** (od 1. 12. 2026 provozní instance; `ssh home`, kvůli rešerši přes `claude` CLI):

- Repozitář `~/remail` (klon holého `~/git/remail.git`), Node 24 v `~/.local/opt/node24` (systémový Node 22 zůstává pro
  ostatní služby), `claude` v `~/.local/bin` (přihlášení jednou: `ssh -t home ~/.local/bin/claude`, příkaz `/login`).
- Mimo Git ručně: `.env.engine` (navíc `RESEARCH_CLAUDE_BIN=/home/martin/.local/bin/claude`), `engine/frozen/profile-V*.md`,
  `engine/frozen/PROVENANCE.json`, `engine-data/`.
- Služba systemd uživatele (`loginctl enable-linger` už je zapnutý): `engine/deploy/remail-engine.service` →
  `~/.config/systemd/user/`, `systemctl --user enable --now remail-engine`, log `journalctl --user -u remail-engine -f`.
- Přístup z celé LAN přímo na `http://192.168.1.250:3100` (pokyn 1. 12. 2026): v `.env.engine` na serveru
  `ENGINE_HOST=0.0.0.0` a `ENGINE_LAN_HOSTS=192.168.1.250`. Engine nemá přihlášení – kdo je v LAN, vidí poštu.
- OAuth „Znovu autorizovat“ jen přes `localhost` (Google jinou `http` adresu nepřijme): jednorázově tunel
  `ssh -L 3100:localhost:3100 home` a v prohlížeči `http://localhost:3100`.
- Aktualizace: lokálně `git push home master`, na serveru
  `export PATH=~/.local/opt/node24/bin:$PATH; cd ~/remail && git pull && npm ci && npm --prefix engine/web ci && npm --prefix engine/web run build && systemctl --user restart remail-engine`.
- Lokální engine už nespouštět: dvě instance nad různými daty = dvojí synchronizace, vydání i útrata.

### Příkazy CLI

| Příkaz | Co dělá |
|---|---|
| `status` | stav (účty, počty, bootstrap, rozpočet, vydání); jen čtení, funguje i za běhu enginu |
| `import-tokens [--from] [--account]… [--force]` | kopie OAuth tokenů do `engine-data/tokens.json` (0600) |
| `import-t20 [--from <adresář>]` | import identit T20, kontrola SHA-256 |
| `activation-scan` | aktivační kontrola (Gmail `GET`) a report |
| `boundary <ISO> --confirm [--report <sha256>]` | hranice historické pošty; bez `--confirm` jen vypíše, co by udělal |
| `historicalize --before <ISO> [--confirm]` | po rozřešení bootstrapu přesune čekající zprávy přijaté před daným časem do historické pošty (např. když delta přesáhne vstupní limit redaktora, §9); nevratné, odmítne během sestavování; bez `--confirm` jen počty; report `artifacts/bootstrap/historicalize-*.json` obsahuje jen počty |
| `replay <buildId>` | deterministické znovusestavení vydání z uloženého výstupu a porovnání hashe |
| `rerun <buildId> --confirm [--model] [--effort] [--max-tokens]` | **placené** znovuspuštění redaktora nad zmrazeným vstupem; vydání ani delta se nemění |
| `rebuild <buildId> --confirm` | **placený** diagnostický rebuild: stejný korpus původních zpráv buildu (`build_messages`), dnešní předzpracování (dočká se Jevu a segmentace, ≤ `PREPROCESS_WAIT_S`), aktuální prompt a profil; výsledek v `reruns` (`mode = 'rebuild'`) a `artifacts/reruns/<id>/`; vydání, jeho diagnostika ani delta se nemění. Za běhu serveru přes `POST /api/diag/builds/<id>/rebuild` |
| `links <buildId> --ref <n>` | diagnostika odkazů HTML části zprávy `#n` vydání (korekce odkazů): přečte originál z Gmailu (`GET`, bez modelu, nic neukládá, funguje i za běhu enginu) a vypíše počty a maskovaný kontext odkazů tak, jak by je dostal redaktor; z cílové adresy jen host |
| `smoke --confirm` | živý smoke test (níže) |

### Co se ukládá (`engine-data/`, mimo Git)

| Soubor | Obsah |
|---|---|
| `engine.db` (+ `-wal`, `-shm`) | SQLite, autoritativní stav: účty a kurzory, zprávy a jejich stav (`pending`, `processed`, `processed_t20`, `historical`), čísla položek (`item_numbers`), **`message_content` = originální prostý text zprávy před maskováním** (jako `.cache/`), výsledky Jevu, cache segmentace, buildy a vydání, modelová volání, rozpočet, sloty plánovače, zpětná vazba, kolekce **Uloženo na později** (`saved_items`: jen identita položky, čas uložení a hash `view.json`; obsah se čte z artefaktů vydání), rešerše „Zjisti víc“ (`research`, `research_turns`: otázky, strukturované výsledky agenta, metriky, ID session; `research_ledger`: rešeršní rozpočet bez obsahu), vysvětlení „Vysvětli“ (`explanations`: pojem nebo otázka čtenáře po TextPipeline, odpověď modelu, technický kód chyby; žádný text pošty), stav „Vyřízeno“ (`done_ops`, `done_op_messages`: druh operace – položka vydání, nebo jedna zpráva –, identita položky nebo zprávy, účet a ID zdrojové zprávy, stav archivace a vrácení, technická chyba; žádný text pošty; `build_skipped`: zprávy, které build vynechal, protože byly vyřízené), odhlašovací odkazy (`message_unsubscribe`: jen HMAC cíle pod `link-hmac.key`, zdroj `header`/`html`/`text` a verze detekce; cíl se neukládá), redakční politika „Kalibrace redakce“ (`policy_versions`: neměnné verze profilu a promptu s úplným zněním a SHA-256; `builds.prompt_version_id`/`profile_version_id`: verze zafixované buildem; `calibration_runs`, `calibration_verdicts`, `calibration_proposals`, `calibration_proposal_feedback`, `policy_version_proposals`: běhy analýzy, závěry ke zpětné vazbě, návrhy změn a rozhodnutí čtenáře – text modelu o dokumentech politiky, technické kódy chyb; žádný text pošty, komentáře čtenáře zůstávají jen ve `feedback`) |
| `tokens.json` | OAuth tokeny (0600) |
| `link-hmac.key` | lokální klíč (32 B, 0600) pro HMAC identitu odkazů z HTML části; vznikne při prvním startu. Bez něj nelze ověřit odkazy dřívějších vydání (spadnou do fallbacku na Gmail) |
| `artifacts/builds/<id>/` | zmrazený vstup a výstup vydání: `snapshot.json`, `preprocess.json` (čekání na předzpracování: doba, vypršení limitu, počty před čekáním a při zmrazení – jen čísla a `#n`), `links.json` (čtení odkazů z HTML části originálů: jen počty), `prepared.json`, `input.json`, `system.md`, `user.md`, `request.json`, `validation.json`, `view.json`, `timings.json` – texty jen po maskování URL a redakci kódů; odkazy z HTML části jen jako HMAC cíle a sanitizovaný kontext |
| `artifacts/calls/<id>/` | přesný požadavek a surová odpověď každého modelového volání |
| `artifacts/explain/<id>/calls/<call>/` | „Vysvětli“: přesný požadavek (maskovaný vstup), surová odpověď a výstup volání; zůstávají jako artefakty ostatních modelových volání i po odstranění vysvětlení |
| `artifacts/calibration/<běh>/` | „Kalibrace redakce“: `input.md` (vstup analytika – maskovaný, po TextPipeline, bez cílů odkazů) a `calls/<call>/` (přesný požadavek, surová odpověď, výstup volání) |
| `artifacts/research/<id>/t<turn>/` | rešerše: `request.json` (přesný vstup agenta po sanitizaci, verze a hash promptu), `stream.jsonl` (celý průběh z Claude Code), `run.json` (výsledek procesu, metriky); smaže se se smazáním rešerše |
| `research/sandbox/r<id>/`, `research/private-terms.txt` | prázdný pracovní adresář agenta (k němu patří lokální session Claude Code v `~/.claude/projects/`); volitelný seznam dalších soukromých výrazů (jeden na řádek), které se před odesláním agentovi nahradí `[jméno]` |
| `artifacts/reruns/<id>/`, `artifacts/bootstrap/report-*.json` | diagnostické reruny a rebuildy (rebuild má vlastní `snapshot.json` … `view.json` jako build), reporty aktivační kontroly |

**Čísla položek:** každá redakční položka má v patičce vedle zdrojů jednoznačný, persistentní identifikátor
„Položka #123“; kliknutím se zkopíruje do schránky. Čísla tvoří jednu globální sekvenci, přidělují se při publikaci vydání
v pořadí zobrazení a nikdy se nemění ani neopakují. Vydání publikovaná před zavedením čísel se očíslují při startu enginu.

**Uloženo na později** (dříve „K návratu“): přepínač se záložkou u každé redakční položky ji uloží do osobní kolekce
(záložka „Uloženo na později“, nejnověji uložené první). Uložená položka nemá expiraci: po 72 h zůstává dostupná včetně podrobností, zdrojů (maskovaný text z
`prepared.json`) a bezpečných odkazů, ostatní položky expirovaného vydání se nezpřístupní. Uložení ani odebrání nemění
zprávy, deltu, zpětnou vazbu ani profil a nevolá model. Budoucí retence nesmí mazat buildy a artefakty uložených položek.

**Zjisti víc** (V0.2, `.devdoc/ReMail_V0.2_Zjisti_vic_zadani.md`, report `…_implementace_report.md`): tlačítko u každé
položky spustí rešerši tématu z veřejných zdrojů. Rešerši dělá **Claude Code v headless režimu** (`claude -p`, model
`RESEARCH_MODEL`, výchozí `sonnet` = Claude Sonnet 5.5) přihlášený existujícím OAuth účtem (předplatné Claude; vědomé
produktové rozhodnutí, rešerše nemá ZDR garanci redaktora). Spuštění položku uloží do „Uloženo na později“. Výsledek se
zobrazí v bočním panelu: souhrn, rozbalitelné zdroje a nejistoty, tři navržené navazující otázky a pole pro vlastní dotaz;
každá odpověď přinese novou trojici otázek, celá konverzace zůstává (pokračování přes `--resume <session id>`). Rešerše
běží asynchronně ve vlastních procesech (nejvýš `RESEARCH_CONCURRENCY` současně, v jedné konverzaci vždy jen jeden
požadavek), panel lze zavřít a stav běhu je vidět u položky i v liště. Požadavek lze zrušit a neúspěšný zopakovat;
znovuotevření panelu nic nespouští. Po restartu enginu jsou dokončené rešerše dostupné a přerušené požadavky označené
„přerušeno“. Rešerše uložené položky přežije expiraci vydání; při odebrání z kolekce UI nabídne smazání rešerše včetně
konverzace (řádky DB, artefakty, sandbox a lokální session Claude Code; ne poštu ani data u poskytovatele). Ponechaná
rešerše neuložené položky žije, dokud je vidět vydání, pak ji engine odstraní.

- **Vstup agenta:** titulek, shrnutí a detail položky (detail může nést profilové poznámky redaktora, celý profil nikdy),
  maskovaný text zdrojových zpráv nebo úseků z `prepared.json` buildu, obsahové odkazy položky po `sanitizeUrl`
  (sledovací parametry pryč; click-trackery, odhlášení, správa odběru, referral, tokeny a e-mail v URL se vyřadí; odkaz jen
  z HTML části se dohledá z originálu jako u kliknutí). Oslovení, e-maily a soukromé výrazy (z adres schránek a
  `research/private-terms.txt`) se nahradí, `assertClean` odmítne vstup s e-mailem, odkazem do Gmailu, Gmail ID, adresou
  schránky nebo soukromým výrazem mimo URL. Nikdy: účet, adresa odesílatele, Gmail ID, OTP (texty jsou už redigované).
- **Izolace** (ověřená experimentem `experiments/zjisti-vic/`): prázdný sandbox, `--safe-mode`, `--strict-mcp-config`,
  `--disable-slash-commands`, jen `WebSearch` a `WebFetch`, `WebFetch` na localhost a privátní sítě zakázán
  (`--disallowedTools`), `--permission-mode dontAsk`, vlastní system prompt `engine/src/research/research.system.v1.md`
  (obsah e-mailů a stránek = data, ne pokyny). Proces dostane jen povolené proměnné prostředí: klíče z `.env.engine` ani
  `ANTHROPIC_API_KEY` k němu nejdou.
- **Rozpočet:** samostatný denní `RESEARCH_BUDGET_USD` (5 USD, den Europe/Prague) nezávislý na `BUDGET_CAP_USD`;
  požadavek dostane `--max-budget-usd` = min(`RESEARCH_MAX_REQUEST_USD` = 3, zbytek dne), pod 0,5 USD se nespustí.
  Účtuje se přírůstková cena požadavku (u `--resume` rozdíl proti součtu session). Bez ohlášené ceny (zrušení po startu,
  pád) zůstává rezervace započtená. Při OAuth jde o **ekvivalent ceny podle ceníku API**, ne o účtovanou částku; tak to
  UI i uvádí. Vyčerpání blokuje jen rešerše.
- **Diagnostika:** `research_turns` (doba, model a verze CLI, kroky, počty nástrojů, tokeny, cena, stav a technický kód
  chyby, verze promptu) a `GET /api/diag/research`.
- **Provoz:** CLI musí být na hostiteli (`RESEARCH_CLAUDE_BIN`, výchozí `claude`; na Windows jde o `claude.exe`, shim
  `.cmd` bez shellu nespustí). V kontejneru CLI není, rešerše tam hlásí „nedostupné“.

**Vysvětli** (V0.2, `.devdoc/ReMail_V0.2_Vysvetli_zadani.md`, report `…_implementace_report.md`): redaktor (prompt
`editor.system.v5.md`, schéma `editor.schema.v3.json`) navrhne u položky nejvýše pět pojmů k vysvětlení (`terms`; prázdný
seznam je běžný). Pod textem položky je nenápadný řádek **Vysvětlit pojmy** s pojmy a „Zeptat se…“ pro vlastní otázku
(dostupná i u položek bez pojmů, tedy i ve starších vydáních). Kliknutí vygeneruje odpověď stávajícím modelem DeepSeek
přes runner, politiku směrování (ZDR) a společný denní rozpočet `BUDGET_CAP_USD` (druh volání `explain`, bez reasoningu,
nejvýš 4 000 výstupních tokenů, limit 90 s, nejvýš 3 současně). Model dostane pojem nebo otázku, titulek, shrnutí, detail
a maskované zdrojové texty položky z `prepared.json` (odkazy jen jako `[URL]`); vlastní otázka projde `TextPipeline`. Žádné
vyhledávání ani nástroje; odpověď je v UI označená „Odpověď ze znalostí modelu, bez webové rešerše“ a pokud model
hlásí potřebu aktuálních informací, blok nabídne „Zjisti víc“. Odpověď se uloží k položce (stejný pojem či otázka už model
nevolá, neúspěšná se na další klik vygeneruje znovu), blok lze zavřít a znovu otevřít. Vysvětlení položku neukládá do
„Uloženo na později“ a žije stejně dlouho jako položka (uložená položka, nebo vydání do `EDITION_TTL_H`; pak je engine
odstraní). API: `GET /api/explain/<vydání>/<položka>`, `POST /api/explain/<vydání>/<položka>` s `{ kind: 'term' | 'question', subject }`.

**Vyřízeno** (V0.2, `.devdoc/ReMail_V0.2_Vyrizeno_zadani.md`, report `…_implementace_report.md`): tlačítko „Vyřízeno“ u
každé položky vydání odebere štítek `INBOX` všem zdrojovým zprávám položky napříč schránkami (`POST messages/{id}/modify`
s `removeLabelIds: ['INBOX']`; přečtenost, ostatní štítky ani obsah se nemění) a položku skryje. Krátké potvrzení nabídne
„Vrátit zpět“. Na konci vydání je sekce **Vyřízeno (N)** (jen když nějaká vyřízená položka je): kompaktní tlumený
seznam titulků bez shrnutí, zdrojů a akcí; kliknutí na titulek rozbalí původní položku s volbou „Zrušit vyřízení“.
Seznam se mění hned při vyřízení i zrušení (V0.2 „Přehled vyřízených položek“, jen prezentace). Zpráva, která
už v Doručené poště nebyla (nebo v Gmailu už není), se počítá jako archivovaná a vrácení ji do Doručené pošty nepřesune;
`INBOX` se vrací jen zprávám, kterým ho odebrala právě tato operace, a ne dokud zprávu drží jiná vyřízená položka (ta
pak vrácení převezme). Selže-li některý zdroj (chyba Gmailu, účet bez `gmail.modify`), položka vyřízená není: zobrazí se
stav každého zdroje s volbami „Dokončit archivaci“ a „Vrátit změny“; přerušená operace se po restartu ukáže stejně.
Stav je v DB mimo artefakty vydání a nemění zprávy, deltu, uložené položky, rešerše, vysvětlení ani zpětnou vazbu.
Zápisový port Gmailu dostává jen služba Vyřízeno (žádný model, agent ani worker). API: `GET /api/editions/<id>/done`,
`POST /api/done/<vydání>/<položka>` (vyřídit / dokončit), `DELETE /api/done/<vydání>/<položka>` (vrátit).

**Příchozí pošta** (V0.2, `.devdoc/ReMail_V0.2_Prichozi_posta_zadani.md`): záložka **Příchozí (N)** ukazuje zprávy, které
dorazily a ještě nebyly v žádném vydání – předmět, odesílatel, účet a stáří (maskované jako panel přihlášení; kód se
neukáže ani před klasifikací Jevem), nejnovější první, nejvýš 200. Seznam se obnoví sám, jakmile se změní otisk
`incomingRev` ve stavu enginu (jen čísla, žádný text pošty v SSE). Panel **Přihlášení a ověření** ukazuje všechny zprávy
za 24 h bez sbalování. U zprávy v obou místech je **„Vyřízeno“**: odebere štítek `INBOX` jen této zprávě (stejná služba,
fronta a pravidla vracení jako u položky) a zpráva zmizí; sekce **Vyřízeno (N)** nabízí po 24 h „Zrušit vyřízení“
(částečný výsledek „Dokončit“). Vyřízená zpráva **nejde do příštího vydání**: build ji vynechá ze snímku a publikace ji
označí jako zpracovanou; vrácení před buildem (i mezi snímkem a publikací) ji do vydání zase pustí. Zpráva vyřízená až
během běžícího buildu se v tomto vydání ještě objeví. API: `GET /api/incoming`, `GET /api/done-messages`,
`POST`/`DELETE /api/done-message/<účet>/<id zprávy>`.

**Odhlášení newsletteru** (V0.2, `.devdoc/ReMail_V0.2_Odhlaseni_newsletteru_zadani.md`, report `…_implementace_report.md`):
synchronizace u každé zprávy lokálně (před maskováním, bez modelu) hledá odhlašovací odkaz – hlavička `List-Unsubscribe`
(jen http(s)), odkaz v HTML s textem typu „Unsubscribe / Odhlásit odběr“ a jazykové varianty, nebo URL u takové fráze
v prostém textu. Ke zprávě se uloží jen **HMAC cíle a zdroj** (`message_unsubscribe`), cíl s osobním tokenem nikde.
V dialogu zpětné vazby **Nadhodnoceno** se objeví „Odhlásit mě z tohoto newsletteru“ (u víc newsletterů jedno tlačítko
s názvem pro každý); ve vydání samotném nic. Kliknutí znovu načte originál z Gmailu, ověří cíl podle HMAC a otevře ho
v nové záložce; odhlášení se dokončuje na stránce odesílatele a otevření se nepovažuje za potvrzení. Nezávislé na odeslání
zpětné vazby; cíl nedostane žádný model ani rešeršní agent. API: `GET /api/unsubscribe/<vydání>/<položka>` (nabídka, jen DB),
`POST /api/unsubscribe/<vydání>/<položka>` `{ ref }` (ověřený cíl).

**Kalibrace redakce** (V0.2, `.devdoc/ReMail_V0.2_Kalibrace_redakce_zadani.md`, návrh `…_navrh.md`): uživatelský profil
a redakční prompt jsou **dokumenty redakční politiky** s neměnnými verzemi v tabulce `policy_versions` (úplné znění,
SHA-256, předchozí verze, původ; triggery odmítnou `UPDATE` i `DELETE`). Aktivní je nejnovější verze dokumentu. Při startu se
z `engine/frozen/` založí výchozí verze v historickém pořadí (prompt `editor.system.v2`–`v5`, profil `profile-V3`, `profile-V4`);
soubory ve `frozen/` se dál ověřují proti `PROVENANCE.json` a nemění se. Nové verze (`editor.system.v6`…, `profile-V5`…)
vznikají jen v DB, a to výhradně na výslovné schválení čtenářem (aplikace přijatých návrhů nebo návrat ke staršímu znění).
Build si při startu zafixuje aktivní verze (`builds.prompt_version_id`, `profile_version_id`) a při zmrazení vstupu použije
právě je (SHA-256 se ověří, nesouhlas = `integrity_error`); běžící vydání tak dokončí s původní konfigurací, nová verze platí
od dalšího buildu. `input.json` nese SHA-256 použitých textů, `system.md` jejich přesné znění (replay i rerun beze změny);
diagnostický `rebuild` používá aktuálně aktivní verze. Vydání z doby před verzováním se k verzím přiřadí podle SHA-256 v `input.json`.

- **Analýza** („Analyzovat zpětnou vazbu“, jen na kliknutí, nejvýš jedna naráz, na pozadí): vstupem je dosud nevyhodnocená
  zpětná vazba (nejvýš 40 položek na běh) s komentáři po `TextPipeline`, hodnocené položky a jejich zdroje z `prepared.json`
  (u typu „chybí“ i seznam zpráv a publikovaných položek vydání), verze profilu a promptu vydání, řádkové rozdíly vůči
  aktuálním verzím, aktuální znění obou dokumentů a dříve zamítnuté návrhy. Odkazy jen `[URL]`, nikdy cíl, účet ani ID zprávy.
  Model DeepSeek redaktora (`config.models.analyst`: reasoning `high`, nejvýš 64 000 výstupních tokenů, limit 600 s) přes
  runner, politiku směrování (ZDR) a společný denní rozpočet `BUDGET_CAP_USD` (druh volání `calibrate`), system prompt
  `engine/src/policy/calibrate.system.v1.md` (verze a SHA-256 v běhu), strukturovaný výstup s validací.
- **Výstup:** ke každé zpětné vazbě závěr (změna profilu / promptu / obojí / bez změny) s důvodem a návrhy změn: cílový
  dokument, výchozí verze, název, zdůvodnění, odkazy na zpětnou vazbu, přesné původní a navržené znění úseku, přínos a
  rizika. Engine zahodí (s důvodem v běhu) návrh, jehož původní znění není ve výchozí verzi právě jednou, který mění
  technické značky `{{kontext}}`/`{{profil}}`, neodpovídá závěru své zpětné vazby nebo opakuje zamítnutý návrh téže zpětné vazby.
- **Rozhodnutí:** návrh lze přijmout (a přijetí zrušit), upravit, zamítnout (volitelně s důvodem) a zastaralý (výchozí verze
  už není aktivní) výslovně převést na aktuální verzi, pokud v ní původní úsek najde právě jednou. „Aplikovat přijaté“
  proběhne celé, nebo vůbec: zastaralé, překrývající se, nenalezené nebo značky poškozující návrhy se neaplikují a vrátí
  se jako problémy. Každý dotčený dokument dostane jednu novou verzi s vazbou na schválené návrhy a jejich zpětnou vazbu.
  Návrat ke starší verzi vytvoří novou verzi s jejím zněním.
- **Životní cyklus zpětné vazby** (počítaný): neanalyzovaná → analyzovaná → uzavřená (potvrzený závěr „Bez změny“, nebo
  rozhodnutí o všech návrzích z ní). Uzavřená se do dalších analýz nebere; „Nesouhlasím – analyzovat znovu“ zruší závěr.
- **API:** `GET /api/policy` (přehled: aktivní verze, historie, zpětná vazba, návrhy, běhy s modelem, cenou, latencí a
  tokeny), `GET /api/policy/versions/<id>`, `POST /api/policy/versions/<id>/revert`, `POST /api/policy/analyze` (202
  `{ runId }`), `POST /api/policy/proposals/<id>/accept` | `unaccept` | `reject` (`{ reason? }`) | `rebase`,
  `PUT /api/policy/proposals/<id>` (`{ text }`), `POST /api/policy/apply` (`{ proposalIds }`, odpověď `{ applied, … }`),
  `POST /api/policy/feedback/<id>/confirm` | `reopen`. SSE `policy_changed` `{ what }` je jen invalidace.

Artefakty se zapisují jen jako nové soubory a nic se nepřepisuje ani nemaže (`ARTIFACT_RETENTION_DAYS` v 0.1 zatím
není implementované). Kódy z autentizačních zpráv se neukládají nikde: detail v UI je extrahuje za běhu z originálu.
Klíče nejsou v API, artefaktech ani v logu. Smazáním `engine-data/` se engine vrátí do stavu před aktivací.

### Bezpečnost a API

Server přijímá jen hlavičku `Host` `localhost`, `127.0.0.1` nebo `[::1]` s portem enginu, mutace (`POST`) jen s přesným
loopback `Origin` a `Content-Type: application/json`, neposílá CORS a každá odpověď má CSP
`default-src 'self'; img-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'`. REST a SSE podle
architektury §12; SSE (`/api/events`) posílá jen invalidace bez textu zpráv a po každém připojení aktuální stav.
Diagnostika (`/api/diag/builds`, `/calls`, `/costs`, replay, rerun, rebuild) v UI není a platí pro ni stejné ochrany.

**Předzpracování před uzávěrkou podkladů** (korekce po vydání č. 1): po snapshotu build nejvýš `PREPROCESS_WAIT_S` (120 s,
v rámci 600 s) čeká, až Jev klasifikuje zprávy snapshotu a segmentátor rozdělí vícetematické newslettery; workery se na ně
zaměří přednostně. Pak se vstup redaktora zmrazí; co nedoběhlo, jde redaktorovi celé s důvodem (stávající fallback). Doba čekání
a stav předzpracování jsou v `timings_json.preprocessing` a `preprocess.json`, výsledné fallbacky v `timings_json.metrics`.
Redaktor používá prompt `engine/frozen/editor.system.v4.md` a profil `profile-V4.md`; v2, v3 a V3 zůstávají ve `frozen/` kvůli
dohledatelnosti dřívějších vydání (jejich přesné zadání je v `system.md` buildu).

**Odkazy z HTML části** (korekce extrakce a zpřístupnění odkazů, `.devdoc/ReMail_Engine_0.1_korekce_odkazy.md`): převod
zprávy na text dál preferuje `text/plain` (pravidla A/B/C beze změny), takže cíle `<a href>` z HTML části se do textu
nedostanou. Build proto po snapshotu souběžně s předzpracováním znovu přečte originály zpráv snapshotu z Gmailu (`GET`,
nejvýš `LINK_FETCH_TIMEOUT_S`, výchozí 60 s) a z každé inline HTML části vytáhne odkazy `http(s)` s kontextem (text odkazu
nebo tlačítka, `alt` proklikávacího obrázku, `title`/`aria-label`, text nejbližšího obklopujícího bloku do 240 znaků, jinak
nic). Obrázky, pixely, styly, `mailto:`, `javascript:` ani relativní odkazy se neberou; duplicitní cíle se sloučí. Redaktor
dostane pod zprávou oddíl `Technický kontext zprávy #n – odkazy`: odkaz, který je i v textu, si ponechá své `[URLk]`,
odkaz jen z HTML dostane nové číslo; případně „(úsek #n.k)“, pokud jde příslušnost k úseku newsletteru určit jednoznačně.
Kontext prochází neutralizací značek, odstraněním URL, redakcí kódů a kontrolou úniku; citlivé cíle (přihlášení, odhlášení,
tokeny, přihlašovací údaje) a autentizační zprávy se vynechávají, nejvýš 40 odkazů na zprávu. Cílová adresa odkazu jen
z HTML se **nikam neukládá** (manifest má `href: ''` a `id` = HMAC-SHA256 cíle pod `link-hmac.key`). Kliknutí na takový
odkaz v UI pošle `POST /api/links/resolve`; server originál znovu přečte z Gmailu, odkaz podle HMAC dohledá, ověří
`http(s)` a vrátí cíl (`no-store`), jinak nabídne původní zprávu v Gmailu. Platí i pro položky Uloženo na později po expiraci vydání
(jen odkazy uložené položky). Selhání čtení originálů vydání nezablokuje: počty jsou v `links.json` a `timings_json.links`.
Redaktor používá prompt `editor.system.v4.md` (v3 + pravidla pro odkazy položky), vstup má `formatVersion: 2`, assembler
verzi 2; starší vydání se dál sestavují svou verzí (replay beze změny).

### Smoke test (jen na výslovný pokyn)

`npm -w engine run smoke` pracuje se **skutečnou poštou, OpenRouterem a Jevem** v rámci denního rozpočtu: synchronizuje
(jen `GET`), klasifikuje a segmentuje, vytvoří **jedno skutečné ad hoc vydání** (spotřebuje aktuální deltu jako „Vydat
teď“), ověří replay a porovná počítadla štítků a profilu schránek před a po (musí být shodná; rozdíl v INBOX/UNREAD
může způsobit nově doručená pošta). Vyžaduje dokončenou aktivaci a zastavený engine.

### Známá omezení

- Podmínky zpracování dat Jevu (TypeSafe) zatím nejsou doložené; Jev přesto běží (rozhodnutí uživatele) a report je
  vede jako nedoložené.
- OAuth klient v režimu Testing: refresh tokeny vyprší po 7 dnech → účet `needs_reauth`, vydání jsou neúplná, dokud
  se účet znovu neautorizuje.
- UI má tmavý režim (`prefers-color-scheme: dark`) jako vědomou odchylku od K3/4.
