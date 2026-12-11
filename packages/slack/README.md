# OpenCode Slack Socket

Własna aplikacja Slack jako interfejs do agenta OpenCode 2.4.2. Plugin działa w procesie lokalnej usługi OpenCode. Nie potrzebuje Console, Pipy, osobnego bota Node ani publicznego webhooka.

## Podłączenie

1. W [Slack App Management](https://api.slack.com/apps) utwórz aplikację z `slack-manifest.json`, albo scal ustawienia manifestu ze swoją aplikacją. Zainstaluj ją w workspace (po zmianie uprawnień zainstaluj ponownie). W **Basic Information → App-Level Tokens** wygeneruj `xapp-…` z `connections:write`. Token `xoxb-…` znajdziesz w **OAuth & Permissions**.
2. W globalnym `~/.config/opencode/opencode.json(c)` **dodaj wpis do istniejącej listy** `plugins`. Dla lokalnej kopii:

   ```jsonc
   {
     "$schema": "https://opencode.ai/config.json",
     "plugins": ["/Users/jkaflik/Workspace/opencode-slack"]
   }
   ```

3. **Desktop → Settings → Slack**: wpisz oba tokeny, dozwolone ID członków (`U…`) i opcjonalnie kanałów (`C…`). Jeżeli używasz własnego agenta, wpisz jego ID. Włącz Socket Mode i zapisz. **Reload** odświeża status.
4. **OpenCode Web** (sparowany z tą samą usługą): `/slack-settings` w zwykłej sesji otwiera formularz ustawień dostępu, agenta i włącznika. Tokeny ustaw w Desktop albo jako `SLACK_APP_TOKEN` i `SLACK_BOT_TOKEN` **w środowisku procesu usługi**. Nie wpisuj tokenów do rozmowy ani formularza sesji: odpowiedzi na taki formularz są częścią historii. Wartości zapisane w Desktop mają pierwszeństwo.
5. Zaproś aplikację na kanał. Napisz `@TwójBot Znajdź projekt z aplikacją X`. Kolejne wiadomości w tym wątku nie wymagają wzmianki. Inny wątek rozpoczyna inną sesję. Brak przypisania kanału do katalogu: agent startuje w domyślnej lokalizacji serwera; do zmiany projektu w tej samej sesji ma narzędzie `slack_set_project`.

## Dostęp i interakcje

- **Od wiadomości do zadania:** otwórz `⋯` przy wiadomości → **Ask OpenCode**. Zobaczysz cytat, który otrzyma agent. Wybierz wyjaśnienie, analizę problemu, plan, podsumowanie z wizualizacją lub własne pytanie. Dopiero **Send to thread** publikuje polecenie i przekazuje agentowi cytat (do 2400 znaków). Także po wybraniu odpowiedzi w środku dyskusji sesja należy do pierwotnego wątku. Przycisk **Go to thread** prowadzi do wysłanego zadania.
- **Stan pracy:** 👀 przy wiadomości oznacza przyjęcie do obsługi, ✅ zakończenie, a ⚠️ błąd. Odpowiedzi zawierające listy, linki, tabele i bloki kodu trafiają do Slacka jako Markdown. Długie odpowiedzi są dzielone na wiadomości w tym samym wątku.
- **Notatka w trakcie pracy:** przy dłuższym zadaniu agent może napisać jedno zdanie o tym, co sprawdza lub co już ustalił. Plugin czeka co najmniej 8 sekund od rozpoczęcia pracy przed publikacją. Kolejna notatka aktualizuje tę samą wiadomość, a odpowiedź końcowa zajmuje jej miejsce. Pytania i zgody nadal mają własne karty. Do notatki trafia wyłącznie tekst przygotowany przez agenta dla użytkownika; plugin nie przekazuje wewnętrznego rozumowania ani logu narzędzi.
- **Wizualizacja:** wybierz **Make a visual brief** w skrócie lub napisz np. `@TwójBot Rich reply: porównaj czas odpowiedzi przed i po zmianie`. Agent może zwrócić kartę z tabelą lub wykresem. Jeżeli Slack odrzuci układ, plugin wysyła tekstową wersję odpowiedzi.
- Allowlista członków obowiązuje również przy klikaniu przycisków. Pusta lista członków nie daje dostępu nikomu. Pusta lista kanałów zezwala na kanały, do których należy bot. Wiadomości innych botów, edycje i DM są ignorowane.
- **Decyzje:** przy zgodach widać operację, zasoby i przyciski **Allow once / Deny**. Na proste pytanie można odpowiedzieć przyciskiem pod wiadomością. Formularze obsługują pola tekstowe i liczbowe, jedno- i wielokrotny wybór, pola warunkowe oraz linki do kroków zewnętrznych. Po decyzji plugin aktualizuje kartę i usuwa przyciski; odpowiedzi z modala nie są publikowane w wątku.
- **Aktualizacja istniejącej aplikacji:** scal `features.shortcuts` i zakresy z [manifestu](slack-manifest.json), po czym ponownie zainstaluj aplikację w workspace. `commands` włącza skrót, `channels:read` i `groups:read` pozwalają sprawdzić rodzaj kanału i członkostwo bota, a `reactions:write` służy do oznaczania postępu. Skrót nie pobiera historii kanału i nie uruchamia zadań w kanałach Slack Connect.
- Konfiguracja, mapowania wątków i identyfikatory interakcji są zapisywane lokalnie w `$XDG_DATA_HOME/opencode-slack/bridge.sqlite` (domyślnie `~/.local/share/opencode-slack`). Tokeny zapisane z Desktop znajdują się w tej bazie z prawami `0600`; nie są szyfrowane. API ustawień zwraca jedynie informację, czy są skonfigurowane.
- Integracja korzysta z **lokalnej współdzielonej usługi** OpenCode. Powinna działać tylko jedna instalacja odbierająca zdarzenia dla danej aplikacji Slack. Po wyłączeniu usługi zdarzenia i odpowiedzi nie są odtwarzane z historii Slacka. Obsługiwane są wiadomości tekstowe; załączniki nie są przekazywane do modelu.

## Narzędzia Slack dla agenta

| Polecenie przykładowe | Narzędzie i zachowanie |
|---|---|
| „Podsumuj ten wątek” | `slack_read_thread` pobiera tekst wiadomości, również sprzed wywołania bota. Dłuższy wątek czyta stronami. |
| „Wyślij ustalenia na #releases” | `slack_post_message` publikuje osobną wiadomość. Podanie kanału rozpoczyna nowy wątek, a podanie linku do wiadomości kieruje odpowiedź do jej wątku. Zwykła odpowiedź agenta nadal trafia do rozmowy automatycznie. |
| „Dodaj :thumbsup: do tej odpowiedzi: [link]” | `slack_add_reaction` reaguje na wskazaną wiadomość. W sesji ze Slacka bez wskazania wiadomości reakcja trafia na początek wątku. |

W sesji lokalnej podaj link ze Slacka albo kanał (`#nazwa` lub ID). Odczyt i reakcja wymagają wskazania wiadomości: linkiem lub kanałem i znacznikiem czasu Slacka. W sesji rozpoczętej na Slacku domyślnym celem jest jej wątek; odczyt jest ograniczony do kanału tej rozmowy. Wszystkie trzy narzędzia respektują listę dozwolonych kanałów i działają tylko na aktywnych, wewnętrznych kanałach, do których należy bot.

Każda operacja ma osobne uprawnienie OpenCode o nazwie narzędzia, z zasobem `ID_workspace/ID_kanału` (np. `T123/C456`). Można więc zezwolić na odczyt i osobno wymagać potwierdzenia publikacji. Narzędzia używają tokenu bota i zakresów z obecnego `slack-manifest.json`.

## Rozwój

Kod serwerowy korzysta z `fetch`, `WebSocket` i SQLite dostarczanych przez runtime OpenCode. Po sklonowaniu źródeł zainstaluj zależności pakietu (`npm ci --legacy-peer-deps`). `npm run build` buduje część Desktop przez oficjalny preset; gotowy `dist/gui-experimental.cjs` jest w projekcie. `bun test` uruchamia testy bez prawdziwych tokenów i bez połączenia ze Slackiem.
