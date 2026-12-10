# Testing

Every test suite in EyeNav: what it covers, how its tests are written, and how it stays away from real data. The commands are in [AGENTS.md](../../AGENTS.md#commands) and the README's [Tests](../../README.md#tests).

## The suites

| Suite | Where | What it covers | Needs |
|---|---|---|---|
| Backend | [backend/tests/](../../backend/tests/) | The session, the routes, events into steps, the recorded files, security | The venv. No microphone, Vosk model or eye tracker: they're replaced with stubs. |
| Unit | [testing/unit/](../../testing/unit/), `npm test` | The extension, the replay's steps, `replay.js`, the clean environment, the bench's logic, the control panel, these guides | Node 22+. Nothing is installed for most files. |
| Locators | [testing/unit/locator.test.js](../../testing/unit/locator.test.js), part of `npm test` | `locator.js` on real pages | `npm install` in `environment/` and `testing/`; it skips itself without them |
| Lint | `npm run lint`, `ruff check` | Names never defined, imports and variables never used. No style. | `npm install` at the root; `requirements-dev.txt` |
| The bench | `npm run bench` | Whole recordings with the real EyeNav, replayed with Kraken ([playwright.md](playwright.md)) | Everything installed. Minutes, not seconds. |
| Locator comparison | [compare-locators.js](../../testing/evaluation/compare-locators.js) | A change to `locator.js`, on real sites | `npm install` in `environment/`, the network |

### The backend's files

| File | Covers |
|---|---|
| `test_recording_pipeline.py` | Events into steps, what the routes accept and answer, starting and stopping a session, the files being UTF-8 whatever the computer's language |
| `test_interactions.py` | `<select>`, scrolling and drag-and-drop, from the route to the step |
| `test_session_basics.py` | The session's states, viewport sizes made safe, an unsupported voice language |
| `test_hardening.py` | Only the extension may call the backend, Stop during start-up, capturer crashes reported, the gaze kept off the screen's corners, dictation kept out of the logs |
| `test_websocket_server.py` | The WebSocket server's threads and messages |

### The unit test files

| File | Covers |
|---|---|
| `extension_logic.test.js` | The real `content.js`, `background.js`, popup and `step.js`, run in a sandbox |
| `interactions.test.js` | `<select>`, scrolling, rich text and drag-and-drop, from the page to the step that replays them |
| `replay_waits.test.js` | How the replay waits after Back, Forward, Enter and a voice scroll |
| `locator.test.js` | Which locator a click records on a real page, and that the replay finds that element |
| `replay.test.js` | `testing/replay.js`: which recordings it runs, the folder each run gets, the report it brings back |
| `environment.test.js` | `environment/launch.js`: the browser's options, and when it refuses to open |
| `bench.test.js` | The bench's verdicts, its arguments, its site |
| `front.test.js` | The control panel: what it reads, the commands it runs, who may use it, how it stops |
| `agents.test.js` | That [AGENTS.md](../../AGENTS.md), these guides and the skills still describe the code |

## Writing a backend test

- Use `unittest`. Each file starts with a docstring with the command to run it and what it covers.
- **Import the `tests` package before anything from the backend.** [tests/\_\_init\_\_.py](../../backend/tests/__init__.py) points `EYENAV_DATA_DIR` at a temporary folder before `settings` is imported, and refuses to run if `settings` came first. That is what keeps the suite out of the real recordings.
- To record for real, subclass `RecordingTestCase` from `test_recording_pipeline.py`. It starts each test with no session and a Flask `test_client` in `self.client`, and stops any session afterwards.
- A `mouse_keyboard` session starts no capturer. A test that needs gaze or voice replaces their factories with fakes (`patch.dict(session_manager.CAPTURER_FACTORIES, …)`, as `test_recording_pipeline.py` does).
- To test one step, build an event with `event_model.build_event` (or `click_event(...)`) and assert on `feature_writer.to_gherkin_step(event)`, the whole line.
- `voice_control` and `eye_tracking` are imported against stub hardware modules ([test_hardening.py](../../backend/tests/test_hardening.py) shows how).

## Writing a unit test

- Use `node:test` and `node:assert/strict`. Each file starts with a comment with the command and what it covers.
- **Name a test with the sentence it proves**, such as `a click made right after a resize is reported after it, and the resize is not repeated`.
- **Load the real file**, not a copy. [support.js](../../testing/unit/support.js) runs the extension's scripts and `step.js` in a `vm` sandbox, with just enough fake Chrome and WebdriverIO:
  - `loadContentScript()` gives a page with `click()`, `resize()`, `clock.advance(ms)` and `endpoints()`, the reports sent so far;
  - `loadBackground()` gives `background.js` with fake Chrome APIs and a fake backend;
  - `loadPanel()` gives `shared/panel.js`, the code the popup and the side panel share, with a fake backend;
  - `loadSteps()` maps each step's pattern to its function, called with a fake driver from `makeDriver(log)`, which logs every WebdriverIO command;
  - `flush()` lets pending promises run, `plain()` makes a sandbox value comparable, and `registerFakeElement()` makes a fake element findable by its id.
- Time is fake (`makeClock`): advance it instead of waiting.
- **No network and no real browser**, except in `locator.test.js`. A test that needs something installed skips itself with `{ skip: 'needs …' }` instead of failing.

## Keeping away from real data

- Recordings go to a temporary folder through `EYENAV_DATA_DIR`, never `backend/test_sessions/`. A test that starts the backend, the replay or the panel sets it.
- Make every folder with `fs.mkdtempSync(path.join(os.tmpdir(), …))` (or `tempfile`), and remove only that folder.
- `EYENAV_DATA_DIR` doesn't redirect `environment/environment.json` or `testing/reports/`. A test of the panel's settings form passes its own temporary file. Nothing that writes there may run against the real ones.
- Never delete, move or rewrite files in `backend/test_sessions/`, `events/`, `transcriptions/` or `testing/features/`, not even "to clean up".

## Which test goes where

| You change | Add tests in |
|---|---|
| `feature_writer.py`, `event_model.py`, a route in `main.py`, `interaction_logger.py` | `test_recording_pipeline.py`, or `test_interactions.py` for a new interaction |
| `session_manager.py`, `session_recorder.py` | `test_session_basics.py`, `test_recording_pipeline.py` |
| `security.py`, a new route or message type | `test_hardening.py`, `extension_logic.test.js` |
| `content.js`, `background.js`, `panel.js` | `extension_logic.test.js`, or `interactions.test.js` |
| `step.js` | `extension_logic.test.js`, `replay_waits.test.js` for a wait |
| `locator.js` | `locator.test.js`, on the smallest page that breaks without the change |
| `environment/launch.js`, `record.js` | `environment.test.js` |
| `testing/replay.js` | `replay.test.js` |
| The bench | `bench.test.js`, and the scenario itself through `npm run bench` |
| `interface/front/` | `front.test.js` |
| Behavior that differs on Windows | The test for each platform: patch `platform.system()` or pass `platform` ([platforms.md](platforms.md)) |

A new interaction is tested on both sides: the backend writes the step, and `step.js` replays it.
