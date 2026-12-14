# GymPass Ledger: cyfrowe karnety na siłownię

Rozproszony system zarządzania cyfrowymi aktywami. Aktywem jest **cyfrowy karnet (jednorazowe wejście) na siłownię**.

Projekt na *Kryptowaluty i technologie blockchain*. Realizuje **ścieżkę A** (własny system rozproszony).
Cel to **5,0 (R1–R14)**.

## Authors
- Karolina Glaza [GitHub](https://github.com/kequel)
- Patryk Przybysz [GitHub](https://github.com/TODO)
- Kacper Doga [GitHub](https://github.com/TODO)

Każdy karnet ma pola `uuid`, `owner`, `status: ACTIVE | REDEEMED`. Znaczenie operacji w tej domenie:

| operacja | w domenie siłowni |
|---|---|
| `ISSUE` | siłownia (**Issuer**, jedyny uprawniony klucz) wystawia karnet klientowi, np. po zakupie |
| `TRANSFER` | właściciel odstępuje karnet innej osobie (podarowanie / odsprzedaż) |
| `REDEEM` | wykorzystanie karnetu przy wejściu na siłownię; potem karnetu nie da się użyć ponownie ani przekazać |

W kodzie i CLI używamy neutralnego słowa „asset” (`./asset issue …`): asset = karnet.

- **Zero zależności.** Wystarczy Node.js ≥ 20 (testowane na 26). Bez `npm install`, bez Dockera, bez internetu.
  Ed25519, SHA-256 i HTTP pochodzą z biblioteki standardowej Node.
- **3 niezależne węzły** to 3 osobne procesy. Każdy ma **własny trwały stan** (`data/A/`, `data/B/`, `data/C/`)
  i **własne API HTTP** (porty 7001/7002/7003). Nie ma żadnej współdzielonej bazy.
- Interfejsy: CLI `./asset` (portfel + operacje), panel WWW na każdym węźle (http://127.0.0.1:7001 itd.),
  niezależny weryfikator `./verify`.

## Szybki start

```bash
./cluster reset        # czysty stan: kasuje data/ i wallets/, tworzy klucz emitenta (Issuer) i genesis
./cluster start        # uruchamia węzły A, B, C w tle (logi: data/<X>/node.log)
./asset user create Alice
./asset user create Bob
./asset user create Charlie
./asset issue Alice --label A1
./asset show A1
./cluster status
```

Pełny automatyczny przebieg T1–T14 z asercjami (próba generalna przed prezentacją; **zeruje stan**):

```bash
npm test               # albo: node test/e2e.js  -> na końcu "ALL TESTS PASSED"
```

Scenariusz prezentacji krok po kroku (polecenia do wpisania + oczekiwany wynik) jest w **[DEMO.md](DEMO.md)**.

## Polecenia

| polecenie | opis |
|---|---|
| `./cluster reset` | czysty stan testowy |
| `./cluster start [A B C]` / `./cluster stop [A B C]` | start / **kill -9** (symulacja awarii) węzłów |
| `./cluster status` | stan każdego węzła: liczba operacji, `stateHash`, łączność z peerami |
| `./cluster partition "A\|B,C"` / `./cluster heal` | podział sieci na grupy / przywrócenie łączności |
| `./cluster mode cp\|ap` | tryb zapisu (domyślnie `cp`) |
| `./asset user create <Name>` | generuje parę kluczy **lokalnie** (`wallets/<Name>.json`) i rejestruje użytkownika |
| `./asset issue <User> --label A1` | utworzenie aktywa (podpisuje emitent) |
| `./asset show\|owner\|history <A1>` | stan / właściciel / pełna historia (asset = etykieta, uuid albo prefiks uuid) |
| `./asset transfer <A1> <ToUser> --as <User>` | transfer podpisany kluczem `User` |
| `./asset redeem <A1> --as <User>` | wykorzystanie |
| `--unsigned`, `--sign-with <Other>` | próby bez podpisu / z podpisem innego użytkownika (T7) |
| `--save f.json` / `--out f.json` | zapisz dokładną podpisaną operację (i wyślij) / tylko przygotuj, nie wysyłaj |
| `./asset submit f.json [--node X]` | wyślij ponownie dokładnie tę samą operację (T8, T13, T14) |
| `./asset race f1.json@A f2.json@B` | wyślij dwie operacje **równocześnie** do dwóch węzłów |
| `./asset compare <A1>` | odczyt aktywa bezpośrednio z każdego węzła + porównanie |
| `./asset export > log.jsonl` | eksport całego podpisanego dziennika |
| `./verify data/A data/B data/C --asset A3` | niezależna weryfikacja kryptograficzna z surowych plików |

Opcje globalne: `--node A|B|C` (bez tej opcji CLI wybiera pierwszy działający węzeł, czyli automatyczny failover), `--json`.
Każda operacja wypisuje `RESULT: SUCCESS` albo `RESULT: REJECTED – <powód>`, a zaraz po niej aktualny stan aktywa.

## Architektura

```
  wallets/Alice.json ── klucz prywatny Ed25519 (tylko po stronie klienta)
        │ podpisuje {type, asset, prev, to, signer, ts}
        ▼
  ./asset (CLI) ──HTTP──▶ węzeł A ◀──push / pull (anti-entropy co 1 s)──▶ węzeł B ◀──▶ węzeł C
                         data/A/ops.jsonl                                 data/B/…        data/C/…
```

1. **Operacja** to `{ body, sig }`. `sig` jest podpisem Ed25519 kanonicznego JSON-a `body` (posortowane klucze).
   `opId = SHA-256(canon(body))` służy jako unikalny identyfikator operacji.
2. **Łańcuch hashy per aktywo.** `TRANSFER` i `REDEEM` mają pole `prev`, czyli `opId` operacji, na której stanie zostały zbudowane.
   Historia aktywa to `ISSUE → … → REDEEM`, połączona hashami jak w blockchainie, tylko per aktywo.
3. **Stan jest czystą funkcją zbioru operacji** (`computeState`, `src/ledger.js`). Węzły replikują *zbiór podpisanych operacji*
   (grow-only set). Dwa węzły z tym samym zbiorem zawsze wyliczą identyczny stan, niezależnie od kolejności,
   w jakiej operacje do nich dotarły. `stateHash` pozwala porównać stany jednym spojrzeniem.
4. **Deterministyczna reguła konfliktu.** Jeśli kilka poprawnie podpisanych operacji wskazuje ten sam `prev`
   (ten sam stan początkowy), kanoniczna jest operacja z **najmniejszym `opId`**. Pozostałe dostają status
   `SUPERSEDED` (są widoczne w `history` jako konflikty). Rozstrzyga reguła, nie człowiek.
5. **Replikacja.** Po przyjęciu operacji węzeł natychmiast wysyła ją do peerów (push). Dodatkowo co 1 s każdy węzeł pobiera
   zbiór operacji od każdego osiągalnego peera (pull / anti-entropy). Węzeł po restarcie albo po końcu partycji sam dociąga brakujące operacje.
6. **Tryb `cp` (domyślny), czyli quorum.** Operacja klienta zostaje przyjęta dopiero, gdy trafi do większości (2 z 3) węzłów.
   Podczas partycji mniejszość (`A | B,C`, czyli węzeł A) odpowiada `REJECTED – NO_QUORUM`. Na to wymaganie wprost pozwalają
   („część systemu odmawia przyjęcia operacji”). Wybieramy spójność zamiast dostępności.
   **Tryb `ap`** przyjmuje zapis po obu stronach partycji. Po jej końcu reguła z p. 4 deterministycznie scala stan, więc trwały split-brain nie występuje.
   Pokazujemy oba tryby.
7. **Partycja sieci** jest wymuszana w warstwie sieciowej węzłów. Węzeł nie wysyła niczego do odciętych peerów i odrzuca (HTTP 503)
   każde żądanie peer-to-peer od nich. Klient może dalej rozmawiać z każdym węzłem. Dzięki temu da się wykonać T14,
   czyli wysłać T1 do A i T2 do B w trakcie podziału. Komunikacja między węzłami wymaga tokenu klastra (`x-cluster-token`).

## Mapowanie wymagań na implementację

| Wym. | Jak spełnione | Gdzie w kodzie |
|---|---|---|
| R1 | `ISSUE` z losowym `uuid` (`crypto.randomUUID`), właściciel = wskazany użytkownik, status `ACTIVE`; ISSUE podpisuje emitent z genesis | `bin/cli.js` (`issue`), `src/ledger.js:57` |
| R2 | `./asset owner A1` / `show` / panel WWW | `src/node.js` `/api/assets/:id` |
| R3 | transfer ustawia `owner = to`, pole jest jedno, więc właściciel jest dokładnie jeden | `src/ledger.js` (`computeState`, pętla łańcucha) |
| R4 | `signer ≠ owner` daje `NOT_OWNER`, stan bez zmian | `src/ledger.js:128` `stepError` |
| R5 | `REDEEM` zmienia status na `REDEEMED`, właściciel zostaje | jw. |
| R6 | dla `REDEEMED` każda dalsza operacja daje `ASSET_REDEEMED` | `stepError`, `validateSubmission` |
| R7 | podpis Ed25519 nad kanonicznym `body`. Klucz publiczny = tożsamość (`signer`), węzeł weryfikuje podpis i sprawdza `signer == owner`. Klucz prywatny jest tylko w `wallets/<Name>.json` (chmod 600) po stronie klienta. Węzły (`data/`) nigdy go nie dostają | `src/common.js:41` `verifySignature`, `src/ledger.js:46` `checkAuthenticity` |
| R8 | (a) `opId` = hash treści, więc identyczna operacja daje `DUPLICATE_REPLAY`; (b) `prev` wiąże operację z konkretnym stanem, więc po zmianie stanu stara operacja jest i tak nieważna (`CONFLICT_STALE_STATE`) | `src/ledger.js:149` |
| R9 | `history`: seq, typ, assetId, from (poprzedni właściciel), to, unikalny `opId`, podpisujący, ts, w kolejności łańcucha | `src/ledger.js` `entry()` |
| R10 | `./verify` to **osobna implementacja** (nie importuje `src/`, nie używa API). Czyta surowe pliki `ops.jsonl`, sprawdza każdy podpis, hash i ciągłość `prev`, sam wylicza stan. Sfałszowany wpis jest odrzucany | `verifier/verify.js` |
| R11 | 3 procesy, każdy z własnym `data/X/ops.jsonl`; brak wspólnej bazy | `src/node.js` |
| R12 | awaria jednego węzła: pozostałe 2 mają quorum i działają. Po restarcie węzeł wczytuje swój plik i dociąga resztę (anti-entropy) | `src/node.js:80` `syncOnce` |
| R13 | deterministyczna reguła „najmniejszy `opId` wygrywa” + odrzucenie operacji zbudowanych na nieaktualnym stanie | `src/ledger.js:94-101` |
| R14 | stan = funkcja zbioru operacji, a anti-entropy po połączeniu wyrównuje zbiory, więc wszystkie węzły mają ten sam `stateHash`. W `cp` mniejszość odmawia, w `ap` następuje deterministyczne scalenie | `src/node.js`, `src/ledger.js` |

### Co realizuje nasz kod, a co infrastruktura

Wszystko realizuje nasz kod: replikację, synchronizację, uzgadnianie stanu, autoryzację i ochronę przed replay.
Z gotowych elementów używamy tylko prymitywów kryptograficznych Node.js (`crypto`: Ed25519, SHA-256) i serwera HTTP.

## Świadome ograniczenia (warto znać na pytania prowadzącego)

- **Model zagrożeń: węzły są uczciwe** (crash-fault tolerance, nie BFT). Złośliwy węzeł nie sfałszuje podpisu użytkownika,
  ale mógłby rozgłaszać konfliktujące operacje.
- Reguła „najmniejszy `opId`” oznacza, że w trybie `ap` lub w wyścigu (`race`) odpowiedź `SUCCESS` jest *wstępna*.
  Ostateczny wynik ustala się po synchronizacji. W trybie `cp` przy partycji nie ma tego problemu, bo mniejszość odmawia.
- Anti-entropy przesyła cały zbiór operacji. Przy skali demo to wystarcza; produkcyjnie przesyłałoby się różnice (np. drzewo Merkle).
- Wszyscy użytkownicy demo mają portfele w jednym katalogu `wallets/` na jednej maszynie. Każdy z nich może jednak mieć osobny
  katalog: `WALLET_DIR=/home/alice/.wallet ./asset …`.

## Struktura repozytorium

```
asset, cluster, verify     wrappery CLI
bin/cli.js                 klient użytkownika (portfel, podpisywanie, operacje, compare/race/export)
bin/cluster.js             zarządzanie procesami węzłów, reset, partycja
src/common.js              kanoniczny JSON, SHA-256, Ed25519
src/ledger.js              deterministyczna maszyna stanów + walidacja operacji
src/node.js                węzeł: trwały log, API, replikacja push/pull, quorum, symulacja partycji
src/ui.html                panel WWW węzła (odświeżany co 1 s)
verifier/verify.js         niezależny weryfikator podpisanej historii
test/e2e.js                automatyczny przebieg T1–T14
cluster.json               porty węzłów
```
