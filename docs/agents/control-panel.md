# The control panel

`npm run front` starts a local page that runs everything EyeNav has, without a terminal per command: the backend, the clean recording browser, replays, tests, the bench and the setup check. The README's [Control panel](../../README.md#control-panel) says what each section does for the user. This guide is about the code in [interface/front/](../../interface/front/).

It is plain Node with no dependencies, and a page in vanilla JavaScript (ES modules, no framework, no build step). It must start on a computer with only Node 22+ and the repository, so it can install everything else.

## The files

| File | What it does |
|---|---|
| [server.js](../../interface/front/server.js) | The HTTP server on `127.0.0.1` (port 5050, `--port`, `EYENAV_FRONT_PORT`). It holds the routes table, the page's files, Kraken's reports with EyeNav's look, and the events stream. It only lets in its own page (`isAllowedRequest`). |
| [supervisor.js](../../interface/front/supervisor.js) | The processes the panel starts and stops: the backend, the clean browser (`environment/record.js`) and one task at a time. It follows the backend through `GET /status` and keeps the last lines each process printed. |
| [jobs.js](../../interface/front/jobs.js) | The tasks: `replay`, `backend-tests`, `node-tests`, `lint`, `bench` and `install`. Each is the command the README gives, as steps, plus a `summarize` that reads its result from the output. |
| [project.js](../../interface/front/project.js) | What the panel reads and writes in the repository: its paths, the recordings and how their replays went, the bench's scenarios and last results, the environment's settings, keeping a recording, moving one to the Trash, opening something with the system. |
| [diagnostics.js](../../interface/front/diagnostics.js) | The setup check: whether each tool is installed, and how to fix it. |
| [install.js](../../interface/front/install.js) | What the setup check installs inside the repository, for each platform, and the command to do the same in a terminal. |
| [public/](../../interface/front/public/) | The page: `index.html`, `app.js`, `strings.js` (English and Spanish), `style.css`, and `report.css` and `report.js`, which theme Kraken's reports. |

## How it works

- **The page never polls.** It opens `GET /api/events` (Server-Sent Events) and redraws on each event:
  - `state`: the backend, the browser, the task running and its last result;
  - `log`: a line some process printed;
  - `backlog`: the lines so far, when the page connects;
  - `recordings`: the list changed.

  Actions are `POST /api/...` with a JSON body. The routes table is `routes` in `createFrontServer`.
- **One task at a time.** `supervisor.startJob(kind, job)` refuses a second one. `runJob` runs every step of the job in order, unless it is stopped, and then calls `summarize(output, codes)` with each step's exit code. That gives the result line the page shows.
- **Every process can be stopped, with what it started.** `spawnLogged` starts each one in its own process group (on Windows, `stopTree` ends the tree instead). Its output is piped line by line to the page, with `PYTHONUNBUFFERED`, `FORCE_COLOR=0` and `NO_COLOR`, so lines arrive at once and without color codes. Closing the panel stops everything it started.
- **A backend the panel didn't start is someone else's.** It is shown as such, and the switch stops it only after asking (`includeOthers`).
- **Paths come from `projectPaths`.** The recordings follow `EYENAV_DATA_DIR`. The features, the reports and `environment/environment.json` are always the repository's. The panel's tests pass their own temporary paths.
- **Kraken's reports are left as Kraken wrote them.** When the page opens one, server.js adds EyeNav's stylesheet and script to the HTML it sends. The file on disk doesn't change.
- **The bench's scenarios** come from `testing/evaluation/bench/scenarios.js` through `require`, which Node caches, so a scenario added while the panel runs shows up after a restart.

## The page

- **Sections** are hash routes: `#record`, `#tests`, `#bench`, `#settings`. Each is a `<section>` in `index.html`.
- **Elements are built with `el(tag, props, children)`.** Text from recordings and processes only ever goes in as `textContent`, never as HTML.
- **Every visible string is in `strings.js`, in English and Spanish**, and is read with `t(key, values)`. An error from the server comes as a `code`, and the page shows `error.<code>`. A new string goes into both languages.
- **Messages** go through `setMessage(node, text, kind)`, into elements with `role="alert"` or `aria-live`.

### Accessibility conventions

The panel is part of a project about browsing without a mouse, so it works fully from the keyboard and with a screen reader.

- **Redraws keep the focus.** An element that is redrawn has a `data-key`, and `focusKey(key)` puts the focus back on it. When the focused element goes away, the focus moves somewhere close that makes sense, never to the page's start: the setup check's title (`tabindex="-1"`) after its last install button, a recording's ⋯ menu after its delete is canceled.
- **A button that can't be used now** gets `aria-disabled="true"`, not `disabled`, so it keeps the focus and is still announced. Its handler checks the same condition before acting (`installAllowed()` for the install buttons).
- **Live regions are redrawn only when their content changes**, so a screen reader doesn't announce the same thing again on every `state` event. The setup check's list does this through `diagnosticsKey()`.
- **Nothing depends on hover or color alone.** States have text, menus open with Enter and close with Escape, and the page works at 375 px wide (the body's grid is `minmax(0, 1fr)`).

## Changing it

- **A new task:**
  1. Add a `case` to `jobs.js` that returns `{ steps, summarize }`, plus `names` when it acts on a list (as `replay` and `install` do), and refuses anything it didn't expect.
  2. Add its `job.<kind>` and result strings in both languages.
  3. Add a test in `front.test.js` for its steps and its summary.
- **A new route:** add a row to `routes` in server.js. If it changes anything, it is a `POST` with a JSON body, so `isAllowedRequest` covers it.
- **A new tool in the setup check:**
  1. Add a check in `diagnostics.js`.
  2. If it goes inside the repository, add an entry to `INSTALLS` in `install.js`, with the command for each platform.
  3. If it goes on the system, add a download link in `SYSTEM_DOWNLOADS`.
- **Test it by hand** with `EYENAV_DATA_DIR` set to a temporary folder and another port (`npm run front -- --port 5059 --no-open`). Don't save the settings form there: `environment/environment.json` is the real file.
