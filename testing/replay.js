#!/usr/bin/env node
/**
 * Replays recordings with Kraken, without copying them into features/ first:
 *
 *   npm run replay                         the newest recording
 *   npm run replay -- <recording> ...      one or more, by file name or path
 *   npm run replay -- --all                every recording, oldest first
 *   npm run replay -- <recording> --times 3
 *
 * Recordings are looked up in backend/test_sessions/ (or EYENAV_DATA_DIR's
 * test_sessions/, like the backend). Kraken runs every .feature directly in
 * features/ of the folder it is started in, so each run gets a folder of its
 * own with only that recording and this project's step definitions; what is
 * in features/ here is left alone. Recordings are replayed one after another,
 * each as many times as asked. Each run's Kraken report is kept in reports/,
 * and a summary says which step failed and why.
 */
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TESTING_DIR = __dirname;
const RECORDINGS_DIR = path.join(process.env.EYENAV_DATA_DIR || path.join(TESTING_DIR, '..', 'backend'), 'test_sessions');
const KRAKEN = path.join(TESTING_DIR, 'node_modules', 'kraken-node', 'bin', 'kraken-node');
const USAGE = 'Usage: npm run replay [-- <recording .feature> ... | --all] [--times <n>]';

function parseArguments(argv) {
    const options = { recordings: [], all: false, times: 1 };
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--times') {
            options.times = Number(argv[++i]);
            if (!Number.isInteger(options.times) || options.times < 1) throw new Error(`--times must be a positive whole number\n${USAGE}`);
        } else if (argv[i] === '--all') {
            options.all = true;
        } else if (argv[i].startsWith('--')) {
            throw new Error(`Unknown option ${argv[i]}\n${USAGE}`);
        } else {
            options.recordings.push(argv[i]);
        }
    }
    if (options.all && options.recordings.length) throw new Error(`--all already replays every recording; name none with it\n${USAGE}`);
    return options;
}

/** Every recording in `dir`, oldest first. */
function recordingsIn(dir = RECORDINGS_DIR) {
    const recordings = fs.existsSync(dir)
        ? fs.readdirSync(dir).filter(file => file.endsWith('.feature')).map(file => path.join(dir, file))
        : [];
    if (!recordings.length) throw new Error(`No recordings in ${dir} yet`);
    return recordings.sort((a, b) => fs.statSync(a).mtimeMs - fs.statSync(b).mtimeMs);
}

/** A recording named as a path, or as a file name in the recordings folder (with or without .feature). */
function findRecording(name, dir = RECORDINGS_DIR) {
    for (const candidate of [path.resolve(name), path.join(dir, name), path.join(dir, `${name}.feature`)]) {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    }
    throw new Error(`No recording ${name} (looked in ${dir} too)`);
}

/**
 * What to replay, every name looked up before anything runs, so a mistyped
 * one fails at once instead of after the others' runs.
 */
function chooseRecordings(options, dir = RECORDINGS_DIR) {
    if (options.all) return recordingsIn(dir);
    if (options.recordings.length) return options.recordings.map(name => findRecording(name, dir));
    return recordingsIn(dir).slice(-1);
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

/** What a Kraken report (its report.json, read) says: steps that passed, and the first one that didn't, with its error. */
function summarize(report) {
    const steps = report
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

/**
 * Moves a file or folder. The run folder is in the system's temporary folder,
 * which can be on another disk than this project (a tmpfs /tmp on Linux,
 * another drive on Windows), where a rename can't move anything (EXDEV): it is
 * copied and then deleted instead.
 */
function moveSync(from, to, rename = fs.renameSync) {
    try {
        rename(from, to);
    } catch (error) {
        if (error.code !== 'EXDEV') throw error;
        fs.cpSync(from, to, { recursive: true });
        fs.rmSync(from, { recursive: true, force: true });
    }
}

/**
 * Sets up a Kraken run folder with only `recording` in features/. The step
 * definitions and the packages Cucumber insists on finding from the folder it
 * runs in are linked, not copied: hooks.js finds environment/ relative to
 * where it really is. Linked as junctions, which Windows allows without
 * administrator rights or Developer Mode, unlike symbolic links (other systems
 * ignore the type); Kraken's settings file is copied, since a junction can only
 * point to a folder.
 */
function prepareRunDir(runDir, recording) {
    fs.mkdirSync(path.join(runDir, 'features'));
    fs.symlinkSync(path.join(TESTING_DIR, 'features', 'web'), path.join(runDir, 'features', 'web'), 'junction');
    fs.symlinkSync(path.join(TESTING_DIR, 'node_modules'), path.join(runDir, 'node_modules'), 'junction');
    fs.copyFileSync(path.join(TESTING_DIR, 'mobile.json'), path.join(runDir, 'mobile.json'));
    fs.copyFileSync(recording, path.join(runDir, 'features', path.basename(recording)));
}

/** One Kraken run of `recording` in a folder of its own; its report is moved to reports/ here. */
function runOnce(recording) {
    const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eyenav-replay-'));
    try {
        prepareRunDir(runDir, recording);

        const result = spawnSync(process.execPath, [KRAKEN, 'run'], { cwd: runDir, encoding: 'utf8' });
        const reports = reportsIn(path.join(runDir, 'reports'));
        let kept = null;
        if (fs.existsSync(path.join(runDir, 'reports'))) {
            fs.mkdirSync(path.join(TESTING_DIR, 'reports'), { recursive: true });
            for (const entry of fs.readdirSync(path.join(runDir, 'reports'))) {
                kept = path.join(TESTING_DIR, 'reports', entry);
                moveSync(path.join(runDir, 'reports', entry), kept);
            }
        }
        if (!reports.length) {
            const output = `${result.stdout || ''}${result.stderr || ''}`.trim().split('\n').slice(-15).join('\n');
            return { ok: false, text: `Kraken produced no report:\n${output}`, kept };
        }
        const moved = reports[0].replace(path.join(runDir, 'reports'), path.join(TESTING_DIR, 'reports'));
        return { ...summarize(JSON.parse(fs.readFileSync(moved, 'utf8'))), kept };
    } finally {
        fs.rmSync(runDir, { recursive: true, force: true });
    }
}

/** Replays `recording` `times` times, saying how each run went. @returns whether every run passed */
function replayRecording(recording, times) {
    console.log(`Replaying ${path.basename(recording)}${times > 1 ? ` ${times} times` : ''}`);
    let passedRuns = 0;
    for (let run = 1; run <= times; run++) {
        const result = runOnce(recording);
        if (result.ok) passedRuns++;
        console.log(`Run ${run}: ${result.text}`);
        if (result.kept) console.log(`    report: ${path.relative(process.cwd(), result.kept)}`);
    }
    if (times > 1) console.log(`${passedRuns} of ${times} runs passed`);
    return passedRuns === times;
}

function main() {
    const options = parseArguments(process.argv.slice(2));
    const recordings = chooseRecordings(options);
    let reproduced = 0;
    recordings.forEach((recording, index) => {
        if (index) console.log('');
        if (replayRecording(recording, options.times)) reproduced++;
    });
    if (recordings.length > 1) console.log(`\n${reproduced} of ${recordings.length} recordings passed every run`);
    process.exitCode = reproduced === recordings.length ? 0 : 1;
}

if (require.main === module) {
    try {
        main();
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    }
}

module.exports = { moveSync, prepareRunDir, parseArguments, chooseRecordings, summarize };
