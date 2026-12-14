# EyeNav

EyeNav records end-to-end tests of a web page while you use it, and replays them. You can use the page with the mouse and keyboard, or hands-free: your eyes move the pointer (with a Tobii eye tracker) and your voice clicks, types and scrolls (speech is recognized on your computer, with Vosk). Each action becomes one step of a Gherkin scenario, a `.feature` file that Kraken (Cucumber + WebdriverIO) replays in a clean browser.

- **Record** in a clean browser that is the same every time, so a recording doesn't depend on your accounts, cookies or extensions.
- **Replay** with Kraken in that same browser. Each step finds its element again even when the page has changed a little, and waits for it as a person would.
- **Measure** how reliably recordings replay, on a controlled site that never changes.
- **Do all of it from a control panel**, a page on your computer, without a terminal.

EyeNav is a Chrome extension, which captures what happens on the page and in the browser, and a Python backend, which runs the session and writes the `.feature`. It runs on **macOS** and **Windows**.

## Quick start

You need [Node.js](https://nodejs.org/) 22 or newer and [Python 3.10](https://www.python.org/downloads/). Then:

```bash
git clone https://github.com/TheSoftwareDesignLab/EyeNav.git
cd EyeNav
npm run front
```

1. The [control panel](#control-panel) opens in your browser. In **Settings**, the setup check lists what is missing: install all of it with one button.
2. In **Record and replay**, type the address of the page to test and open the clean browser.
3. In that window, open EyeNav from the Extensions (puzzle piece) icon, choose **Mouse + Keyboard** and press **Play**.
4. Use the page. Press **Stop** and close the window: the test is saved.
5. Back in the panel, the recording is first in **Replay with Kraken**. Replay it, and open its report.

The rest of this README does the same from a terminal, and explains each piece.

## Requirements

|                   | Version  | Notes                                                                                                   |
| ----------------- | -------- | ------------------------------------------------------------------------------------------------------- |
| Python            | **3.10** | `tobii-research 2.1.0` only ships wheels for 3.10                                                       |
| Node.js           | 22+      | For the control panel, the clean browser (recording and replay), Kraken and the unit tests              |
| Google Chrome     | 114+     | Only to record in your own Chrome (side panel API). The clean browser is Playwright's Chromium          |
| Tobii eye tracker | —        | Optional: without one, the mouse moves the pointer and voice commands still work                         |
| Microphone        | —        | For voice commands                                                                                      |

## Installation

The control panel's setup check (in **Settings**) does steps 2, 3 and 5 for you, and shows the command for each.

### 1. Clone

```bash
git clone https://github.com/TheSoftwareDesignLab/EyeNav.git
cd EyeNav
```

### 2. Backend

From `backend/`:

**macOS**

```bash
python3.10 -m venv venv
source venv/bin/activate
pip install -r requirements.txt
```

**Windows (PowerShell)**

```powershell
py -3.10 -m venv venv
venv\Scripts\Activate.ps1
pip install -r requirements.txt
```

The macOS-only packages in `requirements.txt` (`pyobjc-*`, `rubicon-objc`) are skipped automatically on Windows.

The Vosk speech models (English and Spanish) download themselves to `~/.cache/vosk/` the first time voice control starts, so that first run needs internet access.

### 3. Voice command words

`commands.json` at the repository root holds the words of each [voice command](#voice-commands), and the backend reads it from there. The extension can only read files inside `extension/`, so copy it there after editing it:

**macOS**

```bash
./copy-commands.sh
```

**Windows (PowerShell)**

```powershell
Copy-Item commands.json extension\commands.json
```

### 4. Chrome extension

The clean browser loads EyeNav by itself. Load it in your own Chrome only to record there:

1. Open `chrome://extensions/`
2. Enable **Developer mode**
3. Click **Load unpacked** and select `extension/`
4. Check that the extension id is `ineabieboinnonmihnblhngmfhbdilkl` (fixed by the `key` in `manifest.json`). The backend only accepts requests from that id; if yours differs, set `EYENAV_EXTENSION_ID=<your-id>` before starting the backend (`$env:EYENAV_EXTENSION_ID="<your-id>"` in PowerShell).

### 5. Clean browser and Kraken

Run `npm install` in `environment/` (it downloads Playwright's Chromium to `~/Library/Caches/ms-playwright`, or `%USERPROFILE%\AppData\Local\ms-playwright` on Windows) and in `testing/` (Kraken, with EyeNav's patches). Run it in the repository root as well, for the JavaScript linter.

## Recording

Start the backend from the repository root (with the venv active):

```bash
python backend/main.py
```

It listens only on this computer: HTTP on `127.0.0.1:5001` and WebSocket on `127.0.0.1:5002`.

The first time you record with **Eye tracking + Voice**, give the backend the permissions it needs:

- macOS: *System Settings → Privacy & Security*. Allow your terminal **Microphone** and **Accessibility** (the backend moves the pointer).
- Windows: *Settings → Privacy & security → Microphone*. Turn on **Let desktop apps access your microphone**.

Then open EyeNav, choose a [mode](#modes) and press **Play**. A session only starts on Play. Press **Stop** when you are done.

Recordings are written to `backend/test_sessions/` as `.feature` files. They are gitignored and not backed up anywhere, so a deleted one is gone for good. Copy the ones you want to keep into `testing/features/` (`testing/copy.sh`). Set `EYENAV_DATA_DIR=<folder>` before starting the backend to keep `test_sessions/`, `events/` and `transcriptions/` somewhere else.

### Modes

When you open EyeNav from its icon, it asks how you want to use the page:

- **Mouse + Keyboard**, in the popup. You use the page as usual, and EyeNav records each click, text, key and move listed in [What gets recorded](#what-gets-recorded-from-the-page). Choose it to write tests.
- **Eye tracking + Voice**, in the side panel, for hands-free use. The eye tracker moves the pointer to where you look, and [voice commands](#voice-commands) click, type, scroll and go back and forward. The side panel lists the commands and shows each one it heard. Without an eye tracker, the session still records, the mouse moves the pointer and the side panel says no eye tracker was found.

In **Eye tracking + Voice**, text in fields, Enter, and Back and Forward are recorded from the voice commands only. Text typed on the keyboard, and the browser's Back and Forward buttons, are not recorded in this mode. Everything else (clicks, scrolls, Escape, dropdowns, tabs) is recorded as in **Mouse + Keyboard**.

A session runs in one mode. While it records, the other mode can't start: stop it from where it was started.

### Recording in a clean environment

A recording made in your everyday Chrome depends on that profile: signed-in accounts, cookies, history, cache and other extensions all change what the page shows. Kraken replays in an empty browser, so it gets a different page and the steps stop matching. For recordings that replay reliably, record in the clean environment instead: Playwright's bundled Chromium (the same build every time, pinned by `environment/package.json`), a brand-new empty profile with only EyeNav loaded, opened straight on the page the scenario starts from.

With the backend running, from `environment/` (after `npm install` there, [step 5](#5-clean-browser-and-kraken)):

```bash
npm run record -- https://example.com
```

Open EyeNav from the Extensions (puzzle piece) icon in that window, choose a mode and press **Play**. Press **Stop** when done (EyeNav then says the test is saved and to close the window) and close the window, or press Ctrl+C in the terminal. If the window is closed while still recording, the command stops the session itself and the test is saved, as with Stop. The profile is deleted when the window closes, so every recording starts from the same state. The command refuses to start if the backend is not running or a session is already recording.

Window size, language, timezone and color scheme (`"light"` or `"dark"`) are set in `environment/environment.json`. The other display preferences a page can read (reduced motion, forced colors, contrast) are fixed to Playwright's defaults, so they don't depend on how the computer is set either.

### Recording in your own Chrome

With the extension loaded ([step 4](#4-chrome-extension)) and the backend running, open the page, open EyeNav from its toolbar icon, choose a mode and press **Play**. What you see depends on your profile, so the replay may not get the same page.

### Voice commands

In **Eye tracking + Voice**, say these words out loud:

| English | Spanish | What it does |
| --- | --- | --- |
| `click` | `clic` | Clicks where the pointer is |
| `input` … `stop` | `escribir` … `detener` | Types what you say after `input` into the field that has focus, until you say `stop` |
| `input` … `enter` | `escribir` … `enviar` | The same, then presses Enter |
| `go up` / `go down` | `ir arriba` / `ir abajo` | Scrolls under the pointer |
| `back` / `forward` | `atrás` / `adelante` | The browser's Back and Forward |

EyeNav listens in the browser's language: Spanish words if it is Spanish, English ones if it is English. In the clean environment, that is the `locale` in `environment/environment.json` (`en-US` unless you change it). To change the words, edit `commands.json` and copy it into the extension ([step 3](#3-voice-command-words)).

The commands act through the browser, as a person would. Back and Forward press Chrome's own shortcuts for each system: <kbd>Cmd</kbd>+<kbd>[</kbd> / <kbd>Cmd</kbd>+<kbd>]</kbd> on macOS, <kbd>Alt</kbd>+<kbd>←</kbd> / <kbd>Alt</kbd>+<kbd>→</kbd> on Windows. Dictated text is pasted with <kbd>Cmd</kbd>+<kbd>V</kbd> / <kbd>Ctrl</kbd>+<kbd>V</kbd>. A voice scroll turns the mouse wheel under the pointer: 10 lines on macOS, 4 notches on Windows (about 400 px in Chrome with Windows' default of 3 lines a notch, as far as the replay scrolls).

## What gets recorded from the page

A recording looks like this (the controlled bench's form, shortened):

```gherkin
Feature: Replay of session on Dec 09 at 06:35:46 PM

@user1 @web
Scenario: User interacts with the web page named "Form"

	Given I set the viewport to 1280x693
	Given I navigate to page "http://127.0.0.1:64598/form"
	And I scroll until I can see the element with xpath "//*[@id=\"name\"]"
	And I click on field "Name" with xpath "//*[@id=\"name\"]"
	And I type "Ana María" into field "Name" with xpath "//*[@id=\"name\"]"
	And I select "Colombia" in dropdown "Country" with xpath "//*[@id=\"country\"]"
	And I scroll until I can see the element with xpath "//button[normalize-space()=\"Send\"]"
	And I click on button "Send" with xpath "//button[normalize-space()=\"Send\"]"
	And the page address is "http://127.0.0.1:64598/form/sent"
```

It always starts the same way: the size of the page and the address it started on, when you pressed Play. Then there is one line for each thing you did:

| What you do | Step in the `.feature` |
| --- | --- |
| Click | `I scroll until I can see the element with xpath "…"`, then `I click on button "Save" with xpath "…"` |
| Click inside a shadow root | `I scroll until I can see the element with shadow selector "…"`, then `I click on button "Accept" with shadow selector "…"` |
| Double click | `I double click on element "Report.pdf" with xpath "…"`, in the same forms as a click |
| Type into a field or a `contenteditable` region | `I type "…" into field "Email" with xpath "…"` |
| Dictate text (voice `input`) | `I input "…"` |
| Enter in a single-line text field, or voice `enter` | `I hit enter` |
| Escape, anywhere | `I press escape` |
| Choose an option in a `<select>` | `I select "Option text" in dropdown "Country" with xpath "…"` |
| Scroll the page, or one scrollable element | `I scroll the page to X,Y` / `I scroll the element with xpath "…" to X,Y` |
| Scroll by voice (`go down` / `go up`) | `I scroll down` / `I scroll up` |
| Drag one element onto another (HTML5 drag and drop) | `I drag the element with xpath "…" onto the element with xpath "…"` |
| Resize the window | `I set the viewport to WxH` |
| The browser's Back or Forward, or voice `back` / `forward` | `I go back` / `I go forward` |
| The browser's reload | `I reload the page` |
| An address typed in the address bar, a search typed there, a bookmark | `I navigate to page "…"` |
| The page's address changed | `the page address is "…"` |
| Close a tab, go back to an earlier tab | `I close tab N` / `I switch to tab N` |

In more detail:

- **Clicks.** The step names the element as a person would call it, its role and name (see [Click locators](#click-locators)), or says `tag` when it has no name. A click on something that is not a link, button or field ends in `at X,Y from its center`. Every click is preceded by a step that scrolls the element into view.
- **Double clicks** (opening a file, editing a cell, selecting a word). The first click and the double click are one step. The replay makes it as a person does: a click, then a second one the browser counts as the second. If the first click changed what was under the pointer (an "Edit" that turns into "Save"), the second click is a click on what it landed on. A triple click is replayed as a double click.
- **Text in a field** is read when the focus leaves the field, or before a click elsewhere while the field keeps the focus, as when picking a search suggestion. Enter and Escape in a text field are written after the field's text.
- **Dictated text** is typed into whatever has the focus, so its step has no locator: the replay types it into the element that has the focus at that point, usually the field the previous click went to.
- **Escape** closes a dialog, a menu, a list of suggestions. Held down, it is recorded once.
- **Back and Forward**, however they are asked for (toolbar buttons, trackpad swipe, mouse side buttons, keyboard shortcuts, the Back button's list) and from any page, a PDF included. There is one step per page moved. A page's own "Back" button that calls `history.back()` is recorded only as its click.
- **Reload and the address bar**: the reload button, F5 or Cmd+R; and web addresses only. A page that reloads or moves itself from a script is not recorded: the click that ran it replays it.
- **The page's address** is checked after any step that changed it (a link, a form, Back, Forward, an address typed, a single-page app changing it), in the tab the replay is acting on. Of several addresses in a row (a page redirecting itself), only the last is checked. The replay waits up to 10 s for the page to get there, ignoring tracking parameters (`utm_*`, `fbclid`, `gclid`…), and fails there if it doesn't. The value of a parameter that holds a secret or a one-visit code (`password`, `code`, `state`, `token`, `access_token`, `session`, `sid`, `key`…, in the query or the fragment) never leaves the browser: it is written as `*`, and the replay accepts any value there.
- **Tabs**: a tab a link opens (`target="_blank"`, `window.open`, Cmd+click), closing a tab, going back to an earlier tab. Tabs are numbered in the order they opened, among those still open; tab 1 is the one the session started in. A tab a link opens needs no step: the replay moves to it by itself, as when recording. Tabs that were already open before Play, or opened by hand, are not followed, and closing the last tab is not recorded.
- **Scrolls and resizes** are reported once the gesture has settled (about 300-400 ms without a new event), so a long scroll is one step with its final position. They are always written before the click or edit that follows them.
- **Voice scrolls** replay as a scroll of 400 px, since only the direction is recorded.
- **A voice command is recorded once.** The page also sees what a voice command does through the browser (the pasted text, the Enter, the Back), and in **Eye tracking + Voice** that is not recorded again (see [Modes](#modes)).

What is not recorded:

- a click on the bare page background (on `<body>` itself, no element of it), since there is nothing to point the replay at;
- what is done in a tab opened by hand or already open before Play (the replay has no such tab);
- keys other than Enter and Escape (what was typed is read from the field);
- password fields, and fields the page marks with `autocomplete` as a payment card's details (`cc-*`), a sign-in code (`one-time-code`) or a password (`current-password`, `new-password`);
- a `<select multiple>` (its change event only carries the final selection);
- a browser zoom (it is not a window resize);
- the scrolling a text field does while you type;
- a drop of a file from the desktop;
- drags driven by mouse events instead of the HTML5 drag API (many sortable-list libraries);
- `contenteditable` regions inside an iframe.

## Replaying with Kraken

From `testing/`, after `npm install` there and in `environment/` ([step 5](#5-clean-browser-and-kraken)). `npm install` in `testing/` also applies the EyeNav patches in `patches/` to `kraken-node` and to `devtools` (WebdriverIO's DevTools driver).

To replay recordings straight from `backend/test_sessions/` (or `EYENAV_DATA_DIR`'s `test_sessions/`), without copying them anywhere:

```bash
npm run replay                                   # the newest recording
npm run replay -- test_session_<date>.feature    # a given one
npm run replay -- <recording> <recording> ...    # several, in that order
npm run replay -- --all                          # every one, oldest first
npm run replay -- test_session_<date>.feature --times 3
```

Recordings are replayed one after another, each as many times as `--times` says. Each run says how many steps passed, or which step failed and why, and keeps Kraken's report in `reports/`; with several recordings, the last line says how many passed every run. Every name is looked up before anything runs, so a mistyped one stops the command at once. It runs only the recordings named, whatever is in `features/`.

To run the recordings kept in `features/` instead (copied there with `./copy.sh` on macOS, or by hand on Windows), run every `.feature` directly inside it (subfolders are not run):

```bash
npx kraken-node run
```

A recording and its replay see the same page: Kraken opens the same Chromium build the recording environment uses, with a new empty profile and no extensions, resizes its window so the page is exactly the recorded size (at the screen's own pixel density, as when recording), and applies the language, timezone, color scheme and display preferences from `environment/environment.json` the same way Playwright does when recording. They reach every tab before it loads, including one a link opens, and the steps that follow (going back and forward too) act on that tab. How each step waits for the page is in [How the replay waits](#how-the-replay-waits).

EyeNav records web pages only. Kraken can also test Android apps, which needs Java, the Android SDK and Appium; web replay needs none of them. Kraken still reads `testing/mobile.json` on every run, so leave that file as it is.

`npm audit` in `testing/` still reports vulnerabilities in packages `kraken-node` 1.0.24 depends on: Cucumber 7, WebdriverIO 7, Puppeteer 13, Faker 6 and what they bring in. Fixing them takes newer major versions of those packages, which Kraken does not run with (`npm audit fix --force` would replace Kraken itself), so don't apply it. Where a fixed version keeps the major version (`ws`, `tar-fs`), `overrides` in `testing/package.json` uses it.

## Control panel

`npm run front`, from the repository root, opens a page in your browser to do all of the above without a terminal per command: turn the backend on and off, open the clean recording environment on an address, replay recordings with Kraken (one, several or all, as many times as you choose), and run the tests, linters and controlled bench below. To start, it needs only Node.js 22 or newer and the cloned repository, with no `npm install` of its own: its setup check installs the rest.

```bash
npm run front
npm run front -- --port 5051 --no-open      # another port (5050 by default), without opening the browser
```

The page has four sections, in a side menu (a row of tabs on a narrow window): **Record and replay**, the work done every day, in its order; **Tests**; **Controlled bench**; and **Settings**. The header shows whether the backend is on, whether it is recording and whether the clean browser is open, and whether everything is installed (it leads to the setup check). The output stays at the bottom of every section, with the task running and a button to stop it; it opens by itself when a task starts.

- **Record in the clean browser**: type the page's address (`https://` is added when it has no scheme, and `http://` for a local server such as `localhost:3000`) and open Chromium, as `npm run record` does; if the backend is off, the same button starts it first. Closing the window from the panel stops a session still recording and saves its test, as closing it by hand does. The window size, language, timezone and theme it uses are shown under it, and changed in Settings (`environment/environment.json`).
- **Replay with Kraken**: every recording, newest first, with the page it was made on, how its last replays went (from Kraken's reports in `testing/reports/`) and the step a failed one stopped at. The list can show only those that failed or were never replayed, and be searched by page, address or file name; "All" selects the recordings shown. From there you can look at its steps and open its Kraken report (shown with EyeNav's look; the report in `testing/reports/` stays as Kraken wrote it), and, from its ⋯ menu, keep a copy in `testing/features/` (never over a different file of the same name), show it in its folder, and delete it once you confirm. Deleting moves only the `.feature` to the system's Trash (the Recycle Bin on Windows), where you can restore it; its Kraken reports and its copy in `testing/features/` stay, and a recording being replayed can't be deleted. The first time, the panel reads every Kraken report in the background, which can take a few seconds with many of them: meanwhile the list shows the recordings with "Reading reports…".
- **Tests**: the backend tests (all, or only `test_hardening`), `npm test` and the linters, one task at a time.
- **Controlled bench**: the bench below, with the scenarios to run and how the last run went. It starts its own backend, so the panel offers to stop the one running first.
- **Settings**: the clean environment's window size, language, timezone and theme, and the setup check: whether everything the panel runs is installed. What goes inside the repository it installs with a button, as the [installation](#installation) steps do (the backend's `venv` and packages, Ruff, the clean environment's Chromium, Kraken, ESLint), one at a time or all that is missing at once, and shows the command that does the same in a terminal. Python 3.10 goes on the system, with its own installer, so for it the panel links to its download page; once it is installed, the button makes the backend's `venv` with it (`py -3.10` on Windows). The Chrome extension is loaded by hand, and only to record in your own Chrome ([step 4](#4-chrome-extension)).
- **Output**: what the backend, the browser and each task print, as they print it.

The panel listens only on `127.0.0.1` and answers only its own page, so another site open in your browser can't use it to run anything. Ctrl+C in its terminal, or closing that terminal, stops it along with the backend, browser and task it started. A backend the panel didn't start (`python backend/main.py` in a terminal, or one left on before) is shown as such and left alone when the panel stops; its switch turns it off after asking, stopping a session still recording and saving its test first.

## Tests

Backend (no microphone, Vosk model or eye tracker needed), from `backend/`:

```bash
venv/bin/python3 -m unittest discover -s tests -t .
```

On Windows use `venv\Scripts\python -m unittest discover -s tests -t .`

The tests record into a temporary directory that is removed when the run ends (the suite points `EYENAV_DATA_DIR` at it), so running them never creates, changes or deletes anything in your real `backend/test_sessions/`, `events/` or `transcriptions/`. `tests/__init__.py` refuses to run if `settings` was imported before that redirect.

Extension logic and replay steps, from the repository root (`npm install` there once, for the linter below):

```bash
npm test
```

`locator.test.js` checks the click locators on real pages in the Chromium of the clean recording environment, so it needs `npm install` in `environment/` and `testing/`; without them it is skipped.

### Linters

They only look for certain mistakes: imports and variables that are never used, and names that aren't defined. Neither checks formatting or style.

JavaScript (ESLint, configured in `eslint.config.js`), from the repository root:

```bash
npm run lint
```

Python (Ruff, configured in `backend/ruff.toml`), from `backend/`, after `venv/bin/pip install -r requirements-dev.txt` once:

```bash
venv/bin/ruff check .
```

On Windows use `venv\Scripts\pip install -r requirements-dev.txt` and `venv\Scripts\ruff check .`

### Comparing two versions of the click locators

`testing/evaluation/compare-locators.js` measures on real pages how a change to `extension/locator.js` changes what gets recorded: the version at a git revision (`--before`, `HEAD` by default) against the one in the working tree. For every visible clickable element of each page it records a click with both versions and checks that the replay's lookup finds that same element, now and after simulated changes to the page: an item added before it, a block added above it, an extra wrapper, its text edited, a hidden copy of it, a visible copy of it. It needs `npm install` in `environment/`. From the repository root:

```bash
node testing/evaluation/compare-locators.js --out comparison.json https://example.com/ https://example.org/
```

It only checks whether each lookup lands on the right element. Waits, navigation and a real site changing over time are not part of it.

### Controlled bench

`npm run bench` measures whole recordings, on a site that never changes: `testing/evaluation/bench/site.js` serves, from this machine, one page per kind of action EyeNav records (a form, a search box with suggestions, a notice closed with Escape, Back and Forward, a new tab, content that arrives late, ids made up on every load, a shadow root, an image map, long and scrolling boxes, a page still getting ready, double clicks, a rich text editor). Each scenario in `testing/evaluation/bench/scenarios.js` opens the clean recording environment, presses EyeNav's own Play in its popup, does what a person would there (clicks, keys, mouse wheel, the browser's Back, Forward and reload, an address typed), and presses Stop. The recording is then replayed with Kraken, three times by default.

The site keeps every request its pages make (loads, forms sent, what their buttons send). A replay counts as reproducing its recording only if Kraken passes every step **and** the site received the same requests, in the same order: a step can pass without doing what was recorded, for example a click that lands on something covering its target.

```bash
npm run bench
npm run bench -- --times 5 --only form,search
```

It needs `npm install` in `environment/` and `testing/`, and the backend's venv. It starts its own backend, which records into a temporary folder that is deleted at the end, never into `backend/test_sessions/`, so stop yours first; Ctrl+C stops the bench, its backend and browser, and deletes that folder. It prints a table per scenario, and keeps everything (each recording, the requests, each replay's verdict) in `testing/reports/bench-<date>.json`.

## How it works

```
Play in the popup or side panel ──> the backend starts a session; the .feature gets its header
what you do on the page and in the browser ──> the extension ──> the backend ──> one step in the .feature
a voice command ──> the backend's voice control ──> one step in the .feature
Stop ──> the session ends and the .feature is complete

npm run replay ──> Kraken opens the clean Chromium ──> runs each step
```

[AGENTS.md](AGENTS.md) and [docs/agents/architecture.md](docs/agents/architecture.md) follow this path file by file.

### Click locators

A locator is how a step finds its element again when the page is loaded once more. Locators are built in `extension/locator.js` to survive that: widgets injecting elements, lists rendering in another order, ids generated at runtime.

- A click on something inside a link or button (a `<span>`, an `<img>`, an icon) is recorded as a click on that link or button. An `<a>` without `href` counts as a link too: pages turn it into one with a script, as in a search box's suggestions.
- A click on a link drawn on an image (an image map's `<area>`) is recorded as that link, by its `title`, `alt` or `href`. The browser gives an `<area>` no box of its own, so the replay works out the part of the image it covers and clicks in the middle of it.
- A click on a `<label>` is one step: the click the browser then passes on to its checkbox, radio or field is not recorded again (replaying both would tick and untick a checkbox).
- A click is recorded with one locator, which the replay both scrolls to and clicks: an XPath, or a CSS selector for a click inside a shadow root (below).
- The XPath is the first of these that matches no other visible element on the page: a test id (`data-testid`, `data-test`, `data-cy`, …), the element's `id`, `name`, `aria-label`, `placeholder`, `title`, `alt`, a link's `href`, a link's or button's visible text; then a short path from the nearest ancestor that has a test id or `id`; and only as a last resort the absolute path from `/html`.
- Copies of an element that the page keeps hidden do not count, such as the phone-only version of a link that many sites repeat. The replay acts on the first visible match of the XPath.
- Ids that look generated at runtime (`:r1:`, `skip-button:2`, `ember1234`, `edit-submit--2`, hashes) are never used.
- Each click, field and dropdown is named in its step as a person would call it: its role (`button`, `link`, `field`, `checkbox`, `radio`, `dropdown`, `image`, `element`…) and its name (its `aria-label`, a field's label, an image's `alt`, its `title`, the text of a link or button, a field's placeholder), so a failing replay says what it was about: `No link "Second page" found for xpath …`, `Could not click button "Save" (…): it is disabled`. The name is never what was typed into a field, nor the text of something that is not a control. Recordings made before this replay as they did.
- A link, button or field is clicked at its center when replayed. A click on something else (a banner, a section, an image without a link) also records where it landed, in pixels from the element's center, and is replayed at that point: the element's center may hold a link or button that was never clicked. If the element is smaller when replayed, the point is moved inside it.
- A click inside an open shadow root (cookie banners such as Usercentrics, web components) is recorded with a CSS selector, which the replay looks up through every shadow root (WebdriverIO's `>>>`): the element's own test id, `id`, `name`, `aria-label`, … or, when it has none (the text of a banner), the nearest ancestor that has one followed by the positions down to the element, such as `div[data-testid="uc-message-container"] > div:nth-child(1) > p:nth-child(1)`. Only if nothing up to the shadow host has one is the click recorded on the host.

### How the replay waits

The replay waits for a condition, as a person waits for the page, never for a fixed time:

- Opening a page, going back and going forward, and every step after a click that loads another page, wait for the page's document to be ready (up to 25 s), not for every ad, video or analytics script to finish loading: on a slow site that took longer than a step is given, and a page that never finished loading also kept the browser from closing.
- Each step waits up to 15 s for its element to exist and be visible. Visible means what Playwright means by it: the element takes up space and is not `visibility: hidden`. A transparent element (`opacity: 0`) counts as visible, since it still takes the click: a carousel's arrows before the mouse is over it, an open accordion's indicator, the real input under a styled checkbox.
- Before a click, the replay waits up to 10 s for its element to take it: nothing else at the point it will click (a "Loading..." cover, a banner, a dialog still closing; the element's own label over it, as a floating label on an empty field, passes the click on), the element still on two looks in a row (not sliding in; one that never stops, like a ticker, is clicked after 2 s if nothing covers it), and not disabled, a disabled `<fieldset>` around it included. If it never gets there the step fails saying why (`it is under <div id="cover">`, `it is disabled`, `it kept moving`) instead of clicking whatever is on top, which did nothing while the step passed.
- A link in a menu that opens when the mouse is over it ("Pregrado" opening its list) is recorded as the click on the link: the mouse passing over the menu isn't an action EyeNav records. If the element is still hidden after a second, the replay does what a person does and moves the mouse onto the menu entry it is hidden in (its nearest visible ancestor, if that is small like a menu entry, not a whole section), then goes on once it shows.

## Working on EyeNav with an AI agent

[AGENTS.md](AGENTS.md) explains the project to an AI agent working in this repository, and to any new contributor:

- where everything is;
- how a recording travels through the code;
- the rules that hold everywhere.

[docs/agents/](docs/agents/) goes deep on each part, including the recorded tests and the Playwright code. [.claude/skills/](.claude/skills/) has step-by-step procedures for the usual tasks: adding a recorded action, adding a bench scenario, and checking a change before handing it over. `npm test` checks that these guides still describe the code.

## Platform notes

- Recordings hold what the user typed and dictated. On macOS the backend makes `test_sessions/`, `transcriptions/` and `events/` owner-only (`0700`/`0600`). Windows ignores these POSIX modes, so the files get the default permissions of your user profile folder.
- `cleanup.sh` permanently deletes `test_sessions/` and `transcriptions/`. It shows how many files that is and only continues if you type `delete`; it does nothing when there is no terminal to answer.
- `cleanup.sh`, `copy-commands.sh` and `testing/copy.sh` are Bash scripts; on Windows use Git Bash, WSL, or the PowerShell equivalents above.

## Credits

EyeNav was created by Juan Diego Yepes-Parra as a graduation project at Universidad de los Andes (2024), advised by Camilo Andrés Escobar-Velásquez: *EyeNav: A Novel Accessibility-Driven System for Interaction and Automated Test Generation Using Eyetracking and Natural Language Processing*.

Natalia Erazo extended it in 2026, advised by Camilo Andrés Escobar-Velásquez and Juan Diego Yepes-Parra, to make record-and-replay work with any way of using the page, and to measure how reliably the recordings replay.
