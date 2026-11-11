// Run from the repo root:  node --test testing/unit/*.test.js
//
// npm run replay (testing/replay.js): the folder each Kraken run gets, and
// bringing its report back. Kraken itself is not run here.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { moveSync, prepareRunDir } = require('../replay');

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
