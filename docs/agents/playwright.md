# Playwright in EyeNav

Playwright doesn't write EyeNav's tests: the recorded `.feature` files are written by the backend and replayed by Kraken ([recorded-tests.md](recorded-tests.md)). Playwright is used in three places, and this guide says how to write code for each:

1. [environment/](../../environment/): the clean browser that recordings are made in.
2. [testing/evaluation/bench/](../../testing/evaluation/bench/): the bench's scenarios, which act like a person while the real EyeNav records.
3. [testing/unit/locator.test.js](../../testing/unit/locator.test.js) and [compare-locators.js](../../testing/evaluation/compare-locators.js): the click locators, checked on real pages.

Every use loads the one Playwright that [environment/package.json](../../environment/package.json) pins, from `environment/node_modules`, so they all use the same Chromium build, and Kraken replays in it too.

## The clean recording browser

[environment/launch.js](../../environment/launch.js) says what the browser is made of; [environment/record.js](../../environment/record.js) opens it. launch.js has no browser in it, so it can be unit tested ([environment.test.js](../../testing/unit/environment.test.js)).

- `buildLaunchOptions` gives Playwright's Chromium:
  - a new empty profile, with only EyeNav loaded (`--disable-extensions-except`, `--load-extension`);
  - the real window's size (`viewport: null`), so the page sees each resize;
  - the language, timezone and color scheme from [environment.json](../../environment/environment.json);
  - fixed display preferences (`FIXED_MEDIA`).
- `loadEnvironmentConfig` and `checkEnvironmentConfig` read and validate `environment.json`. `WINDOW_LIMITS` bounds the window size; the control panel's form uses the same limits.
- **The replay must match the recording.** `replayCapabilities` and `pageSettingsCommands` give Kraken's browser the same build and settings, sent over the DevTools protocol by `testing/features/web/support/hooks.js`. A setting added to the recording browser has to reach the replay the same way, through launch.js, with a test for both sides.
- record.js sets `CLEAN_ENVIRONMENT_FLAG` in the extension's session storage, so EyeNav says to close the window after Stop. When the window closes, record.js stops a session still recording and deletes the profile.

## Writing a bench scenario

The bench measures whole recordings on a site that never changes. For each scenario it:

1. opens the clean browser on the scenario's first page;
2. presses Play in EyeNav's own popup (mouse and keyboard mode);
3. runs the scenario's `act`;
4. presses Stop;
5. replays the new `.feature` with Kraken, `--times` times.

A replay **passed** if Kraken passed every step. It is **the same as the recording** if the site also received the same requests, in the same order (`compareRequests` in [run.js](../../testing/evaluation/bench/run.js)). A step can pass without doing what was recorded, such as a click landing on something that covers its target; the requests show it.

### The scenarios

A scenario lives in [scenarios.js](../../testing/evaluation/bench/scenarios.js), and its pages in [site.js](../../testing/evaluation/bench/site.js). These are the ones there now:

| Scenario | What it is there for |
|---|---|
| `form` | Typing, a `<select>`, a checkbox through its label, text on several lines, a form sent by POST |
| `search` | Text typed and a suggestion clicked at once, which loads another page right away |
| `notice` | Escape, the browser's reload, an address typed in the address bar |
| `history` | Links, then the browser's Back and Forward |
| `menu` | Links in menus that open on hover, with a hidden phone-only copy of the same links |
| `tabs` | A link that opens a new tab, a click in it, closing it, a click back in the first tab |
| `dynamic` | Ids made up on every load, a button that appears late |
| `components` | A button inside a shadow root, a link drawn on an image (image map) |
| `long` | Scrolling the page and a box of its own with the mouse wheel, clicks far down |
| `busy` | A cover while loading, disabled buttons, a label over a field, a button that never stops moving |
| `double` | Double clicks, and one on a button its first click turns into another |
| `editor` | Text typed into a rich text editor, Escape in it, a click elsewhere |

### A scenario's parts

```js
{
    name: 'history',          // one lowercase word: --only history, the panel's checkbox, the results
    start: '/history',        // the site's page it starts on
    covers: "links, then the browser's Back and Forward",   // why it exists; the panel shows it
    async act(page, browser) {
        await page.click('text=Second page');
        await page.waitForURL('**/history/2');
        await browser.pause();
        await page.click('text=Third page');
        await page.waitForURL('**/history/3');
        await browser.pause();
        await browser.back();
        await browser.back();
        await browser.pause();
        await browser.forward();
        await browser.forward();
        await browser.pause();
        await page.click('text=On the third page');   // sends a request: the site sees the replay got here
    },
},
```

`page` is the scenario's tab. `browser` does what happens outside the page:

| Call | What it does |
|---|---|
| `browser.pause(ms)` | A person's pause between two actions. 700 ms by default. |
| `browser.reload()` | Chrome's own reload (`chrome.tabs.reload`), not a script's. |
| `browser.typeAddress(path)` | An address typed in the address bar. Chrome reports it as typed. |
| `browser.back()`, `browser.forward()` | The browser's Back and Forward. |

### Rules for `act`

1. **Act through real input, as a person does.** Use `page.click`, `page.dblclick`, `page.hover`, `page.keyboard.type` and `press`, and `page.mouse.move`, `wheel` and `click`. EyeNav records what the browser reports about real input, in the order a person produces it.
   - Use `page.selectOption` only for a native `<select>`: Chromium draws its list outside the page, where no click reaches.
   - Don't use `page.fill`, `page.evaluate` to click or set values, or `dispatchEvent`. They skip events EyeNav listens for, or make ones no person makes, so the scenario would measure something no user does.
2. **Do what happens outside the page with `browser`**, not with your own `page.reload()` or `page.goto()`. Each helper does it the way Chrome reports a person doing it: the reload through Chrome's own reload, an address on the bench's site.
3. **Pause between actions** with `browser.pause()`, as a person does. Leave a pause out only when speed is the point (as `search` does), and say so in a comment.
4. **Wait for what a person waits for**, and nothing else: `page.waitForURL` after a link, and `page.waitForSelector` until a cover is gone or a button is enabled (as `busy` does). Use `{ force: true }` only where a person would click anyway, and comment it.
5. **Give a scroll time to settle.** content.js reports a scroll once it stops. After `page.mouse.wheel`, pause about 1200 ms before the next action.
6. **For a new tab**, take it from the click that opens it: `Promise.all([page.context().waitForEvent('page'), page.click(…)])`. To go back to the first tab, use `page.bringToFront()` (see `tabs`).
7. **End with something the site sees**, such as a button that sends a request or a page load. The comparison only catches a replay that did something else if that something reaches the server.
8. **Don't work around EyeNav.** If the recording or its replay is wrong, that is what the bench is for. Fix EyeNav, or report it; don't change `act` until the problem goes away.

### The site

`PAGES` in site.js maps each path to its page:

```js
'/history': () => page('History 1', '<a href="/history/2">Second page</a>'),
'/history/3': () => page('History 3', `<button onclick="${send('/history/3/pressed')}">On the third page</button>`),
```

- **Every path starts with the scenario's name** (`/history`, `/history/2`), so pages don't clash.
- **Every action leaves a request.** A button calls `send('/<path>/pressed')`, which POSTs to the server, and the server keeps every request in order. Links and forms leave their own.
- **The same page on every load.** Nothing is random or timed, except where the page is about that, and then it is fixed: `dynamic` makes up ids on every load, and shows its late button after 1.5 s.
- **Nothing from outside.** Every resource comes from this server: no CDN, no fonts, no network. Pages are never cached.
- **Scripts are plain browser JavaScript** inside the HTML. [bench.test.js](../../testing/unit/bench.test.js) checks that they parse and that every scenario starts on a page of the site.

### Checking a scenario

```bash
npm run bench -- --only <name> --times 3
```

It needs `npm install` in `environment/` and `testing/`, and the backend's venv. It starts its own backend, recording into a temporary folder, so stop any backend already on port 5001.

Expect `replays passed` and `same as recording` to be `3/3`. Then read the recording in `testing/reports/bench-<date>.json`. Each action should be the one step you expected, with the locator you expected ([recorded-tests.md](recorded-tests.md)). The [add-bench-scenario](../../.claude/skills/add-bench-scenario/SKILL.md) skill goes through it step by step.

## Testing locators on real pages

[locator.test.js](../../testing/unit/locator.test.js) checks [extension/locator.js](../../extension/locator.js) in Chromium, because XPath, CSS and shadow DOM have to behave exactly as in a browser.

- `open(html)` puts the page in with `page.setContent`, loads locator.js and the shadow DOM library WebdriverIO uses for `>>>`, and records what each click would report. It also stops links and forms, so the page stays put.
- `record(selector)` clicks with Playwright, as a person would, and returns:
  - what EyeNav recorded;
  - whether the replay's lookup lands on the element that was clicked (the first visible match of the XPath, or the shadow lookup);
  - whether it lands on no other visible element.
- A new locator rule gets a test here, with the smallest page that shows it: one that breaks without the rule.
- Without `npm install` in `environment/` and `testing/`, the tests skip themselves with a message instead of failing.

[compare-locators.js](../../testing/evaluation/compare-locators.js) measures a change to locator.js on real sites. It compares the version at a git revision with the working tree, before and after simulated changes to each page. It only checks whether each lookup lands on the right element.
