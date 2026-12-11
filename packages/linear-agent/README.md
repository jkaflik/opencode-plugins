# OpenCode Linear Agent

Plugin serwerowy dla OpenCode 2.4.2. Delegacja lub wzmianka w Linear otwiera sesję; odpowiedź w wątku wraca do tej samej sesji. Agent ma Linear MCP pod tożsamością aplikacji i dwa narzędzia: `linear_session_ask` (pytanie) i `linear_session_complete` (wynik). Sygnał `stop` przerywa pracę.

```
Linear → Funnel → 127.0.0.1:7941/hooks/linear → plugin w procesie OpenCode
                                                  ├─ SQLite: dostawy i powiązania
                                                  ├─ sesja w ustalonym repozytorium
                                                  └─ Linear MCP / Agent Activities
```

## Uruchomienie na hoście

1. Zainstaluj OpenCode 2.4.2, Bun i zależności pluginu (`bun install --frozen-lockfile` w tym katalogu). Przygotuj dedykowany checkout i skonfiguruj dla niego model oraz uprawnienia OpenCode. Sesje MVP współdzielą ten checkout; równoległe zmiany w tych samych plikach nie są izolowane.
2. W `opencode.json` **checkoutu, w którym agent ma pracować**, dodaj plugin do listy, zachowując istniejącą konfigurację:

   ```json
   {
     "$schema": "https://opencode.ai/config.json",
     "plugins": ["/pełna/ścieżka/do/opencode-linear-agent"]
   }
   ```

3. Przygotuj [aplikację OAuth Linear](https://linear.app/developers/agents) z kategorią webhooków **Agent session events**. Zainstaluj ją z `actor=app`, `app:assignable`, opcjonalnie `app:mentionable`, oraz zakresami potrzebnymi do pracy na issue (`read`, `write`, jeśli agent ma je zmieniać). Pierwsza autoryzacja odbywa się poza pluginem. Zapisz grant poza repozytorium w pliku z prawami `0600`:

   ```json
   {
     "access_token": "<access token aplikacji>",
     "refresh_token": "<refresh token instalacji>",
     "expires_at": 1800000000000
   }
   ```

   `expires_at` to **rzeczywisty** czas wygaśnięcia w milisekundach od epoki: `Date.now() + expires_in * 1000` przy wymianie kodu. Plugin odnawia grant i atomowo zapisuje nową parę tokenów; katalog musi być zapisywalny. Jeśli tokenem zarządza inny proces, podaj tylko `access_token` i atomowo podmieniaj plik przed wygaśnięciem. Plugin sprawdza jego zawartość co 30 s i przeładowuje MCP.

4. Ustaw środowisko procesu:

   | Zmienna | Wartość |
   |---|---|
   | `LINEAR_AGENT_DIRECTORY` | Pełna ścieżka do dedykowanego checkoutu |
   | `LINEAR_STATE_DIRECTORY` | Prywatny, trwały katalog poza checkoutem na bazę kolejki |
   | `LINEAR_GRANT_FILE` | Pełna ścieżka do pliku z grantem |
   | `LINEAR_CLIENT_ID`, `LINEAR_ORGANIZATION_ID` | ID aplikacji OAuth i workspace Linear |
   | `LINEAR_WEBHOOK_SECRET` | Signing secret webhooka |
   | `LINEAR_CLIENT_SECRET` | Wymagany do automatycznego odświeżania grantu |
   | `LINEAR_WEBHOOK_PORT`, `LINEAR_OPENCODE_PORT` | Opcjonalne, domyślnie `7941` i `4096`; wybierz dwa wolne porty |

5. Z katalogu pluginu uruchom `bun run start`. Launcher uruchamia prywatny `opencode serve`, uwierzytelnia się lokalnie i aktywuje plugin przed wypisaniem `Linear webhook ready`. Nie potrzebuje TUI. Na hoście startowanym po restarcie użyj tego samego polecenia w menedżerze usług (np. systemd: `WorkingDirectory` wskazuje katalog pluginu, `ExecStart` bezpośrednio na `bun /pełna/ścieżka/scripts/serve.ts`, `Restart=on-failure`). Konto usługi musi mieć `opencode` w `PATH` i dostęp do skonfigurowanego providera modelu.
6. Skieruj [Tailscale Funnel](https://tailscale.com/docs/reference/tailscale-cli/funnel) **na port webhooka**: `tailscale funnel --bg http://127.0.0.1:7941`. W Linear ustaw URL z wyjścia Funnel z sufiksem `/hooks/linear`. `GET /hooks/linear` ma zwracać `405`, a `/api/info` przez Funnel — `404`. Następnie deleguj agentowi testowe issue.

## Dostawy i stan

`200` oznacza trwały zapis w SQLite. Odbiornik sprawdza HMAC na surowym body, czas z podpisanego payloadu (±60 s) oraz instalację. Klucz deduplikacji pochodzi z podpisanego ID sesji lub aktywności. Po restarcie plugin wznawia kolejkę; przy niepewnym wyniku używa ponownie tych samych ID sesji, wiadomości i aktywności. Wiadomość otrzymana przed delegacją czeka na `created`. Błędy dostarczenia są ponawiane z odstępem rosnącym do minuty. Teksty obsłużonych dostaw są usuwane z tabeli, a klucze deduplikacji zostają.

Jedna instancja obsługuje jedną instalację i jedną lokalizację. MCP działa z uprawnieniami aplikacji dla całej tej lokalizacji. Konto procesu, skonfigurowane narzędzia i kod uruchamiany przez agenta mają wspólną granicę zaufania. Pytania o treść zadania trafiają do Linear; interaktywne zgody na narzędzia OpenCode nie są przekazywane do Linear.

## Sprawdzenie bez konta Linear

```sh
bun run check
bun test
python3 test/headless.py
```

Testy Bun sprawdzają podpis, przypisanie sesji, powtórzenia dostaw, sygnał stop i narzędzia odpowiedzi z atrapami API. Test headless dwukrotnie startuje lokalny OpenCode z tym samym tymczasowym katalogiem danych i sprawdza zachowanie webhooka po restarcie. Nie wymaga konta Linear, modelu ani publicznego tunelu.
