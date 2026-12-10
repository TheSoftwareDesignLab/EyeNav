# Architecture

How EyeNav's pieces talk to each other, and the path a recording and a replay take through the code. [AGENTS.md](../../AGENTS.md) has the short version; the [README](../../README.md) says how each piece is used.

## Who talks to whom

| From | To | How |
|---|---|---|
| The popup (`extension/popup/`) and the side panel (`extension/sidepanel/`), both built on `initEyeNavPanel` in [extension/shared/panel.js](../../extension/shared/panel.js) | The backend | `fetch` to `/start`, `/stop` and `/status` |
| [extension/content.js](../../extension/content.js), injected in every page | [extension/background.js](../../extension/background.js) | `chrome.runtime.sendMessage`, type `EYENAV_MESSAGE_TYPES.REPORT` |
| background.js | The backend | `fetch` POST to the capture routes below. Only the paths in `REPORT_ENDPOINTS` are relayed for content.js. |
| The backend | The side panel | The WebSocket on port 5002: the live voice transcription |
| [environment/record.js](../../environment/record.js), the bench | The extension | `CLEAN_ENVIRONMENT_FLAG` in `chrome.storage.session`, so the popup says to close the window after Stop |
| The control panel | The backend | It starts `backend/main.py` itself and follows `GET /status` |

content.js can't call the backend itself. Chrome's Private Network Access policy blocks a request from a page's context to a loopback address, and a content script counts as part of the page. The background service worker runs in the extension's own context, so it makes the request instead.

The values the extension's scripts must agree on live in [extension/shared/config.js](../../extension/shared/config.js): the backend's URL, the message types and which surface drives which capture mode. It is a plain script loaded by every surface, because content scripts and the service worker can't share ES modules without a bundler. `manifest.json`'s `host_permissions` repeats the backend's address by hand, since JSON can't import it.

## A recording, step by step

1. **Play.** The popup starts a mouse-and-keyboard session. For gaze and voice, the popup opens the side panel, which starts it. Either POSTs `/start` with `pageName`, `pageUrl`, `captureMode`, `viewportWidth` and `viewportHeight`, and the language in a `Language` header. A session starts only on Play, never by itself. The backend also accepts a third mode, `all`, for gaze and voice together with mouse and keyboard. No surface starts it yet; `EYENAV_SURFACES` in `shared/config.js` gives it to the side panel.
2. **The session starts.** [main.py](../../backend/main.py) calls `session_manager.start_session`, which refuses a second session (409). [session_recorder.py](../../backend/session_recorder.py) `create_session` writes the `.feature`'s header (see [recorded-tests.md](recorded-tests.md)) and reserves the events and transcription files. Then the capturers the mode needs start (`CAPTURE_MODE_CAPTURERS` in [session_manager.py](../../backend/session_manager.py): gaze and voice for `eye_voice` and `all`, none for `mouse_keyboard`), and so does the `interaction_logger` thread.
3. **Every page learns it is recording.** The popup or side panel sends `SESSION_STARTED` to background.js, which tells every page (`RECORDING_CHANGED`). While nothing records, content.js works nothing out and sends nothing.
4. **The page reports.** content.js listens in the capture phase (`addEventListeners`). [locator.js](../../extension/locator.js) builds the element's locator and its role and name (`getXPath`, `getShadowSelector`, `describeClickTarget`). `reportEvent` hands the report to background.js, which posts reports one at a time, in the order they came. Scrolls and resizes are reported once the gesture settles (`createSettledReporter`, 300 and 400 ms), and are flushed before the next click.
5. **The browser reports.** background.js itself follows what happens outside the page, in the session's tabs only:
   - Back, Forward, reload and an address typed in the address bar, from `chrome.webNavigation.onCommitted` and a history it keeps for each tab.
   - The address each step lands on. Secret parameters are replaced by `*` (`withoutSecrets`).
   - Tabs opened, switched to and closed (`chrome.webNavigation.onCreatedNavigationTarget`, `chrome.tabs.onActivated` and `onRemoved`).
6. **Voice.** [voice_control.py](../../backend/voice_control.py) recognizes, with Vosk, the command words of the session's language in [commands.json](../../commands.json). It publishes `voice` events and acts through the operating system with `pyautogui`: a click, a paste, the history shortcut, the mouse wheel. The page then reports what the command did, as it would a person's, and the backend drops that second report:
   - in the gaze-and-voice mode, the routes for text, Enter, Back and Forward publish nothing (`skip_in_modes` in main.py);
   - in `all`, where the keyboard works too, `is_voice_echo` in [interaction_logger.py](../../backend/interaction_logger.py) drops only the report that matches a voice command.

   The side panel shows the transcription live through the WebSocket ([websocket_server.py](../../backend/websocket_server.py)).
7. **Gaze.** [eye_tracking.py](../../backend/eye_tracking.py) moves the pointer to where the person looks, smoothed. It records nothing itself: the voice "click" clicks where the pointer is, and content.js reports that click like any other.
8. **The backend checks and queues.** Each route caps its fields (`MAX_FIELD_LENGTH`) and the request's size. `_publish_browser_event` publishes only while a session records. [event_bus.publish](../../backend/event_bus.py) validates the event against [event_model.py](../../backend/event_model.py) `ALLOWED_TYPES_BY_SOURCE` and queues it.
9. **One step per event.** `interaction_logger.main` consumes the queue in order. It appends each event to `events_<id>.jsonl` (`log_event`), and the step [feature_writer.py](../../backend/feature_writer.py) `to_gherkin_step` makes of it to the `.feature` (`log_step`). It holds one event back until the next one says what it is:
   - an address is written only when something follows it, and only the last of several in a row;
   - a click waits in case it is the first click of a double click on the same element.
10. **Stop.** `/stop` stops the capturers and the logger, which writes the step it held back. In the clean environment, closing the window does the same: record.js stops a session still recording (`stopLeftoverSession` in [environment/launch.js](../../environment/launch.js)).

### The capture routes

| Route | Sent by | Event types |
|---|---|---|
| `/tag-info` | content.js | `click`, with `double` for a double click |
| `/input-info` | content.js | `input` |
| `/key-info` | content.js | `enter`, `escape` |
| `/history-info` | background.js | `back`, `forward` |
| `/page-info` | background.js | `reload`, `navigate` |
| `/address-info` | background.js | `address` |
| `/tab-info` | background.js | `tab` |
| `/viewport-info` | content.js | `resize` |
| `/select-info` | content.js | `select` |
| `/scroll-info` | content.js | `scroll` |
| `/drag-info` | content.js | `drag` |

The `voice` source publishes `input`, `enter`, `back`, `forward` and `go` straight to the event bus, with no route. `/start`, `/stop` and `/status` start, stop and describe the session; `/status` also lists the errors a running session ran into.

## A replay, step by step

1. **[testing/replay.js](../../testing/replay.js)** finds each recording in `test_sessions/` (following `EYENAV_DATA_DIR`). For each run it makes a temporary folder with only that recording in `features/`, links to `features/web/` (the step definitions and hooks) and `node_modules/`, and runs Kraken there. Kraken runs every `.feature` in its `features/` folder, so this is what lets one recording run alone. The report is moved to `testing/reports/`, and replay.js prints `Run N: passed X/Y steps`, or the step that failed and why.
2. **Kraken** (`kraken-node` 1.0.24, patched in `testing/patches/`) drives Chromium through WebdriverIO's DevTools driver. It uses the capabilities from `replayCapabilities` in environment/launch.js: the same Chromium build the recording used, a new empty profile, no extensions.
3. **[hooks.js](../../testing/features/web/support/hooks.js)** sets up each scenario:
   - every tab gets, before it loads, the language, timezone, color scheme and display preferences from `environment/environment.json`, over the DevTools protocol (`pageSettingsCommands`);
   - the tabs a link opens are followed;
   - opening a page, Back, Forward and reload wait for the document, not for every ad and video on it, and a page still loading after a click is waited for with a bound (with `patches/devtools+7.40.0.patch`);
   - Kraken's screenshots are taken from the tab the replay is in.
4. **[step.js](../../testing/features/web/step_definitions/step.js)** runs each step: it finds the element, waits until it can take the action, and acts as a person would. [recorded-tests.md](recorded-tests.md) describes every step.

## Where data lives

| What | Where | In git |
|---|---|---|
| Recordings | `backend/test_sessions/test_session_<date>.feature` | No |
| Every event of a session | `backend/events/events_<date>.jsonl` | No |
| Voice transcriptions | `backend/transcriptions/transcription_<date>.log` | No |
| Recordings kept to replay with plain Kraken | `testing/features/*.feature` (`testing/copy.sh`) | No |
| Kraken's reports, the bench's results | `testing/reports/` | No |
| The clean environment's settings | [environment/environment.json](../../environment/environment.json) | Yes |
| The voice commands | [commands.json](../../commands.json), copied to `extension/commands.json` | Yes |

`EYENAV_DATA_DIR` moves the first three ([settings.py](../../backend/settings.py)); replay.js and the control panel follow it too. It doesn't move `environment/environment.json` or `testing/reports/`.

## The doors and their guards

- **The backend** listens on loopback only. `_reject_untrusted_callers` in main.py refuses, before any route runs, a request whose Origin isn't EyeNav's extension or whose Host isn't loopback (DNS rebinding). CORS alone wouldn't be enough, because it only stops a page from reading the answer. The WebSocket checks the Origin too. [security.py](../../backend/security.py) pins the extension's id, and validates the language code before it reaches Vosk.
- **The extension's id** comes from the `key` in `manifest.json`, so it's the same on every computer. `security.py` and `environment/launch.js` pin that id; a backend test checks it still matches the key. `EYENAV_EXTENSION_ID` overrides it for a build with another key.
- **background.js** relays only `REPORT_ENDPOINTS` for content.js. It accepts Play, Stop and the recording state (`FROM_EXTENSION_PAGES_ONLY`) only from the extension's own pages, so a web page that gets content.js to send a message can't start or stop a recording.
- **The control panel** answers only requests whose Host is itself, and changes anything only for its own page's Origin with a JSON body (`isAllowedRequest` in [interface/front/server.js](../../interface/front/server.js)).
