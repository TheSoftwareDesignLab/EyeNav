# EyeNav, for AI agents

Read this first when you work in this repository. It says what EyeNav is, where everything is and the rules that hold everywhere. The guides in [docs/agents/](docs/agents/) each go deep on one part, and [.claude/skills/](.claude/skills/) has step-by-step procedures for the usual tasks.

The [README](README.md) is the user manual: how to install, run and use each piece, and exactly what gets recorded from a page. These guides don't repeat it. They explain how the code does it, and how to change it without breaking it.

## What EyeNav is

EyeNav records end-to-end tests of a web page while a person uses it, and replays them. The person browses with their eyes (a Tobii eye tracker moves the pointer) and voice (Vosk, on the device), or with mouse and keyboard. Each action becomes one step of a Gherkin scenario (a `.feature` file), which Kraken (Cucumber + WebdriverIO) replays in a clean browser.

EyeNav started as a 2024 thesis on browsing with gaze and voice. The current work makes record-and-replay a capability of its own, for any way of using the page, and measures how reliably the recordings replay.

## The pieces

| Folder | What it is |
|---|---|
| [extension/](extension/) | The Chrome extension (Manifest V3, plain scripts). It captures what happens on the page and in the browser. Its popup and side panel start and stop sessions. |
| [backend/](backend/) | Python 3.10. Flask on `127.0.0.1:5001` and a WebSocket on `5002`. It runs the session, the voice and gaze capturers, and writes the `.feature`. |
| [environment/](environment/) | The clean recording browser: Playwright's Chromium, a new empty profile, only EyeNav loaded. The replay opens the same build. |
| [testing/](testing/) | The replay with Kraken (`replay.js`, step definitions, hooks, patches to Kraken), the JavaScript unit tests, the controlled bench and the locator comparison. |
| [interface/front/](interface/front/) | The control panel (`npm run front`): a local page that runs everything above without a terminal. |
| [commands.json](commands.json) | The voice command words of each language. [copy-commands.sh](copy-commands.sh) copies it into `extension/`. |
| [docs/agents/](docs/agents/), [.claude/skills/](.claude/skills/) | This guide's topics and procedures. |

Recordings are written to `backend/test_sessions/` (with `events/` and `transcriptions/` beside it), or under `EYENAV_DATA_DIR` when that is set. Kraken's reports go to `testing/reports/`. All of them are gitignored.

## How a recording travels

```
Play in the popup or side panel ── POST /start ──> backend: a session starts, the .feature gets its header
a click, a field's text, Enter or Escape, a scroll on the page ──> content.js ──> background.js ── POST /tag-info, /input-info… ──┐
Back, Forward, reload, tabs, the address ──> background.js (chrome.webNavigation, chrome.tabs) ───────────────────────────────────┤
a voice command ──> voice_control.py ─────────────────────────────────────────────────────────────────────────────────────────────┤
                         main.py ──> event_bus ──> interaction_logger ──> feature_writer ──> one step in the .feature
Stop ── POST /stop ──> the session ends and the .feature is complete

npm run replay ──> testing/replay.js ──> Kraken ──> hooks.js opens the clean Chromium ──> step.js runs each step
```

[docs/agents/architecture.md](docs/agents/architecture.md) follows this path file by file.

## Rules that hold everywhere

1. **Never touch real recordings.** `backend/test_sessions/`, `events/` and `transcriptions/` hold people's recordings, with what they typed. They are gitignored and have no backup. Never delete, move, rewrite or "clean up" anything there, and never run `cleanup.sh` for someone. Tests and experiments record into a temporary folder through `EYENAV_DATA_DIR`: the backend suite sets it in `backend/tests/__init__.py`, the bench and the panel's tests do the same.
2. **Recordings already made must keep replaying.** A step's text is a contract between `feature_writer.py`, which writes it, the step definition in `step.js`, which replays it, and every `.feature` already recorded. Never change or remove a step's wording or a step definition that existing recordings use. Add the new form and keep the old one, as `I click on tag with id {string}` is kept.
3. **One change reaches every layer, with tests on each.** An interaction crosses `content.js` or `background.js`, `main.py`, `event_model.py`, `feature_writer.py` and `step.js`. When you change one, check the others, and test each side: the backend with `unittest`, the extension and the replay with `node --test`. The [add-recorded-action](.claude/skills/add-recorded-action/SKILL.md) skill lists every place.
4. **Wait for a condition, never for a fixed time.** The replay waits for an element, a document or an address, each with a timeout. Don't add sleeps to make a step pass: find what it should wait for.
5. **macOS and Windows both work.** A fix for one leaves the other exactly as it was: branch on `process.platform` or `platform.system()`, and pin the untouched side with a test. [docs/agents/platforms.md](docs/agents/platforms.md) has the differences.
6. **Private by default.** What someone types or dictates is recorded: it is in the `.feature`, the events and the transcription. That is why those files are owner-only on macOS and never go into git. Password fields, payment card fields and one-time codes are never recorded, and secret URL parameters are written as `*`. The backend's console log is not private: it names an event's source and type, and shows what was typed or dictated only at DEBUG.
7. **Only EyeNav talks to the backend, and only the panel's page talks to the panel.** The backend accepts only the extension's pinned origin (`backend/security.py`) and listens on loopback. The panel checks the Host and Origin of every request. A new endpoint goes behind the same checks.
8. **English in code, both languages in the interface.** Code, comments, docs and commit messages are in English. Text the user sees exists in English and Spanish: `extension/locales/` and `interface/front/public/strings.js`.
9. **Comments say why.** The code explains, in full sentences, why it does what it does and what breaks otherwise. Keep that style, and keep the comment true when you change the code.
10. **Kraken stays at `kraken-node` 1.0.24, with the patches in `testing/patches/`.** Don't upgrade it or run `npm audit fix --force`: it would replace Kraken.
11. **Docs change with the code.** The README for users, this file and `docs/agents/` for agents. `npm test` fails when the guides stop listing a step, an event type, a backend route or a bench scenario that exists, or link to a file that doesn't.

## Commands

Windows variants are in the README. Python commands assume the venv in `backend/venv/`.

| What | From | Command |
|---|---|---|
| The backend | the root | `python backend/main.py` |
| Backend tests | `backend/` | `venv/bin/python3 -m unittest discover -s tests -t .` |
| Extension, replay, environment, bench and panel unit tests | the root | `npm test` |
| JavaScript lint | the root | `npm run lint` |
| Python lint | `backend/` | `venv/bin/ruff check .` |
| Record in the clean browser | `environment/` | `npm run record -- <url>` |
| Replay recordings | `testing/` | `npm run replay -- <recording>` |
| The controlled bench | the root | `npm run bench -- --only <scenario> --times 3` |
| The control panel | the root | `npm run front` |

## Guides

| Guide | Read it to |
|---|---|
| [architecture.md](docs/agents/architecture.md) | Follow a recording and a replay through every file. See how the pieces talk, where data lives and what guards each door. |
| [recorded-tests.md](docs/agents/recorded-tests.md) | Understand the `.feature` EyeNav writes: its format, every step, who writes it and which definition replays it, escaping, locators and waits. |
| [playwright.md](docs/agents/playwright.md) | Write Playwright code here: the clean environment, bench scenarios and locator tests on real pages. |
| [testing.md](docs/agents/testing.md) | Know every test suite, what it covers, how its tests are written and how it stays away from real data. |
| [control-panel.md](docs/agents/control-panel.md) | Work on `interface/front`: its server, processes, page and conventions. |
| [platforms.md](docs/agents/platforms.md) | Change anything that behaves differently on macOS and Windows. |
| [decisions.md](docs/agents/decisions.md) | Learn why things are as they are, before you "simplify" one. |

## Skills

| Skill | When |
|---|---|
| [add-recorded-action](.claude/skills/add-recorded-action/SKILL.md) | EyeNav should record, and replay, an interaction it doesn't yet. |
| [add-bench-scenario](.claude/skills/add-bench-scenario/SKILL.md) | A kind of action needs measuring end to end on the controlled site. |
| [check-before-handoff](.claude/skills/check-before-handoff/SKILL.md) | A change is ready: run every check before handing it over. |
