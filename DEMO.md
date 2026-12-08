# GymPass Ledger: scenariusz prezentacji T1–T14 (ścieżka A)

Domena: cyfrowe karnety na siłownię. A1–A5 to karnety. `Issuer` to siłownia, `ISSUE` to wystawienie karnetu, `TRANSFER` to odstąpienie go innej osobie, a `REDEEM` to wejście na siłownię (wykorzystanie karnetu).

Każdy krok to polecenie do wpisania i oczekiwany wynik. Polecenia wykonujemy z katalogu głównego repo.
Wynik każdej operacji to wyraźna linia `RESULT: SUCCESS` albo `RESULT: REJECTED – <powód>`, a pod nią
`state now:`, czyli stan aktywa odczytany zaraz po operacji. Spełnia to wymagania 6 i 7.

> **Próba generalna** dzień wcześniej i rano przed zajęciami: `npm test`. Musi skończyć się `ALL TESTS PASSED`.
> Test zeruje stan, więc po nim wykonaj jeszcze raz sekcję 0.

---

## 0. Przygotowanie (PRZED rozpoczęciem oceny)

```bash
node --version                 # >= 20
./cluster reset                # czysty stan testowy (wymaganie 5)
./cluster start                # 3 niezależne węzły: A:7001 B:7002 C:7003
./asset user create Alice      # klucze generowane lokalnie -> wallets/Alice.json
./asset user create Bob
./asset user create Charlie
./asset users
./cluster status               # 3x UP, ten sam stateHash, peers: up
```

Otwórz w przeglądarce 3 karty: http://127.0.0.1:7001, http://127.0.0.1:7002, http://127.0.0.1:7003
(panel każdego węzła odświeża się co sekundę). Wygodny układ ekranu: terminal po lewej, karty węzłów po prawej.

**Oznaczenia A1–A5.** System sam nadaje `uuid`, a etykietę A1…A5 nadajemy przy `issue --label`. Powiązanie
etykieta ↔ uuid widać w każdym `show` i w `./asset list`. Wszystkie polecenia przyjmują etykietę albo uuid.

---

## Poziom 3,0

### T1. Utworzenie aktywa
```bash
./asset issue Alice --label A1
./asset show A1
```
Oczekiwane: `RESULT: SUCCESS`, `owner=Alice status=ACTIVE`, unikalny `id=<uuid>`.

### T2. Odczyt właściciela
```bash
./asset owner A1               # można też podać sam uuid z T1
```
Oczekiwane: `owner of A1: Alice (<klucz publiczny Alice>)`.

### T3. Transfer właściciela
```bash
./asset transfer A1 Bob --as Alice
```
Oczekiwane: `RESULT: SUCCESS … replicated to: A,B,C`, `owner=Bob status=ACTIVE`.

### T4. Transfer przez innego użytkownika
```bash
./asset transfer A1 Charlie --as Charlie
```
Oczekiwane: `RESULT: REJECTED – NOT_OWNER`, stan `owner=Bob status=ACTIVE`.

### T5. Wykorzystanie
```bash
./asset redeem A1 --as Bob
```
Oczekiwane: `RESULT: SUCCESS`, `owner=Bob status=REDEEMED`.

### T6. Ponowne wykorzystanie i transfer
```bash
./asset redeem A1 --as Bob
./asset transfer A1 Charlie --as Bob
```
Oczekiwane: oba `RESULT: REJECTED – ASSET_REDEEMED`; po każdym `owner=Bob status=REDEEMED`.

---

## Poziom 3,5

### T7. Autoryzacja kryptograficzna
```bash
./asset issue Alice --label A2

# gdzie jest klucz Alice (po stronie użytkownika) i że węzły go nie mają:
./asset wallet Alice
grep -rl "PRIVATE KEY" data/ || echo "brak kluczy prywatnych w danych węzłów"

# 1) bez podpisu Alice
./asset transfer A2 Bob --as Alice --unsigned
# 2) podpis innego użytkownika (Charlie podpisuje operację „od Alice”)
./asset transfer A2 Bob --as Alice --sign-with Charlie
# (opcjonalnie) 2b) Bob podpisuje własnym kluczem transfer cudzego aktywa
./asset transfer A2 Bob --as Bob
# 3) poprawny podpis Alice; dokładna operacja zostaje zapisana do pliku na T8
./asset transfer A2 Bob --as Alice --save demo-ops/T7-A2.json
cat demo-ops/T7-A2.json
```
Oczekiwane: 1) `REJECTED – MISSING_SIGNATURE`, 2) `REJECTED – INVALID_SIGNATURE`, 2b) `REJECTED – NOT_OWNER`
(za każdym razem `owner=Alice`), 3) `SUCCESS`, `owner=Bob`.

**Co pokazać prowadzącemu w kodzie:**
- klucz: `wallets/Alice.json` (chmod 600, tylko klient). Węzeł przechowuje wyłącznie klucz **publiczny** (`signer`).
- weryfikacja podpisu: `src/common.js` funkcja `verifySignature` (Ed25519 nad kanonicznym JSON-em) i
  `src/ledger.js` funkcja `checkAuthenticity`. Uprawnienie właściciela (`signer == owner`): `src/ledger.js` funkcja `stepError`.

### T8. Ponowne użycie autoryzacji
```bash
./asset submit demo-ops/T7-A2.json            # dokładnie ta sama operacja i podpis, bez nowego podpisu
./asset submit demo-ops/T7-A2.json --node C   # także przez inny węzeł
./asset history A2
```
Oczekiwane: `REJECTED – DUPLICATE_REPLAY`, `owner=Bob`, w historii **jeden** TRANSFER.
Wyjaśnienie: `opId = SHA-256(treść)`, a każdy węzeł pamięta wykonane `opId`. Dodatkowo pole `prev` wiąże podpis
z konkretnym stanem aktywa.

---

## Poziom 4,0

### T9. Historia
```bash
./asset issue Alice --label A3
./asset transfer A3 Bob --as Alice
./asset transfer A3 Charlie --as Bob
./asset redeem A3 --as Charlie
./asset history A3
```
Oczekiwane: 4 wpisy `ISSUE, TRANSFER, TRANSFER, REDEEM` z polami seq, type, from, to, unikalny opId, podpisujący;
końcowo `owner=Charlie status=REDEEMED`. Pole `assetId` jest w `./asset history A3 --json`.

### T10. Niezależna weryfikacja
```bash
./asset show A3                # zapisujemy: Charlie / REDEEMED
# zamykamy główny frontend: karty przeglądarki; dla pewności zatrzymujemy też WSZYSTKIE węzły (żadne API nie działa)
./cluster stop
./verify data/A data/B data/C --asset A3
```
Oczekiwane: dla każdego źródła łańcuch `#0 ISSUE … #3 REDEEM` z `sig ✔` i `prev = previous opId ✔`,
`VERIFIED STATE: owner=Charlie status=REDEEMED`, na końcu `ALL 3 SOURCES AGREE: Charlie REDEEMED`.

Argumentacja: `verifier/verify.js` to osobny program. Nie importuje kodu systemu i nie łączy się z API.
Czyta surowe podpisane dzienniki, **sam** weryfikuje podpisy Ed25519, hashe i łańcuch `prev`, po czym **sam**
wylicza stan. Nie jest to „drugie API do tej samej tabeli”.

Opcjonalnie: weryfikacja przenośnego dowodu i wykrycie manipulacji:
```bash
./cluster start
./asset export --node B > demo-ops/proof.jsonl
ISSUER=$(node -e "console.log(require('./wallets/Issuer.json').publicKey)")
./verify demo-ops/proof.jsonl --issuer $ISSUER --asset A3
sed 's/"type":"REDEEM"/"type":"TRANSFER"/' demo-ops/proof.jsonl > demo-ops/forged.jsonl
./verify demo-ops/forged.jsonl --issuer $ISSUER --asset A3   # sfałszowany wpis odrzucony -> ACTIVE, "rejected: 1"
```

---

## Poziom 4,5

```bash
./cluster start                # jeżeli węzły zatrzymano w T10; każdy wczytuje własny plik data/X/ops.jsonl
./cluster status               # 3x UP, ten sam stateHash
```

### T11. Replikacja stanu
```bash
./asset issue Alice --label A4 --node A
./asset transfer A4 Bob --as Alice --node A
./asset show A4 --node B
./asset show A4 --node C
./asset compare A4
ls data/*/ops.jsonl            # każdy węzeł ma własny trwały plik stanu
```
Oczekiwane: B i C pokazują `owner=Bob status=ACTIVE`, `compare`: `CONSISTENT across A,B,C`.

### T12. Awaria pojedynczego elementu i powrót
```bash
./cluster stop A                               # kill -9 węzła A
./asset transfer A4 Charlie --as Bob --node B  # SUCCESS, replicated to: B,C (quorum 2/3)
./asset show A4 --node C                       # Charlie / ACTIVE
./asset compare A4                             # A: DOWN, B i C: Charlie
./cluster start A                              # restart, bez żadnej ręcznej ingerencji w dane
# ~1–2 s (anti-entropy co 1 s). W logu A: "anti-entropy: pulled 1 new op(s)"
./asset compare A4
```
Oczekiwane: po restarcie `CONSISTENT across A,B,C`, wszędzie `Charlie ACTIVE`, ten sam head i stateHash.

---

## Poziom 5,0

### T13. Konfliktujące operacje
```bash
./asset issue Alice --label A5
# obie operacje przygotowane i podpisane przez Alice ZANIM wyślemy którąkolwiek (ten sam stan początkowy, ten sam prev)
./asset transfer A5 Bob     --as Alice --out demo-ops/T13-t1.json
./asset transfer A5 Charlie --as Alice --out demo-ops/T13-t2.json
./asset submit demo-ops/T13-t1.json --node A
./asset submit demo-ops/T13-t2.json --node B
./asset compare A5
./asset history A5
```
Oczekiwane: t1 `SUCCESS`, t2 `REJECTED – CONFLICT_STALE_STATE` (zbudowana na stanie, który już nie obowiązuje).
`compare` daje `CONSISTENT`, właściciel `Bob`, w historii jeden TRANSFER.

**Wariant „jednoczesny”** (obie operacje docierają do dwóch węzłów w tej samej chwili, zanim węzły zdążą się wymienić):
```bash
./asset issue Alice --label A5r
./asset transfer A5r Bob     --as Alice --out demo-ops/T13r-t1.json
./asset transfer A5r Charlie --as Alice --out demo-ops/T13r-t2.json
./asset race demo-ops/T13r-t1.json@A demo-ops/T13r-t2.json@B
sleep 2; ./asset compare A5r
./asset history A5r
```
Oczekiwane: po synchronizacji wszystkie węzły wskazują tego samego właściciela. Wygrywa operacja z mniejszym `opId`.
W `history` druga operacja jest widoczna jako `SUPERSEDED_BY … (lower opId wins)`.
Reguła jest deterministyczna i nie zależy od kolejności przyjścia ani od administratora (`src/ledger.js`, `computeState`).

### T14. Partycjonowanie i zbieżność stanu

A5 zostało zużyte w T13, więc do T14 tworzymy świeże aktywo w stanie „A5 → Alice” (etykieta `A6`).
```bash
./asset issue Alice --label A6
./asset compare A6                                   # spójnie: Alice na A, B, C
./asset transfer A6 Bob     --as Alice --out demo-ops/T14-t1.json
./asset transfer A6 Charlie --as Alice --out demo-ops/T14-t2.json

./cluster partition "A|B,C"                          # A odcięty od B i C
./cluster status                                     # A: partitioned-from B,C; panele WWW pokazują PARTITIONED
./asset submit demo-ops/T14-t1.json --node A         # REJECTED – NO_QUORUM (mniejszość odmawia)
./asset submit demo-ops/T14-t2.json --node B         # SUCCESS, replicated to: B,C (większość)
./asset compare A6                                   # A: Alice (nieaktualny widok), B,C: Charlie -> DIVERGENT (chwilowo)

./cluster heal
sleep 2; ./asset compare A6                          # CONSISTENT across A,B,C: Charlie
```
Oczekiwane: po przywróceniu łączności wszystkie węzły wskazują tego samego właściciela (`Charlie`), ten sam head
i stateHash, bez ręcznego wyboru. Podczas partycji mniejszość odmawia zapisu (wymagania wprost to dopuszczają).

**Wariant AP** (gdy prowadzący zapyta: „a jeśli obie strony przyjmą zapis?”):
```bash
./cluster mode ap
./asset issue Alice --label A7
./asset transfer A7 Bob     --as Alice --out demo-ops/T14b-t1.json
./asset transfer A7 Charlie --as Alice --out demo-ops/T14b-t2.json
./cluster partition "A|B,C"
./asset submit demo-ops/T14b-t1.json --node A        # SUCCESS (lokalnie, tylko A)
./asset submit demo-ops/T14b-t2.json --node B        # SUCCESS (B,C)
./asset compare A7                                   # chwilowy split: A=Bob, B,C=Charlie
./cluster heal
sleep 2; ./asset compare A7                          # CONSISTENT: wygrywa operacja z mniejszym opId
./asset history A7                                   # przegrana operacja: SUPERSEDED_BY …
./cluster mode cp
```

---

## Po prezentacji
```bash
./cluster stop
```

## Ściąga: najczęstsze problemy
| objaw | rozwiązanie |
|---|---|
| `no node reachable` | `./cluster start` |
| `address already in use` | stary proces na porcie: `./cluster stop` albo `pkill -f src/node.js` |
| `No genesis` | `./cluster reset` |
| `wallet … already exists` | użytkownik już istnieje; pełny reset: `./cluster reset` |
| `asset "A1" not found` | etykieta z innego przebiegu; `./asset list` |
| logi węzła | `tail -f data/A/node.log` |
