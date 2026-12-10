# Decisions

Some choices in EyeNav look like they could be simpler. Each one fixed a real problem, and undoing it brings the problem back. Read this list before you "simplify" one of them. Each entry says what was decided, why, and where it lives. The code's comments say more.

## Recording

- **A session starts only when the person presses Play.** Nothing starts recording by itself: not opening the popup, not a page loading, not the clean browser opening. A recording takes in the microphone, the gaze and what is typed. (`extension/shared/panel.js`, `environment/record.js`)
- **content.js reports through background.js, not straight to the backend.** Chrome's Private Network Access policy blocks requests from a page's context to loopback, and a content script counts as the page. ([architecture.md](architecture.md))
- **The backend accepts only EyeNav's own extension id, not any extension.** Every installed extension can reach loopback. The id is pinned through the `key` in `manifest.json`. (`backend/security.py`)
- **A field's text is recorded once, when the field is left, as its whole value.** Recording per keystroke would give a step per letter, and the replay clears the field before typing, so the step holds the field's final state. (`content.js` `handleInputCommit`, step.js `typeInto`)
- **Scrolls and resizes are reported once they settle, and before the next action.** A long scroll is one step with its final position, and it never lands after the click that followed it. (`createSettledReporter` in content.js)
- **A double click is one step.** The first click is reported when it happens, since until the second it is just a click. The logger then merges it with the double click on the same element. Two click steps would replay too far apart to count as a double click. (`interaction_logger.py`)
- **Only the last of several addresses in a row is checked.** A page that redirects itself passes through addresses the replay may not stop at long enough to see. (`interaction_logger.py`)
- **A voice command's echo is dropped.** The page also reports what a voice command did, and recording both would type the text twice, or go back two pages. In the gaze-and-voice mode the page's reports of text, Enter, Back and Forward are dropped. In `all`, where the keyboard works too, only the report that matches a voice command is. (`skip_in_modes` in main.py, `is_voice_echo` in interaction_logger.py)
- **Secrets never leave the browser.** Password fields, payment card fields and one-time codes are not recorded. Secret URL parameters are replaced by `*` in background.js, before anything reaches the backend, and the replay takes any value there. (`holdsSecret` in content.js, `withoutSecrets` in background.js)
- **Write no step rather than a wrong one.** `to_gherkin_step` returns `None` for an event it can't replay faithfully. A missing step shows up as a failed replay; a wrong one can pass while doing something else.

## Locators

- **One locator per click, used for both the scroll and the click.** The step can then break in one way only. (`feature_writer.py`)
- **A locator must match only that element among the visible ones**, checked on the page as it is when recording. Hidden copies, such as the phone-only menu many sites repeat, don't count. (`locatesOnly` in locator.js)
- **Ids that look generated at runtime are never used**, because they change on the next load. (`looksGenerated`)
- **A click on something that isn't a control is replayed where it landed**, not at the element's center, which may hold a link that was never clicked. (`clickOffset`)

## Replaying

- **The replay uses the same Chromium build and settings as the recording**, with an empty profile. A recording made in everyday Chrome depends on that profile's accounts, cookies and extensions, and Kraken's page wouldn't be the same. (`environment/launch.js`)
- **Waits are for a condition, never for a fixed time.** A pause long enough for a slow site wastes time on every fast one, and still fails on a slower one. ([recorded-tests.md](recorded-tests.md#how-the-replay-waits))
- **A page is ready when its document is**, not when every ad, video and analytics script has loaded. One slow resource made steps time out on pages that were long usable. (`hooks.js`, `patches/devtools+7.40.0.patch`)
- **Before clicking, the replay waits until nothing covers the element, and fails saying why if that never happens.** Clicking whatever was on top let a step pass while doing nothing. (`clickWhenClickable` in step.js)
- **Steps that old recordings use are never removed.** Recordings live on people's computers, outside git. (`I click on tag with id {string}`)
- **Kraken stays at `kraken-node` 1.0.24, with patches.** Newer Cucumber and WebdriverIO majors don't run with it. `npm audit fix --force` would replace Kraken itself. `overrides` takes the fixes that keep the major version. (`testing/package.json`, `testing/patches/`)
- **Each replay gets a folder of its own.** Kraken runs every `.feature` in its `features/` folder, so replaying one recording means a folder with only that one. (`testing/replay.js`)

## Measuring

- **The bench compares what the site received, not only Kraken's verdict.** A step can pass while it clicks something covering its target, and only the requests show it. ([playwright.md](playwright.md#writing-a-bench-scenario))
- **The bench presses EyeNav's own Play and Stop, in the clean browser, with real input.** It measures what a person's recording would be, not a shortcut through the backend.

## Data and tools

- **Recordings are not in git**, including the copies in `testing/features/`. They hold what people typed on real sites.
- **Tests record into a temporary folder, and the backend's suite refuses to run otherwise.** The real recordings have no backup. (`backend/tests/__init__.py`)
- **Deleting a recording from the panel moves only its `.feature` to the system's Trash.** The person can restore it, and its reports stay. (`trashRecording` in `interface/front/project.js`)
- **The panel shows Kraken's reports with EyeNav's look, without changing the files.** The style is added when the page asks for a report. (`interface/front/server.js`)
- **The panel has no dependencies.** It must start with only Node, so it can install everything else. (`interface/front/`)
- **The extension's scripts are plain scripts that share `shared/config.js`, not ES modules.** Content scripts and the service worker can't share modules without a bundler, and the extension has no build step.
