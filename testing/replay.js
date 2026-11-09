#!/usr/bin/env node
/**
 * Replays one recording with Kraken, without copying it into features/ first:
 *
 *   npm run replay                         the newest recording
 *   npm run replay -- <recording>          a recording, by file name or path
 *   npm run replay -- <recording> --times 3
 *
 * Recordings are looked up in backend/test_sessions/ (or EYENAV_DATA_DIR's
 * test_sessions/, like the backend). Kraken runs every .feature directly in
 * features/ of the folder it is started in, so each run gets a folder of its
 * own with only that recording and this project's step definitions; what is
 * in features/ here is left alone. Each run's Kraken report is kept in
 * reports/, and a summary says which step failed and why.
 */
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TESTING_DIR = __dirname;
const RECORDINGS_DIR = path.join(process.env.EYENAV_DATA_DIR || path.join(TESTING_DIR, '..', 'backend'), 'test_sessions');
const KRAKEN = path.join(TESTING_DIR, 'node_modules', 'kraken-node', 'bin', 'kraken-node');
const USAGE = 'Usage: npm run replay [-- <recording .feature>] [--times <n>]';

function parseArguments(argv) {
    const options = { recording: null, times: 1 };
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--times') {
            options.times = Number(argv[++i]);
            if (!Number.isInteger(options.times) || options.times < 1) throw new Error(`--times must be a positive whole number\n${USAGE}`);
        } else if (argv[i].startsWith('--')) {
            throw new Error(`Unknown option ${argv[i]}\n${USAGE}`);
        } else if (options.recording) {
            throw new Error(`One recording at a time\n${USAGE}`);
        } else {
            options.recording = argv[i];
        }
    }
    return options;
}

/** The recording to replay: the one named (as a path, or a file name in the recordings folder), else the newest. */
function findRecording(name) {
    if (name) {
        for (const candidate of [path.resolve(name), path.join(RECORDINGS_DIR, name), path.join(RECORDINGS_DIR, `${name}.feature`)]) {
            if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
        }
        throw new Error(`No recording ${name} (looked in ${RECORDINGS_DIR} too)`);
    }
    const recordings = fs.existsSync(RECORDINGS_DIR)
        ? fs.readdirSync(RECORDINGS_DIR).filter(file => file.endsWith('.feature')).map(file => path.join(RECORDINGS_DIR, file))
        : [];
    if (!recordings.length) throw new Error(`No recordings in ${RECORDINGS_DIR} yet`);
    return recordings.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
}

/** Every report.json under `dir`. */
function reportsIn(dir) {
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) return reportsIn(full);
        return entry.name === 'report.json' ? [full] : [];
    });
}

/** What a Kraken report says: steps that passed, and the first one that didn't, with its error. */
function summarize(reportFile) {
    const steps = JSON.parse(fs.readFileSync(reportFile, 'utf8'))
        .flatMap(feature => feature.elements || [])
        .flatMap(scenario => scenario.steps || [])
        .filter(step => !['Before', 'After'].includes((step.keyword || '').trim()));
    const failedAt = steps.findIndex(step => step.result.status !== 'passed');
    const passed = steps.filter(step => step.result.status === 'passed').length;
    if (failedAt < 0) return { ok: passed > 0, text: `passed ${passed}/${steps.length} steps` };
    const step = steps[failedAt];
    const error = (step.result.error_message || step.result.status).split('\n')[0];
    return { ok: false, text: `failed at step ${failedAt + 1} of ${steps.length}: ${(step.keyword || '').trim()} ${step.name}\n    ${error}` };
}

/** One Kraken run of `recording` in a folder of its own; its report is moved to reports/ here. */
function runOnce(recording) {
    const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eyenav-replay-'));
    try {
        fs.mkdirSync(path.join(runDir, 'features'));
        // The step definitions, Kraken's settings, and the packages Cucumber
        // insists on finding from the folder it runs in.
        fs.symlinkSync(path.join(TESTING_DIR, 'features', 'web'), path.join(runDir, 'features', 'web'));
        fs.symlinkSync(path.join(TESTING_DIR, 'mobile.json'), path.join(runDir, 'mobile.json'));
        fs.symlinkSync(path.join(TESTING_DIR, 'node_modules'), path.join(runDir, 'node_modules'));
        fs.copyFileSync(recording, path.join(runDir, 'features', path.basename(recording)));

        const result = spawnSync(process.execPath, [KRAKEN, 'run'], { cwd: runDir, encoding: 'utf8' });
        const reports = reportsIn(path.join(runDir, 'reports'));
        let kept = null;
        if (fs.existsSync(path.join(runDir, 'reports'))) {
            fs.mkdirSync(path.join(TESTING_DIR, 'reports'), { recursive: true });
            for (const entry of fs.readdirSync(path.join(runDir, 'reports'))) {
                kept = path.join(TESTING_DIR, 'reports', entry);
                fs.renameSync(path.join(runDir, 'reports', entry), kept);
            }
        }
        if (!reports.length) {
            const output = `${result.stdout || ''}${result.stderr || ''}`.trim().split('\n').slice(-15).join('\n');
            return { ok: false, text: `Kraken produced no report:\n${output}`, kept };
        }
        const moved = reports[0].replace(path.join(runDir, 'reports'), path.join(TESTING_DIR, 'reports'));
        return { ...summarize(moved), kept };
    } finally {
        fs.rmSync(runDir, { recursive: true, force: true });
    }
}

function main() {
    const options = parseArguments(process.argv.slice(2));
    const recording = findRecording(options.recording);
    console.log(`Replaying ${path.basename(recording)}${options.times > 1 ? ` ${options.times} times` : ''}`);
    let passedRuns = 0;
    for (let run = 1; run <= options.times; run++) {
        const result = runOnce(recording);
        if (result.ok) passedRuns++;
        console.log(`Run ${run}: ${result.text}`);
        if (result.kept) console.log(`    report: ${path.relative(process.cwd(), result.kept)}`);
    }
    if (options.times > 1) console.log(`${passedRuns} of ${options.times} runs passed`);
    process.exitCode = passedRuns === options.times ? 0 : 1;
}

try {
    main();
} catch (error) {
    console.error(error.message);
    process.exitCode = 1;
}
