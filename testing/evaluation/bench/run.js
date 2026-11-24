#!/usr/bin/env node
/**
 * The controlled bench. Each scenario (scenarios.js) is recorded on the
 * bench's own site (site.js) with the real EyeNav, in the clean recording
 * environment, pressing the popup's own Play and Stop. Then the recording is
 * replayed with Kraken several times, and what the site received during
 * each replay is compared with what it received while recording:
 *
 *   npm run bench                                  every scenario, 3 replays each
 *   npm run bench -- --times 5 --only form,search
 *
 * A replay counts as reproducing the recording only if Kraken passed every
 * step AND the site received the same requests, in the same order: a step
 * can pass without doing what was recorded (a click that lands on something
 * covering its target).
 *
 * The bench starts a backend of its own that records into a temporary
 * folder, never into backend/test_sessions/, so one already running on port
 * 5001 has to be stopped first. It needs npm install in environment/ and
 * testing/, and the backend's venv. Results: a table here, and everything -
 * recordings, requests, Kraken's verdicts - in testing/reports/bench-<date>.json.
 */
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO = path.join(__dirname, '..', '..', '..');
const BACKEND_URL = 'http://127.0.0.1:5001';
const USAGE = 'Usage: npm run bench [-- --times <n>] [--only <scenario,...>]';

function parseArguments(argv, names) {
    const options = { times: 3, only: null };
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--times') {
            options.times = Number(argv[++i]);
            if (!Number.isInteger(options.times) || options.times < 1) throw new Error(`--times must be a positive whole number\n${USAGE}`);
        } else if (argv[i] === '--only') {
            options.only = String(argv[++i] || '').split(',').filter(Boolean);
            const unknown = options.only.filter(name => !names.includes(name));
            if (!options.only.length || unknown.length) throw new Error(`Unknown scenario ${unknown.join(', ') || '(none given)'}; there are: ${names.join(', ')}\n${USAGE}`);
        } else {
            throw new Error(`Unknown option ${argv[i]}\n${USAGE}`);
        }
    }
    return options;
}

/**
 * What Kraken said about one run of testing/replay.js.
 * @returns {{passed: boolean, steps: ?number, text: string}}
 */
function parseReplayOutput(output) {
    const passed = /Run 1: passed (\d+)\/(\d+) steps/.exec(output);
    if (passed) return { passed: passed[1] === passed[2], steps: Number(passed[2]), text: passed[0].replace('Run 1: ', '') };
    const failed = /Run 1: (failed at step \d+ of (\d+): .*)\n\s*(.*)/.exec(output);
    if (failed) return { passed: false, steps: Number(failed[2]), text: `${failed[1]} - ${failed[3]}` };
    return { passed: false, steps: null, text: output.trim().split('\n').slice(-3).join(' | ') || 'no output' };
}

/** Whether the site received the same requests, in the same order; if not, the first that differs. */
function compareRequests(recorded, replayed) {
    const length = Math.max(recorded.length, replayed.length);
    for (let i = 0; i < length; i++) {
        if (recorded[i] !== replayed[i]) {
            return { same: false, at: i + 1, expected: recorded[i] ?? '(nothing more)', got: replayed[i] ?? '(nothing more)' };
        }
    }
    return { same: true };
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function backendStatus() {
    try {
        const response = await fetch(`${BACKEND_URL}/status`, { signal: AbortSignal.timeout(2000) });
        return await response.json();
    } catch {
        return null;
    }
}

async function waitFor(condition, timeoutMs, what) {
    const until = Date.now() + timeoutMs;
    while (Date.now() < until) {
        if (await condition()) return;
        await wait(200);
    }
    throw new Error(`Timed out after ${timeoutMs / 1000} s waiting for ${what}`);
}

/** A backend of the bench's own, recording into `dataDir`. */
async function startBackend(dataDir) {
    const python = path.join(REPO, 'backend', 'venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python3');
    if (!fs.existsSync(python)) throw new Error(`No backend venv at ${python}: create it as the README says`);
    if (await backendStatus()) {
        throw new Error(`A backend is already running at ${BACKEND_URL}. Stop it: the bench starts its own, so that nothing it records goes into backend/test_sessions/.`);
    }
    const log = path.join(dataDir, 'backend.log');
    const out = fs.openSync(log, 'a');
    const backend = spawn(python, ['main.py'], {
        cwd: path.join(REPO, 'backend'), env: { ...process.env, EYENAV_DATA_DIR: dataDir }, stdio: ['ignore', out, out],
    });
    try {
        await waitFor(async () => Boolean(await backendStatus()), 60000, `the backend (its log: ${log})`);
    } catch (error) {
        backend.kill();
        throw error;
    }
    return {
        stop: () => new Promise((resolve) => {
            if (backend.exitCode !== null) return resolve();
            backend.once('exit', resolve);
            backend.kill();
        }),
    };
}

/** Runs testing/replay.js once on `recording`; the site keeps answering meanwhile. */
function replayOnce(recording, dataDir) {
    return new Promise((resolve) => {
        const child = spawn(process.execPath, [path.join(REPO, 'testing', 'replay.js'), recording, '--times', '1'], {
            cwd: path.join(REPO, 'testing'), env: { ...process.env, EYENAV_DATA_DIR: dataDir },
        });
        let output = '';
        child.stdout.on('data', (chunk) => { output += chunk; });
        child.stderr.on('data', (chunk) => { output += chunk; });
        child.on('close', () => resolve(parseReplayOutput(output)));
    });
}

/** The recording browser while a scenario records, so a Ctrl+C can close it and delete its profile too. */
let recordingBrowser = null;

async function closeRecordingBrowser() {
    if (!recordingBrowser) return;
    const { context, profile } = recordingBrowser;
    recordingBrowser = null;
    await context.close().catch(() => {});
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

/** Records `scenario` with the real extension; returns its .feature and what the site received meanwhile. */
async function recordScenario(scenario, site, dataDir) {
    const { chromium } = require(path.join(REPO, 'environment', 'node_modules', 'playwright'));
    const environment = require(path.join(REPO, 'environment', 'launch'));
    const recordings = path.join(dataDir, 'test_sessions');
    const before = new Set(fs.existsSync(recordings) ? fs.readdirSync(recordings) : []);

    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'eyenav-bench-profile-'));
    const context = await chromium.launchPersistentContext(profile, environment.buildLaunchOptions(environment.loadEnvironmentConfig()));
    recordingBrowser = { context, profile };
    try {
        const isEyeNav = (worker) => environment.isEyeNavWorker(worker.url());
        const worker = context.serviceWorkers().find(isEyeNav) || await context.waitForEvent('serviceworker', { predicate: isEyeNav, timeout: 10000 });
        await worker.evaluate((flag) => chrome.storage.session.set({ [flag]: true }), environment.CLEAN_ENVIRONMENT_FLAG);

        const firstRequest = site.requests.length;
        const page = context.pages()[0] || await context.newPage();
        await page.goto(site.url + scenario.start, { waitUntil: 'domcontentloaded' });

        // EyeNav's popup, opened as a tab: its own buttons start and stop the session.
        const popup = await context.newPage();
        await popup.goto(`chrome-extension://${environment.EXTENSION_ID}/popup/popup.html`);
        await popup.click('#mode-mouse-keyboard');
        await popup.waitForSelector('#play-button', { state: 'visible' });
        const tabId = await popup.evaluate(async (url) => (await chrome.tabs.query({ url })).map(tab => tab.id)[0], page.url());
        await page.bringToFront();   // Play records in the tab in front, as from the toolbar
        await popup.evaluate(() => document.getElementById('play-button').click());
        await waitFor(async () => (await backendStatus() || {}).sessionActive === true, 20000, 'the session to start');
        await wait(1000);

        const browser = {
            pause: (ms = 700) => wait(ms),
            reload: () => popup.evaluate((id) => chrome.tabs.reload(id), tabId).then(() => page.waitForLoadState('domcontentloaded')),
            // Chrome reports a navigation the DevTools protocol asks for as "typed",
            // the same as an address typed in the address bar.
            typeAddress: (address) => page.goto(site.url + address, { waitUntil: 'domcontentloaded' }),
            back: () => page.goBack({ waitUntil: 'domcontentloaded' }),
            forward: () => page.goForward({ waitUntil: 'domcontentloaded' }),
        };
        await scenario.act(page, browser);
        await wait(1500);            // the last reports, and a scroll's, settle

        await popup.evaluate(() => document.getElementById('play-button').click());
        await waitFor(async () => (await backendStatus() || {}).sessionActive === false, 20000, 'the session to stop');
        const requests = site.requests.slice(firstRequest);

        const recording = fs.readdirSync(recordings).find(file => file.endsWith('.feature') && !before.has(file));
        if (!recording) throw new Error('Stop wrote no .feature');
        return { recording: path.join(recordings, recording), requests };
    } finally {
        await closeRecordingBrowser();
        // A scenario that failed before Stop leaves its session recording, and
        // the next popup would find it instead of offering to start one.
        if ((await backendStatus() || {}).sessionActive) await fetch(`${BACKEND_URL}/stop`, { method: 'POST' }).catch(() => {});
    }
}

async function main() {
    const scenarios = require('./scenarios');
    const { startSite } = require('./site');
    const options = parseArguments(process.argv.slice(2), scenarios.map(s => s.name));
    const chosen = options.only ? scenarios.filter(s => options.only.includes(s.name)) : scenarios;

    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eyenav-bench-'));
    const site = await startSite();
    let backend = null;
    // What is left behind however the bench ends: the recording browser and
    // its profile, the backend, the site, the temporary folder with the recordings.
    const cleanUp = async () => {
        await closeRecordingBrowser();
        if (backend) await backend.stop();
        await site.close().catch(() => {});
        fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    };
    // Ctrl+C reaches the bench twice - the terminal signals the whole group,
    // and npm run passes it on to its script too - so every one is handled,
    // the first by cleaning up: an unhandled second would end the bench halfway.
    let stopping = false;
    const interrupted = () => {
        if (stopping) return;
        stopping = true;
        console.log('\nStopped: closing the bench\'s backend and deleting its temporary folder.');
        cleanUp().finally(() => process.exit(130));
    };
    process.on('SIGINT', interrupted);
    process.on('SIGTERM', interrupted);
    const results = [];
    try {
        backend = await startBackend(dataDir);
        for (const scenario of chosen) {
            process.stdout.write(`${scenario.name}: recording... `);
            const result = { name: scenario.name, covers: scenario.covers, runs: [] };
            results.push(result);
            try {
                const { recording, requests } = await recordScenario(scenario, site, dataDir);
                result.feature = fs.readFileSync(recording, 'utf8');
                result.requests = requests;
                for (let run = 1; run <= options.times; run++) {
                    process.stdout.write(`replay ${run}/${options.times}... `);
                    const firstRequest = site.requests.length;
                    const verdict = await replayOnce(recording, dataDir);
                    const replayed = site.requests.slice(firstRequest);
                    result.runs.push({ ...verdict, requests: replayed, ...compareRequests(requests, replayed) });
                }
            } catch (error) {
                result.error = error.message;
            }
            process.stdout.write('\n');
        }
    } finally {
        process.off('SIGINT', interrupted);
        process.off('SIGTERM', interrupted);
        await cleanUp();
    }

    const steps = (feature) => (feature || '').split('\n').filter(line => /^\s+(Given|And) /.test(line)).length;
    console.log('');
    console.table(results.map(r => ({
        scenario: r.name,
        steps: r.error ? '-' : steps(r.feature),
        'replays passed': r.error ? '-' : `${r.runs.filter(x => x.passed).length}/${r.runs.length}`,
        'same as recording': r.error ? '-' : `${r.runs.filter(x => x.passed && x.same).length}/${r.runs.length}`,
    })));
    for (const r of results) {
        if (r.error) console.log(`${r.name}: could not be recorded: ${r.error}`);
        r.runs.forEach((run, i) => {
            if (!run.passed) console.log(`${r.name}, replay ${i + 1}: ${run.text}`);
            else if (!run.same) console.log(`${r.name}, replay ${i + 1}: request ${run.at} was ${run.got}, recording had ${run.expected}`);
        });
    }

    const reports = path.join(REPO, 'testing', 'reports');
    fs.mkdirSync(reports, { recursive: true });
    const out = path.join(reports, `bench-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
    fs.writeFileSync(out, JSON.stringify({ date: new Date().toISOString(), times: options.times, scenarios: results }, null, 2));
    console.log(`\nEverything, recordings included: ${path.relative(process.cwd(), out)}`);

    const reproduced = results.every(r => !r.error && r.runs.every(run => run.passed && run.same));
    process.exitCode = reproduced ? 0 : 1;
}

if (require.main === module) {
    main().catch((error) => {
        console.error(error.message);
        process.exitCode = 1;
    });
}

module.exports = { parseArguments, parseReplayOutput, compareRequests };
