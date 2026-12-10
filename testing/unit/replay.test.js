// Run from the repo root:  node --test testing/unit/*.test.js
//
// npm run replay (testing/replay.js): which recordings it replays, the folder
// each Kraken run gets, and bringing its report back. Kraken itself is not
// run here.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { moveSync, prepareRunDir, parseArguments, chooseRecordings } = require('../replay');

const testingDir = path.join(__dirname, '..');

function temporaryDir() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eyenav-replay-test-'));
    test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

function failingRename(code) {
    return () => { throw Object.assign(new Error(`${code}: rename failed`), { code }); };
}

test('a report is moved even when the run folder is on another disk than the project', () => {
    const dir = temporaryDir();
    const from = path.join(dir, 'run', 'report-1');
    fs.mkdirSync(path.join(from, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(from, 'assets', 'report.json'), '[]');
    const to = path.join(dir, 'reports', 'report-1');
    fs.mkdirSync(path.dirname(to));

    moveSync(from, to, failingRename('EXDEV'));

    assert.equal(fs.readFileSync(path.join(to, 'assets', 'report.json'), 'utf8'), '[]');
    assert.equal(fs.existsSync(from), false);
});

test('any other failure to move a report is not hidden', () => {
    const dir = temporaryDir();
    const from = path.join(dir, 'report-1');
    fs.mkdirSync(from);

    assert.throws(() => moveSync(from, path.join(dir, 'moved'), failingRename('EACCES')), /EACCES/);
    assert.equal(fs.existsSync(from), true);
});

test('a run folder holds only the recording, and reaches the step definitions where they really are', () => {
    const dir = temporaryDir();
    const recording = path.join(dir, 'test_session_example.feature');
    fs.writeFileSync(recording, 'Feature: example\n');
    const runDir = path.join(dir, 'run');
    fs.mkdirSync(runDir);

    prepareRunDir(runDir, recording);

    assert.deepEqual(fs.readdirSync(path.join(runDir, 'features')).sort(), ['test_session_example.feature', 'web']);
    // hooks.js requires environment/ relative to where it really is, so this
    // must be a link to testing/features/web, not a copy of it.
    assert.equal(fs.realpathSync(path.join(runDir, 'features', 'web')), fs.realpathSync(path.join(testingDir, 'features', 'web')));
    assert.equal(fs.lstatSync(path.join(runDir, 'node_modules')).isSymbolicLink(), true);
    assert.equal(fs.lstatSync(path.join(runDir, 'mobile.json')).isFile(), true);
    assert.equal(fs.readFileSync(path.join(runDir, 'mobile.json'), 'utf8'), fs.readFileSync(path.join(testingDir, 'mobile.json'), 'utf8'));
});

test('several recordings can be named at once, or every one with --all', () => {
    assert.deepEqual(parseArguments([]), { recordings: [], all: false, times: 1 });
    assert.deepEqual(parseArguments(['a.feature', 'b', '--times', '3']), { recordings: ['a.feature', 'b'], all: false, times: 3 });
    assert.deepEqual(parseArguments(['--all', '--times', '2']), { recordings: [], all: true, times: 2 });
    assert.throws(() => parseArguments(['--all', 'a.feature']), /--all already replays every recording/);
    assert.throws(() => parseArguments(['--times', '0']), /positive whole number/);
    assert.throws(() => parseArguments(['--every']), /Unknown option --every/);
});

/** A recordings folder with `names`, each one a minute newer than the one before. */
function recordingsFolder(names) {
    const dir = temporaryDir();
    names.forEach((name, index) => {
        const file = path.join(dir, name);
        fs.writeFileSync(file, 'Feature: example\n');
        const time = new Date(Date.UTC(2026, 0, 1, 12, index));
        fs.utimesSync(file, time, time);
    });
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'not a recording');
    return dir;
}

test('with no recording named, the newest is replayed; with --all, every one, oldest first', () => {
    const dir = recordingsFolder(['first.feature', 'second.feature', 'third.feature']);

    assert.deepEqual(chooseRecordings(parseArguments([]), dir), [path.join(dir, 'third.feature')]);
    assert.deepEqual(chooseRecordings(parseArguments(['--all']), dir), ['first', 'second', 'third'].map(name => path.join(dir, `${name}.feature`)));
});

test('recordings named are replayed in the order given, and a mistyped one stops the run before any replay', () => {
    const dir = recordingsFolder(['first.feature', 'second.feature']);

    assert.deepEqual(chooseRecordings(parseArguments(['second', 'first.feature']), dir), [path.join(dir, 'second.feature'), path.join(dir, 'first.feature')]);
    assert.throws(() => chooseRecordings(parseArguments(['first', 'secnod']), dir), /No recording secnod/);
});

test('an empty recordings folder says so', () => {
    const dir = temporaryDir();
    assert.throws(() => chooseRecordings(parseArguments(['--all']), dir), /No recordings in/);
    assert.throws(() => chooseRecordings(parseArguments([]), path.join(dir, 'missing')), /No recordings in/);
});
