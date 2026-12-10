---
name: add-bench-scenario
description: Add a scenario to EyeNav's controlled bench (testing/evaluation/bench), the Playwright code that acts like a person while the real EyeNav records, then replays the recording with Kraken and compares what the site received. It covers the site's pages, the scenario's act(), running it and reading the result. Use it to measure a kind of action end to end, or to reproduce a replay failure on a site that never changes.
---

# Add a bench scenario

Read [docs/agents/playwright.md](../../../docs/agents/playwright.md) first. Its rules for `act` and for the site are what make the measurement mean something.

## 1. Decide what it measures

- **Pick the actions it is for.** Look at the scenario table in `docs/agents/playwright.md` and each scenario's `covers` in `testing/evaluation/bench/scenarios.js`. If one already covers the action, extend that one instead.
- **If it reproduces a replay that failed on a real site**, keep only what made it fail: the smallest page that still shows it.
- **Choose its name:** one lowercase word, not already used. It becomes the paths of its pages, `--only <name>`, the panel's checkbox and a row of the results.

## 2. Make its pages

In `testing/evaluation/bench/site.js`, add the pages to `PAGES`, every path starting with `/<name>`:

```js
'/<name>': () => page('<Title>', `
    <a href="/<name>/next">Next</a>
    <button onclick="${send('/<name>/pressed')}">Press</button>`),
'/<name>/next': () => page('<Title> 2', `<button onclick="${send('/<name>/next/pressed')}">Done</button>`),
```

- **Every action leaves a request.** A button calls `send(…)`, a form posts, a link loads a page. That is what the replay is compared on.
- **The same page on every load.** Anything timed or made up uses fixed values, and the page says so in a comment.
- **Nothing from outside the site:** no CDN, no fonts, no network.

## 3. Write the scenario

Add it to `testing/evaluation/bench/scenarios.js`:

```js
{
    name: '<name>',
    start: '/<name>',
    covers: '<the actions it is there for, in a few words>',
    async act(page, browser) {
        await page.click('text=Next');
        await page.waitForURL('**/<name>/next');
        await browser.pause();
        await page.click('text=Done');
    },
},
```

Follow the rules in playwright.md:

- act through real input, as a person does;
- do what happens outside the page through `browser.*`;
- pause between actions;
- wait only for what a person waits for;
- give a scroll about 1200 ms;
- end with something the site sees.

## 4. Check it

1. Run `npm test` from the repository root. `bench.test.js` checks that the scenario starts on a page of the site and that the pages' scripts parse. `agents.test.js` checks that the scenario is in playwright.md's table.
2. Stop any backend on port 5001: the bench starts its own, recording into a temporary folder.
3. From the repository root, run:

   ```bash
   npm run bench -- --only <name> --times 3
   ```

   It needs `npm install` in `environment/` and `testing/`, and the backend's venv.
4. Read the table. `replays passed` and `same as recording` should both be `3/3`.
5. Open the newest `testing/reports/bench-<date>.json`. Find the scenario in `scenarios`, and read its `feature`, the recording:
   - each action should be the one step you expected, with the locator you expected ([docs/agents/recorded-tests.md](../../../docs/agents/recorded-tests.md));
   - `requests` is what the site received while recording. Each run in `runs` has its own `requests` and `same`. When they differ, the run also has `at`, `expected` and `got`, the first request that differs, which the bench also prints under its table.

## 5. When it isn't 3/3

That is a finding about EyeNav, which is what the bench is for. Don't change `act` or the page until the problem goes away. Find which layer is wrong:

| What you see | Where the problem is |
|---|---|
| A step missing, extra, or with the wrong locator in `feature` | The recording: `content.js`, `background.js`, `locator.js`, the backend |
| `failed at step N`, with the reason | The replay: `step.js`, or a locator that doesn't survive a new load |
| Passed, but `same` is false | The replay acted on something else. Compare `expected` with `got`. |
| Different from run to run | A race: a timing the recording or the replay depends on |

Fix it with the [add-recorded-action](../add-recorded-action/SKILL.md) skill's layers and tests, or report it with the scenario that shows it.

## 6. Document it

- Add a row to the scenario table in `docs/agents/playwright.md`.
- If it is a new kind of page, add it to the README's "Controlled bench" paragraph, which lists them.
- The control panel lists the scenario after it restarts.
