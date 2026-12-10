/**
 * What the control panel reads from and writes to the repository: where
 * things are, the recordings and how their replays went, the bench's
 * scenarios and last results, and the clean environment's settings. The
 * processes it starts are in supervisor.js.
 */
const fs = require('node:fs');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');

const REPO = path.join(__dirname, '..', '..');
const { parseTargetUrl, loadEnvironmentConfig, checkEnvironmentConfig } = require('../../environment/launch');
const { summarize } = require('../../testing/replay');

/** An error the page shows in its own words: `code` names it, `detail` adds what the process said. */
class FrontError extends Error {
    constructor(code, { status = 400, detail = null } = {}) {
        super(detail ? `${code}: ${detail}` : code);
        this.code = code;
        this.status = status;
        this.detail = detail;
    }
}

/**
 * Where everything is. Recordings follow EYENAV_DATA_DIR like the backend
 * and npm run replay do.
 */
function projectPaths(repo = REPO, env = process.env) {
    const dataDir = env.EYENAV_DATA_DIR || path.join(repo, 'backend');
    return {
        repo,
        backend: path.join(repo, 'backend'),
        python: path.join(repo, 'backend', 'venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python3'),
        recordings: path.join(dataDir, 'test_sessions'),
        features: path.join(repo, 'testing', 'features'),
        reports: path.join(repo, 'testing', 'reports'),
        environmentConfig: path.join(repo, 'environment', 'environment.json'),
    };
}

// Hosts on this computer or its local network, which a local server is
// usually on without https: localhost, 127.x, [::1], *.localhost, 10.x,
// 172.16-31.x, 192.168.x.
const LOCAL_HOST = /^(localhost|[^/:?#]+\.localhost|127(\.\d{1,3}){3}|0\.0\.0\.0|\[::1\]|10(\.\d{1,3}){3}|172\.(1[6-9]|2\d|3[01])(\.\d{1,3}){2}|192\.168(\.\d{1,3}){2})(:\d+)?([/?#]|$)/i;

/**
 * The page a recording starts on, as typed in the panel: a full http(s)
 * address, or one without its scheme - http:// for a local server
 * (localhost:3000), https:// for anything else (example.com).
 */
function normalizeTargetUrl(input) {
    const value = String(input ?? '').trim();
    if (!value) throw new FrontError('url-empty');
    // "localhost:3000" also looks like a scheme ("localhost:"), so host:port is checked first.
    const hasScheme = /^[a-z][a-z\d+.-]*:/i.test(value) && !/^[^/:]+:\d+([/?#]|$)/.test(value);
    const address = hasScheme ? value : `${LOCAL_HOST.test(value) ? 'http' : 'https'}://${value}`;
    try {
        const url = parseTargetUrl(address);
        if (!new URL(url).hostname) throw new Error('no host');
        return url;
    } catch (error) {
        throw new FrontError(/Only http and https/.test(error.message) ? 'url-not-http' : 'url-invalid', { detail: value });
    }
}

// ------------------------------------------------------------------ recordings

const RECORDING_NAME = /^[A-Za-z0-9_][\w.-]*\.feature$/;

/** Cucumber {string} escapes, as feature_writer.py writes them. */
const unescapeStep = (text) => text.replace(/\\(.)/g, (_, char) => (char === 'n' ? '\n' : char));

/** The page a recording was made on, where it starts, and how many steps it has. */
function describeRecording(text) {
    const page = /^\s*Scenario:.*named "((?:[^"\\]|\\.)*)"/m.exec(text);
    const start = /^\s*Given I navigate to page "((?:[^"\\]|\\.)*)"/m.exec(text);
    return {
        page: page ? unescapeStep(page[1]) : null,
        url: start ? unescapeStep(start[1]) : null,
        steps: text.split(/\r?\n/).filter(line => /^\s*(Given|When|Then|And|But) /.test(line)).length,
    };
}

/** When the backend started a recording, from its file name (test_session_2026-12-09_15-18-08-333201.feature). */
function recordedAt(name) {
    const parts = /^test_session_(\d{4})-(\d{2})-(\d{2})_(\d{2})-(\d{2})-(\d{2})/.exec(name);
    if (!parts) return null;
    const [year, month, day, hours, minutes, seconds] = parts.slice(1).map(Number);
    return new Date(year, month - 1, day, hours, minutes, seconds).toISOString();
}

/** A recording's file, for a name that came from the page: only a file name, only in the recordings folder. */
function recordingFile(paths, name) {
    if (typeof name !== 'string' || !RECORDING_NAME.test(name)) throw new FrontError('no-recording', { status: 404 });
    const file = path.join(paths.recordings, name);
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new FrontError('no-recording', { status: 404 });
    return file;
}

/**
 * Every recording, newest first, with how its last replays went (newest
 * first, from the reports read so far: readReplayRuns) and whether it is
 * already kept in testing/features/.
 */
function listRecordings(paths) {
    if (!fs.existsSync(paths.recordings)) return [];
    const runs = replayRuns(paths.reports);
    return fs.readdirSync(paths.recordings)
        .filter(name => RECORDING_NAME.test(name))
        .map((name) => {
            const file = path.join(paths.recordings, name);
            const stat = fs.statSync(file);
            const text = fs.readFileSync(file, 'utf8');
            const kept = path.join(paths.features, name);
            return {
                name,
                ...describeRecording(text),
                recordedAt: recordedAt(name) || stat.mtime.toISOString(),
                modified: stat.mtimeMs,
                saved: fs.existsSync(kept) ? (fs.readFileSync(kept, 'utf8') === text ? 'same' : 'different') : null,
                runs: runs[name] || [],
            };
        })
        .sort((a, b) => b.modified - a.modified);
}

/**
 * Keeps a copy of a recording in testing/features/, as testing/copy.sh does,
 * where Kraken runs every .feature with npx kraken-node run. A different
 * file already there under that name is not overwritten.
 */
function saveRecording(paths, name) {
    const file = recordingFile(paths, name);
    const kept = path.join(paths.features, name);
    if (fs.existsSync(kept)) {
        if (fs.readFileSync(kept, 'utf8') === fs.readFileSync(file, 'utf8')) return 'already';
        throw new FrontError('saved-copy-differs', { status: 409 });
    }
    fs.copyFileSync(file, kept);
    return 'saved';
}

// --------------------------------------------------------------- replay runs

const MAX_RUNS_SHOWN = 10;
// Kraken reports never change once npm run replay has moved them into
// reports/, so each is read once. They are read in the background, as a
// report.json holds every screenshot of its replay: hundreds of them take
// seconds to read, and the panel has to keep answering meanwhile. A folder
// that isn't a report yet (still being copied there) is looked at again
// next time.
const runCache = new Map();
const readings = new Map();     // reports folder -> its reading under way

/** One Kraken report folder: the recording it replayed and how that went, or null if it isn't one. */
async function readRun(reportsDir, id) {
    const dir = path.join(reportsDir, id);
    for (const device of await fs.promises.readdir(dir, { withFileTypes: true })) {
        const reportFile = path.join(dir, device.name, 'report.json');
        if (!device.isDirectory() || !fs.existsSync(reportFile)) continue;
        const report = JSON.parse(await fs.promises.readFile(reportFile, 'utf8'));
        const [feature] = report;
        if (!feature || typeof feature.uri !== 'string') return null;
        const { ok, text } = summarize(report);
        return {
            recording: path.basename(feature.uri),
            passed: ok,
            text,
            at: fs.statSync(reportFile).mtime.toISOString(),
            report: fs.existsSync(path.join(dir, 'index.html')) ? `${id}/index.html` : null,
        };
    }
    return null;
}

/**
 * Reads the reports in `reportsDir` that weren't read yet, one at a time, so
 * the panel keeps answering meanwhile. Asked again while it reads, it gives
 * the same reading.
 */
function readReplayRuns(reportsDir) {
    if (!readings.has(reportsDir)) {
        const reading = (async () => {
            if (!fs.existsSync(reportsDir)) return;
            for (const entry of await fs.promises.readdir(reportsDir, { withFileTypes: true })) {
                const key = path.join(reportsDir, entry.name);
                if (!entry.isDirectory() || runCache.has(key)) continue;
                try {
                    const run = await readRun(reportsDir, entry.name);
                    if (run) runCache.set(key, run);
                } catch {
                    // Unreadable for now (being written, or not Kraken's).
                }
            }
        })()
            .catch(() => {})    // The folder itself unreadable: the list says why when it lists it.
            .finally(() => readings.delete(reportsDir));
        readings.set(reportsDir, reading);
    }
    return readings.get(reportsDir);
}

/** The replays of the reports in `reportsDir` read so far (readReplayRuns), by recording name, newest first. */
function replayRuns(reportsDir) {
    if (!fs.existsSync(reportsDir)) return {};
    const byRecording = {};
    for (const entry of fs.readdirSync(reportsDir, { withFileTypes: true })) {
        const run = entry.isDirectory() && runCache.get(path.join(reportsDir, entry.name));
        if (run) (byRecording[run.recording] ||= []).push(run);
    }
    for (const runs of Object.values(byRecording)) {
        runs.sort((a, b) => b.at.localeCompare(a.at));
        runs.splice(MAX_RUNS_SHOWN);
    }
    return byRecording;
}

/** A file in testing/reports/, for a path that came from the page, or null. */
function reportFile(paths, relative) {
    const file = path.resolve(paths.reports, relative);
    if (!file.startsWith(path.resolve(paths.reports) + path.sep)) return null;
    return fs.existsSync(file) && fs.statSync(file).isFile() ? file : null;
}

// --------------------------------------------------------------------- bench

/** The bench's scenarios: name, and what each is there for. */
function benchScenarios(paths) {
    return require(path.join(paths.repo, 'testing', 'evaluation', 'bench', 'scenarios.js'))
        .map(({ name, covers }) => ({ name, covers }));
}

/** What the newest testing/reports/bench-*.json says, per scenario, or null if the bench never ran. */
function latestBench(paths) {
    if (!fs.existsSync(paths.reports)) return null;
    const newest = fs.readdirSync(paths.reports).filter(name => /^bench-.*\.json$/.test(name)).sort().pop();
    if (!newest) return null;
    try {
        const { date, times, scenarios } = JSON.parse(fs.readFileSync(path.join(paths.reports, newest), 'utf8'));
        return {
            date,
            times,
            scenarios: scenarios.map(s => ({
                name: s.name,
                error: s.error || null,
                passed: s.runs.filter(run => run.passed).length,
                same: s.runs.filter(run => run.passed && run.same).length,
                runs: s.runs.length,
            })),
        };
    } catch {
        return null;
    }
}

// ----------------------------------------------------------- clean environment

function readEnvironment(paths) {
    return loadEnvironmentConfig(paths.environmentConfig);
}

/** Writes environment.json as it is laid out in the repository, after the checks record.js makes when it reads it. */
function writeEnvironment(paths, config) {
    let checked;
    try {
        checked = checkEnvironmentConfig(config, 'environment.json');
    } catch (error) {
        throw new FrontError('environment-invalid', { detail: error.message });
    }
    fs.writeFileSync(paths.environmentConfig, [
        '{',
        `  "window": { "width": ${checked.window.width}, "height": ${checked.window.height} },`,
        `  "locale": ${JSON.stringify(checked.locale)},`,
        `  "timezone": ${JSON.stringify(checked.timezone)},`,
        `  "colorScheme": ${JSON.stringify(checked.colorScheme)}`,
        '}',
        '',
    ].join('\n'));
    return checked;
}

// ------------------------------------------------------------- the desktop

/**
 * Moves a file to the system's trash (the Recycle Bin on Windows), from where
 * it can be put back: nothing here deletes a file outright. Rejects if it
 * couldn't, leaving the file where it was.
 */
function moveToTrash(file) {
    let command;
    let args;
    let env = process.env;
    if (process.platform === 'darwin') {
        // trash(8) came with macOS 15; before it, Finder moves it (macOS asks once to let it).
        [command, args] = fs.existsSync('/usr/bin/trash')
            ? ['/usr/bin/trash', ['-s', file]]
            : ['osascript', ['-e', 'on run argv', '-e', 'set theFile to (POSIX file (item 1 of argv)) as alias',
                '-e', 'tell application "Finder" to delete theFile', '-e', 'end run', file]];
    } else if (process.platform === 'win32') {
        // The path goes in the environment, so nothing in it is read as PowerShell.
        command = 'powershell.exe';
        args = ['-NoProfile', '-NonInteractive', '-Command', 'Add-Type -AssemblyName Microsoft.VisualBasic; '
            + "[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($env:EYENAV_TRASH_FILE, 'OnlyErrorDialogs', 'SendToRecycleBin')"];
        env = { ...process.env, EYENAV_TRASH_FILE: file };
    } else {
        [command, args] = ['gio', ['trash', file]];
    }
    return new Promise((resolve, reject) => {
        execFile(command, args, { env, timeout: 30000, windowsHide: true }, (error, stdout, stderr) => {
            if (error) reject(new Error(String(stderr).trim() || error.message));
            else if (fs.existsSync(file)) reject(new Error(`${file} is still there`));
            else resolve();
        });
    });
}

/** Moves a recording to the system's trash (moveToTrash), from where it can be put back. */
async function trashRecording(paths, name, trash = moveToTrash) {
    const file = recordingFile(paths, name);
    try {
        await trash(file);
    } catch (error) {
        throw new FrontError('trash-failed', { status: 500, detail: error.message });
    }
}

/** Opens something with the system: a web address in the default browser, or a file shown in its folder. */
function openWithSystem({ url, reveal }) {
    let command;
    let args;
    let options = {};
    if (process.platform === 'darwin') {
        [command, args] = url ? ['open', [url]] : ['open', ['-R', reveal]];
    } else if (process.platform === 'win32') {
        // explorer wants /select,"path" as one argument, quoted inside.
        [command, args] = url ? ['cmd', ['/c', 'start', '""', url]] : ['explorer', [`/select,"${reveal}"`]];
        options = { windowsVerbatimArguments: true };
    } else {
        [command, args] = ['xdg-open', [url || path.dirname(reveal)]];
    }
    const child = spawn(command, args, { ...options, stdio: 'ignore', detached: true, windowsHide: true });
    child.on('error', () => {});
    child.unref();
}

module.exports = {
    REPO,
    FrontError,
    projectPaths,
    normalizeTargetUrl,
    describeRecording,
    recordingFile,
    listRecordings,
    saveRecording,
    trashRecording,
    moveToTrash,
    readReplayRuns,
    replayRuns,
    reportFile,
    benchScenarios,
    latestBench,
    readEnvironment,
    writeEnvironment,
    openWithSystem,
};
