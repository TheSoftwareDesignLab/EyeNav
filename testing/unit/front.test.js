// Run from the repo root:  node --test testing/unit/*.test.js
//
// The control panel (interface/front, npm run front): what it reads from the
// repository, the commands it runs and how it reads their output, who may
// use it, and how it stops what it starts. Every folder it reads or writes
// here is a temporary one; no backend, browser or Kraken is started.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const front = path.join(__dirname, '..', '..', 'interface', 'front');
const {
    projectPaths, normalizeTargetUrl, recordingFile, listRecordings, readReplayRuns, saveRecording, trashRecording, moveToTrash,
    reportFile, writeEnvironment, readEnvironment,
} = require(path.join(front, 'project'));
const { defineJob, summarizeUnittest, summarizeNodeTests, summarizeLint, summarizeReplay, summarizeInstall } = require(path.join(front, 'jobs'));
const { INSTALLS, installSteps, installCommand, npmCommand } = require(path.join(front, 'install'));
const { diagnose } = require(path.join(front, 'diagnostics'));
const { createFrontServer, isAllowedRequest } = require(path.join(front, 'server'));
const { Supervisor, stopTree, listeningPid } = require(path.join(front, 'supervisor'));

function temporaryDir() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eyenav-front-test-'));
    test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

/** The repository's paths, with every folder the panel writes to or lists moved to a temporary one. */
function temporaryPaths() {
    const dir = temporaryDir();
    const paths = {
        ...projectPaths(),
        recordings: path.join(dir, 'test_sessions'),
        features: path.join(dir, 'features'),
        reports: path.join(dir, 'reports'),
        environmentConfig: path.join(dir, 'environment.json'),
    };
    for (const folder of [paths.recordings, paths.features, paths.reports]) fs.mkdirSync(folder);
    fs.writeFileSync(paths.environmentConfig, '{ "window": { "width": 1280, "height": 800 }, "locale": "en-US", "timezone": "UTC" }\n');
    return paths;
}

const RECORDING = [
    'Feature: Replay of session on Dec 09 at 03:05:55 PM',
    '',
    '@user1 @web',
    'Scenario: User interacts with the web page named "Shop \\"Ana\\" – home"',
    '',
    '\tGiven I set the viewport to 1280x693',
    '\tGiven I navigate to page "https://shop.example/"',
    '\tAnd I click on link "Cart" with xpath "//a[@id=\\"cart\\"]"',
    '',
].join('\n');

function writeRecording(paths, name, text = RECORDING, minutesAgo = 0) {
    const file = path.join(paths.recordings, name);
    fs.writeFileSync(file, text);
    const time = new Date(Date.now() - minutesAgo * 60000);
    fs.utimesSync(file, time, time);
    return file;
}

/** A Kraken report, as npm run replay leaves it in reports/, of a replay of `name` whose steps had `statuses`. */
function writeReport(paths, id, name, statuses, { index = true } = {}) {
    const device = path.join(paths.reports, id, 'device-1');
    fs.mkdirSync(device, { recursive: true });
    const steps = statuses.map((status, i) => ({
        keyword: i ? 'And ' : 'Given ',
        name: `step ${i + 1}`,
        result: status === 'failed' ? { status, error_message: 'Error: not found\n  at somewhere' } : { status },
    }));
    fs.writeFileSync(path.join(device, 'report.json'), JSON.stringify([{ uri: `features/${name}`, elements: [{ steps }] }]));
    if (index) fs.writeFileSync(path.join(paths.reports, id, 'index.html'), '<html></html>');
}

// ------------------------------------------------------------- addresses

test('a page address may come without its scheme: http for a local server, https for the rest', () => {
    assert.equal(normalizeTargetUrl('example.com'), 'https://example.com/');
    assert.equal(normalizeTargetUrl('  shop.example/cart?id=3 '), 'https://shop.example/cart?id=3');
    assert.equal(normalizeTargetUrl('localhost:3000'), 'http://localhost:3000/');
    assert.equal(normalizeTargetUrl('localhost'), 'http://localhost/');
    assert.equal(normalizeTargetUrl('127.0.0.1:8000/form'), 'http://127.0.0.1:8000/form');
    assert.equal(normalizeTargetUrl('[::1]:5173'), 'http://[::1]:5173/');
    assert.equal(normalizeTargetUrl('192.168.1.20:8080'), 'http://192.168.1.20:8080/');
    assert.equal(normalizeTargetUrl('app.localhost:4000'), 'http://app.localhost:4000/');
    assert.equal(normalizeTargetUrl('http://shop.example'), 'http://shop.example/');
    assert.equal(normalizeTargetUrl('HTTPS://Shop.Example/A'), 'https://shop.example/A');
});

test('an address that is not an http(s) page is refused with a reason', () => {
    assert.throws(() => normalizeTargetUrl(''), { code: 'url-empty' });
    assert.throws(() => normalizeTargetUrl('   '), { code: 'url-empty' });
    assert.throws(() => normalizeTargetUrl('ftp://files.example'), { code: 'url-not-http' });
    assert.throws(() => normalizeTargetUrl('file:///etc/passwd'), { code: 'url-not-http' });
    assert.throws(() => normalizeTargetUrl('javascript:alert(1)'), { code: 'url-not-http' });
    assert.throws(() => normalizeTargetUrl('http://'), { code: 'url-invalid' });
    assert.throws(() => normalizeTargetUrl('https://exa mple.com'), { code: 'url-invalid' });
});

// ------------------------------------------------------------ recordings

test('recordings are listed newest first, with the page they were made on, where they start and their steps', () => {
    const paths = temporaryPaths();
    writeRecording(paths, 'test_session_2026-12-09_15-05-55-448141.feature', RECORDING, 10);
    writeRecording(paths, 'test_session_2026-12-09_15-18-08-333201.feature', 'Feature: x\n\nScenario: no page name\n\tGiven I navigate to page "http://localhost:3000/"\n', 1);
    fs.writeFileSync(path.join(paths.recordings, 'notes.txt'), 'not a recording');
    fs.writeFileSync(path.join(paths.recordings, '.hidden.feature'), 'not listed either');

    const [newest, oldest] = listRecordings(paths);

    assert.equal(newest.name, 'test_session_2026-12-09_15-18-08-333201.feature');
    assert.equal(newest.page, null);
    assert.equal(newest.url, 'http://localhost:3000/');
    assert.equal(newest.steps, 1);
    assert.equal(oldest.page, 'Shop "Ana" – home');
    assert.equal(oldest.url, 'https://shop.example/');
    assert.equal(oldest.steps, 3);
    assert.equal(new Date(oldest.recordedAt).getHours(), 15);
    assert.equal(new Date(oldest.recordedAt).getMinutes(), 5);
    assert.equal(listRecordings(paths).length, 2);
});

test('each recording comes with how its replays went, newest first, from the Kraken reports read so far', async () => {
    const paths = temporaryPaths();
    const name = 'test_session_2026-12-09_15-05-55-448141.feature';
    writeRecording(paths, name);
    writeReport(paths, 'aaa111', name, ['passed', 'passed', 'passed']);
    writeReport(paths, 'bbb222', name, ['passed', 'failed', 'skipped'], { index: false });
    writeReport(paths, 'ccc333', 'some_other_recording.feature', ['passed']);
    fs.mkdirSync(path.join(paths.reports, 'not-a-report'));
    fs.writeFileSync(path.join(paths.reports, 'bench-2026-12-09.json'), '{}');
    const older = new Date(Date.now() - 60000);
    fs.utimesSync(path.join(paths.reports, 'aaa111', 'device-1', 'report.json'), older, older);

    // The list doesn't wait for reports: until they are read, it has no runs.
    assert.deepEqual(listRecordings(paths)[0].runs, []);
    const reading = readReplayRuns(paths.reports);
    assert.equal(readReplayRuns(paths.reports), reading);
    await reading;
    const [recording] = listRecordings(paths);

    assert.equal(recording.runs.length, 2);
    assert.equal(recording.runs[0].passed, false);
    assert.match(recording.runs[0].text, /^failed at step 2 of 3: And step 2\n {4}Error: not found$/);
    assert.equal(recording.runs[0].report, null);
    assert.equal(recording.runs[1].passed, true);
    assert.equal(recording.runs[1].text, 'passed 3/3 steps');
    assert.equal(recording.runs[1].report, 'aaa111/index.html');
});

test('only a recording in the recordings folder can be named, by its file name alone', () => {
    const paths = temporaryPaths();
    writeRecording(paths, 'test_session_a.feature');
    fs.writeFileSync(path.join(path.dirname(paths.recordings), 'outside.feature'), 'Feature: outside\n');

    assert.equal(recordingFile(paths, 'test_session_a.feature'), path.join(paths.recordings, 'test_session_a.feature'));
    for (const name of ['../outside.feature', '..', 'sub/test_session_a.feature', '.hidden.feature', 'test_session_a', 'missing.feature', '', null, 42]) {
        assert.throws(() => recordingFile(paths, name), { code: 'no-recording' }, String(name));
    }
});

test('a recording is kept in testing/features once, and a different file there is never replaced', () => {
    const paths = temporaryPaths();
    writeRecording(paths, 'test_session_a.feature');
    writeRecording(paths, 'test_session_b.feature');
    fs.writeFileSync(path.join(paths.features, 'test_session_b.feature'), 'Feature: edited by hand\n');

    assert.equal(saveRecording(paths, 'test_session_a.feature'), 'saved');
    assert.equal(fs.readFileSync(path.join(paths.features, 'test_session_a.feature'), 'utf8'), RECORDING);
    assert.equal(saveRecording(paths, 'test_session_a.feature'), 'already');
    assert.throws(() => saveRecording(paths, 'test_session_b.feature'), { code: 'saved-copy-differs', status: 409 });
    assert.equal(fs.readFileSync(path.join(paths.features, 'test_session_b.feature'), 'utf8'), 'Feature: edited by hand\n');

    const saved = Object.fromEntries(listRecordings(paths).map(recording => [recording.name, recording.saved]));
    assert.deepEqual(saved, { 'test_session_a.feature': 'same', 'test_session_b.feature': 'different' });
});

test('a recording is deleted by moving it to the trash, alone, and stays where it was if it could not be moved', async () => {
    const paths = temporaryPaths();
    const file = writeRecording(paths, 'test_session_a.feature');
    const kept = path.join(paths.features, 'test_session_a.feature');
    fs.writeFileSync(kept, RECORDING);
    // A trash of its own, so no test puts anything in the real one.
    const trashDir = temporaryDir();
    const trash = async (from) => fs.renameSync(from, path.join(trashDir, path.basename(from)));

    for (const name of ['../environment.json', 'missing.feature']) {
        await assert.rejects(trashRecording(paths, name, trash), { code: 'no-recording', status: 404 }, name);
    }
    await assert.rejects(
        trashRecording(paths, 'test_session_a.feature', async () => { throw new Error('no trash here'); }),
        { code: 'trash-failed', status: 500, detail: 'no trash here' },
    );
    assert.equal(fs.readFileSync(file, 'utf8'), RECORDING);

    await trashRecording(paths, 'test_session_a.feature', trash);
    assert.deepEqual(listRecordings(paths), []);
    assert.equal(fs.readFileSync(path.join(trashDir, 'test_session_a.feature'), 'utf8'), RECORDING);
    assert.equal(fs.readFileSync(kept, 'utf8'), RECORDING);
});

test('the system trash refuses a file that is not there', async () => {
    await assert.rejects(moveToTrash(path.join(temporaryDir(), 'missing.feature')));
});

test('only files inside testing/reports are served as reports', () => {
    const paths = temporaryPaths();
    writeReport(paths, 'aaa111', 'x.feature', ['passed']);

    assert.equal(reportFile(paths, 'aaa111/index.html'), path.join(paths.reports, 'aaa111', 'index.html'));
    assert.equal(reportFile(paths, 'aaa111/missing.html'), null);
    assert.equal(reportFile(paths, 'aaa111'), null);
    assert.equal(reportFile(paths, '../environment.json'), null);
    assert.equal(reportFile(paths, path.join(paths.reports, '..', 'environment.json')), null);
});

// ----------------------------------------------------------- environment

test('the clean environment settings are written as environment.json lays them out, after the same checks', () => {
    const paths = temporaryPaths();

    const written = writeEnvironment(paths, { window: { width: 1440, height: 900 }, locale: 'es-CO', timezone: 'America/Bogota', colorScheme: 'dark' });

    assert.deepEqual(written, { window: { width: 1440, height: 900 }, locale: 'es-CO', timezone: 'America/Bogota', colorScheme: 'dark' });
    assert.equal(fs.readFileSync(paths.environmentConfig, 'utf8'), [
        '{',
        '  "window": { "width": 1440, "height": 900 },',
        '  "locale": "es-CO",',
        '  "timezone": "America/Bogota",',
        '  "colorScheme": "dark"',
        '}',
        '',
    ].join('\n'));
    assert.deepEqual(readEnvironment(paths), written);
});

test('settings record.js would refuse are not written', () => {
    const paths = temporaryPaths();
    const before = fs.readFileSync(paths.environmentConfig, 'utf8');
    const valid = { window: { width: 1280, height: 800 }, locale: 'en-US', timezone: 'UTC' };

    for (const config of [
        { ...valid, window: { width: 0, height: 800 } },
        { ...valid, window: { width: 5, height: 800 } },
        { ...valid, window: { width: 1280, height: 9000 } },
        { ...valid, window: { width: 12.5, height: 800 } },
        { ...valid, locale: 'not a tag!' },
        { ...valid, timezone: 'Mars/Olympus' },
        { ...valid, colorScheme: 'sepia' },
        null,
    ]) {
        assert.throws(() => writeEnvironment(paths, config), { code: 'environment-invalid' }, JSON.stringify(config));
    }
    assert.equal(fs.readFileSync(paths.environmentConfig, 'utf8'), before);
});

test('the settings form offers the window sizes record.js accepts', () => {
    const { WINDOW_LIMITS } = require(path.join(front, '..', '..', 'environment', 'launch'));
    const page = fs.readFileSync(path.join(front, 'public', 'index.html'), 'utf8');
    for (const side of ['width', 'height']) {
        const input = new RegExp(`name="${side}" type="number" min="(\\d+)" max="(\\d+)"`).exec(page);
        assert.ok(input, side);
        assert.deepEqual(input.slice(1).map(Number), WINDOW_LIMITS[side], side);
    }
});

// ------------------------------------------------------------------ jobs

test('what unittest, node --test, the linters and npm run replay print is read into a result', () => {
    assert.deepEqual(summarizeUnittest('....\n------\nRan 144 tests in 3.2s\n\nOK\n'), { ok: true, total: 144, failed: 0, passed: 144 });
    assert.deepEqual(summarizeUnittest('F.E.\n------\nRan 4 tests in 0.1s\n\nFAILED (failures=1, errors=1)\n'), { ok: false, total: 4, failed: 2, passed: 2 });
    assert.deepEqual(summarizeUnittest('Traceback (most recent call last):\nImportError: no module\n'), { ok: false, total: 0, failed: 0, passed: 0 });

    assert.deepEqual(summarizeNodeTests('ℹ tests 214\nℹ suites 0\nℹ pass 214\nℹ fail 0\nℹ skipped 0\n'), { ok: true, total: 214, passed: 214, failed: 0, skipped: 0 });
    assert.deepEqual(summarizeNodeTests('ℹ tests 3\nℹ pass 2\nℹ fail 1\n'), { ok: false, total: 3, passed: 2, failed: 1, skipped: 0 });

    assert.deepEqual(summarizeLint('All checks passed!\n', [0, 0]), { ok: true, problems: 0 });
    assert.deepEqual(summarizeLint('\n✖ 3 problems (3 errors, 0 warnings)\nFound 2 errors.\n', [1, 1]), { ok: false, problems: 5 });

    const several = 'Replaying a.feature\nRun 1: passed 3/3 steps\n\nReplaying b.feature\nRun 1: failed at step 1 of 2: x\n\n1 of 2 recordings passed every run\n';
    assert.deepEqual(summarizeReplay(several, [1], 2), { ok: false, recordings: 2, reproduced: 1 });
    assert.deepEqual(summarizeReplay('Replaying a.feature\nRun 1: passed 3/3 steps\n', [0], 1), { ok: true, recordings: 1, reproduced: 1 });
    assert.deepEqual(summarizeReplay('Replaying a.feature\nRun 1: failed at step 2 of 3: y\n', [1], 1), { ok: false, recordings: 1, reproduced: 0 });

    const steps = [{ for: 'python' }, { for: 'python' }, { for: 'kraken' }, { for: 'eslint' }];
    assert.deepEqual(summarizeInstall(steps, [0, 0, 0, 0]), { ok: true, failed: [] });
    assert.deepEqual(summarizeInstall(steps, [0, 1, 0, -1]), { ok: false, failed: ['python', 'eslint'] });
});

test('a task runs the command the README gives for it', () => {
    const paths = temporaryPaths();
    writeRecording(paths, 'test_session_a.feature');
    writeRecording(paths, 'test_session_b.feature');
    const benchNames = ['form', 'search', 'menu'];

    const replay = defineJob('replay', { names: ['test_session_b.feature', 'test_session_a.feature'], times: 3 }, paths);
    assert.deepEqual(replay.steps[0].args.slice(1), [path.join(paths.recordings, 'test_session_b.feature'), path.join(paths.recordings, 'test_session_a.feature'), '--times', '3']);
    assert.equal(path.relative(paths.repo, replay.steps[0].args[0]), path.join('testing', 'replay.js'));

    assert.deepEqual(defineJob('backend-tests', {}, paths).steps[0].args, ['-m', 'unittest', 'discover', '-s', 'tests', '-t', '.']);
    assert.deepEqual(defineJob('backend-tests', { only: 'hardening' }, paths).steps[0].args, ['-m', 'unittest', 'tests.test_hardening']);
    assert.equal(defineJob('backend-tests', {}, paths).steps[0].cwd, paths.backend);
    assert.deepEqual(defineJob('node-tests', {}, paths).steps[0].args, ['--test', 'testing/unit/*.test.js']);
    assert.deepEqual(defineJob('lint', {}, paths).steps.map(step => step.args.at(-1)), ['.', '.']);

    assert.deepEqual(defineJob('bench', { only: benchNames, times: 2 }, paths, benchNames).steps[0].args.slice(1), ['--times', '2']);
    assert.deepEqual(defineJob('bench', { only: ['menu', 'form'] }, paths, benchNames).steps[0].args.slice(1), ['--times', '1', '--only', 'menu,form']);
});

test('what the setup check found missing is installed as the README installs it, the backend environment first', () => {
    const paths = temporaryPaths();
    const job = defineJob('install', { ids: ['eslint', 'kraken', 'python'] }, paths);
    assert.deepEqual(job.names, ['eslint', 'kraken', 'python']);
    assert.deepEqual(job.steps.map(step => [step.for, step.args.slice(-3), step.cwd]), [
        ['python', ['-m', 'venv', 'venv'], paths.backend],
        ['python', ['off', '-r', 'requirements.txt'], paths.backend],
        ['kraken', job.steps[2].args.slice(-3), path.join(paths.repo, 'testing')],
        ['eslint', job.steps[3].args.slice(-3), paths.repo],
    ]);
    assert.equal(job.steps[1].command, paths.python);
    for (const step of job.steps.slice(2)) assert.deepEqual([step.args.at(-1), step.label], ['install', 'npm install']);
    assert.deepEqual(installSteps(['ruff'], paths).map(step => step.args), [['-m', 'pip', 'install', '--progress-bar', 'off', '-r', 'requirements-dev.txt']]);
    assert.equal(installSteps(['chromium'], paths)[0].cwd, path.join(paths.repo, 'environment'));

    // The backend's environment is made with the system's Python 3.10: the py launcher on Windows.
    assert.deepEqual(installSteps(['python'], paths, 'win32')[0], { command: 'py', args: ['-3.10', '-m', 'venv', 'venv'], cwd: paths.backend, for: 'python' });
    assert.deepEqual(installSteps(['python'], paths, 'darwin')[0], { command: 'python3.10', args: ['-m', 'venv', 'venv'], cwd: paths.backend, for: 'python' });
    assert.match(installCommand('python', 'win32'), /^cd backend; py -3\.10 -m venv venv; venv\\Scripts\\pip install -r requirements\.txt$/);
    assert.match(installCommand('python', 'darwin'), /^cd backend && python3\.10 -m venv venv && venv\/bin\/pip install -r requirements\.txt$/);
    assert.equal(installCommand('kraken', 'win32'), 'cd testing && npm install');
});

test('npm is run by Node through npm own script, as npm.cmd needs a shell on Windows', () => {
    const dir = temporaryDir();
    const node = path.join(dir, 'nodejs', 'node.exe');
    const script = path.join(dir, 'nodejs', 'node_modules', 'npm', 'bin', 'npm-cli.js');   // Where Windows' installer puts it.
    fs.mkdirSync(path.dirname(script), { recursive: true });
    fs.writeFileSync(script, '');
    assert.deepEqual(npmCommand({}, node), { command: node, args: [script] });

    const started = path.join(dir, 'npm-cli.js');   // Where npm run front says it is.
    fs.writeFileSync(started, '');
    assert.deepEqual(npmCommand({ npm_execpath: started }, node), { command: node, args: [started] });
    assert.deepEqual(npmCommand({ npm_execpath: path.join(dir, 'pnpm.cjs') }, node), { command: node, args: [script] });
    assert.deepEqual(npmCommand({}, path.join(dir, 'elsewhere', 'node')), { command: 'npm', args: [] });
});

test('the setup check offers to install only what the panel knows how to install, and where to download the rest', async () => {
    const paths = { ...temporaryPaths(), python: path.join(temporaryDir(), 'venv', 'bin', 'python3') };
    const checks = await diagnose(paths, { backendAnswering: true });
    const python = checks.find(check => check.id === 'python');
    assert.equal(python.status, 'error');
    assert.ok(python.fix.install || python.fix.download === 'https://www.python.org/downloads/release/python-31011/', JSON.stringify(python.fix));
    for (const check of checks.filter(c => c.fix && c.fix.install)) {
        assert.ok(Object.hasOwn(INSTALLS, check.id), check.id);
        assert.equal(check.fix.command, installCommand(check.id));
    }
    for (const check of checks.filter(c => c.fix && c.fix.download)) assert.match(check.fix.download, /^https:\/\//);
});

test('a task asked for with something wrong in it is refused before anything runs', () => {
    const paths = temporaryPaths();
    writeRecording(paths, 'test_session_a.feature');

    assert.throws(() => defineJob('replay', { names: [] }, paths), { code: 'nothing-selected' });
    assert.throws(() => defineJob('replay', {}, paths), { code: 'nothing-selected' });
    assert.throws(() => defineJob('replay', { names: ['test_session_a.feature', '../../package.json'] }, paths), { code: 'no-recording' });
    assert.throws(() => defineJob('replay', { names: ['test_session_a.feature'], times: 0 }, paths), { code: 'times-invalid' });
    assert.throws(() => defineJob('replay', { names: ['test_session_a.feature'], times: 21 }, paths), { code: 'times-invalid' });
    assert.throws(() => defineJob('replay', { names: ['test_session_a.feature'], times: '2; rm -rf /' }, paths), { code: 'times-invalid' });
    assert.throws(() => defineJob('bench', { only: ['form', 'nope'] }, paths, ['form']), { code: 'unknown-scenario' });
    assert.throws(() => defineJob('bench', { only: [] }, paths, ['form']), { code: 'nothing-selected' });
    assert.throws(() => defineJob('shell', {}, paths), { code: 'unknown-job' });
    assert.throws(() => defineJob('install', { ids: [] }, paths), { code: 'nothing-selected' });
    for (const id of ['java', 'node', 'toString', '__proto__']) assert.throws(() => defineJob('install', { ids: ['eslint', id] }, paths), { code: 'unknown-install' });
});

// -------------------------------------------------------------- requests

test('only the panel own page may use it: by its address, and from its own origin with JSON to change anything', () => {
    const request = (method, headers) => ({ method, headers });
    const json = { 'content-type': 'application/json' };

    assert.equal(isAllowedRequest(request('GET', { host: '127.0.0.1:5050' }), 5050), true);
    assert.equal(isAllowedRequest(request('GET', { host: 'localhost:5050' }), 5050), true);
    assert.equal(isAllowedRequest(request('GET', { host: 'attacker.example:5050' }), 5050), false);
    assert.equal(isAllowedRequest(request('GET', { host: '127.0.0.1:5051' }), 5050), false);
    assert.equal(isAllowedRequest(request('GET', {}), 5050), false);

    assert.equal(isAllowedRequest(request('POST', { host: '127.0.0.1:5050', origin: 'http://127.0.0.1:5050', ...json }), 5050), true);
    assert.equal(isAllowedRequest(request('POST', { host: '127.0.0.1:5050', origin: 'http://localhost:5050', 'content-type': 'application/json; charset=utf-8' }), 5050), true);
    assert.equal(isAllowedRequest(request('POST', { host: '127.0.0.1:5050', ...json }), 5050), false);
    assert.equal(isAllowedRequest(request('POST', { host: '127.0.0.1:5050', origin: 'https://attacker.example', ...json }), 5050), false);
    assert.equal(isAllowedRequest(request('POST', { host: '127.0.0.1:5050', origin: 'null', ...json }), 5050), false);
    assert.equal(isAllowedRequest(request('POST', { host: '127.0.0.1:5050', origin: 'http://127.0.0.1:5050', 'content-type': 'text/plain' }), 5050), false);
    assert.equal(isAllowedRequest(request('POST', { host: '127.0.0.1:5050', origin: 'http://127.0.0.1:5050' }), 5050), false);
});

/** Starts the panel on a free port, on temporary folders, with a backend address nothing answers on. */
async function startPanel() {
    const paths = temporaryPaths();
    const panel = createFrontServer({ paths, port: 0, backendUrl: 'http://127.0.0.1:9', pollMs: 60000 });
    await panel.listen();
    test.after(() => panel.close());
    const port = panel.server.address().port;
    const send = ({ method = 'GET', url, headers = {}, body }) => new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, method, path: url, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
            let text = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => { text += chunk; });
            res.on('end', () => {
                let json = null;
                try { json = JSON.parse(text); } catch { /* not JSON: a page */ }
                resolve({ status: res.statusCode, type: res.headers['content-type'], text, json });
            });
        });
        req.on('error', reject);
        req.end(body === undefined ? undefined : JSON.stringify(body));
    });
    const post = (url, body = {}) => send({
        method: 'POST', url, body, headers: { origin: `http://127.0.0.1:${port}`, 'content-type': 'application/json' },
    });
    return { paths, panel, port, send, post };
}

test('the panel serves its page, the logo, recordings and reports, and nothing outside them', async () => {
    const { paths, send } = await startPanel();
    writeRecording(paths, 'test_session_a.feature');
    writeReport(paths, 'aaa111', 'test_session_a.feature', ['passed']);

    const page = await send({ url: '/' });
    assert.equal(page.status, 200);
    assert.match(page.text, /<script type="module" src="\/app.js">/);
    assert.equal((await send({ url: '/assets/logo-light.png' })).type, 'image/png');
    const { recordings, readingReports } = (await send({ url: '/api/recordings' })).json;
    assert.equal(recordings[0].name, 'test_session_a.feature');
    assert.equal(recordings[0].runs.length, 1);
    assert.equal(readingReports, false);
    assert.equal((await send({ url: '/api/recordings/test_session_a.feature' })).json.text, RECORDING);
    assert.equal((await send({ url: '/reports/aaa111/index.html' })).status, 200);

    for (const url of [
        '/reports/..%2F..%2Fpackage.json', '/reports/%2e%2e/environment.json', '/api/recordings/..%2Fenvironment.json',
        '/assets/../../package.json', '/server.js', '/public/app.js', '/api/recordings/%E0%A4%A',
    ]) {
        const response = await send({ url });
        assert.ok([400, 404].includes(response.status), `${url}: ${response.status}`);
    }
});

test('a page of a Kraken report is served with EyeNav look, and the report on disk is left as Kraken wrote it', async () => {
    const { paths, send } = await startPanel();
    writeReport(paths, 'bbb222', 'test_session_b.feature', ['passed', 'failed']);
    const kraken = [
        '<html lang="en">', '<head>', '  <title>Report</title>', '  <link href="./assets/css/index.css" rel="stylesheet">', '</head>',
        '', '<body>', '  <div class="main_conainer">Devices List</div>', '</body>', '</html>',
    ].join('\n');
    const index = path.join(paths.reports, 'bbb222', 'index.html');
    fs.writeFileSync(index, kraken);

    const page = await send({ url: '/reports/bbb222/index.html' });
    assert.equal(page.status, 200);
    assert.match(page.type, /^text\/html/);
    // EyeNav's look after Kraken's styles, so it wins, and its header first in the body.
    assert.ok(page.text.indexOf('/report.css') > page.text.indexOf('index.css'));
    assert.ok(page.text.indexOf('/report.css') < page.text.indexOf('</head>'));
    assert.match(page.text, /<body data-eyenav-report>\s*<header class="eyenav-topbar">/);
    assert.match(page.text, /<div class="main_conainer">Devices List<\/div>/);
    assert.equal(fs.readFileSync(index, 'utf8'), kraken);

    // The rest of a report is served as it is.
    const report = path.join(paths.reports, 'bbb222', 'device-1', 'report.json');
    assert.equal((await send({ url: '/reports/bbb222/device-1/report.json' })).text, fs.readFileSync(report, 'utf8'));
    for (const url of ['/report.css', '/report.js']) assert.equal((await send({ url })).status, 200, url);
});

test('the panel refuses other pages, and answers what it cannot do with a reason', async () => {
    const { paths, panel, port, send, post } = await startPanel();

    assert.equal((await send({ url: '/api/state', headers: { host: `attacker.example:${port}` } })).status, 403);
    assert.equal((await send({ method: 'POST', url: '/api/backend/start', headers: { 'content-type': 'application/json' }, body: {} })).status, 403);
    assert.equal((await send({ method: 'POST', url: '/api/backend/start', headers: { origin: 'https://attacker.example', 'content-type': 'application/json' }, body: {} })).status, 403);

    assert.deepEqual((await post('/api/browser/open', { url: 'example.com' })).json, { error: 'backend-off', detail: null });
    assert.deepEqual((await post('/api/browser/open', { url: 'ftp://example.com' })).json, { error: 'url-not-http', detail: 'ftp://example.com' });
    assert.equal((await post('/api/jobs/replay', { names: [] })).json.error, 'nothing-selected');
    assert.equal((await post('/api/jobs/rm', {})).status, 404);
    assert.equal((await post('/api/recordings/missing.feature/save')).status, 404);
    assert.equal((await post('/api/recordings/missing.feature/trash')).status, 404);
    // A recording being replayed stays.
    const file = writeRecording(paths, 'test_session_a.feature');
    panel.supervisor.job = { kind: 'replay', names: ['test_session_a.feature'] };
    assert.deepEqual((await post('/api/recordings/test_session_a.feature/trash')).json, { error: 'recording-in-use', detail: null });
    panel.supervisor.job = null;
    assert.ok(fs.existsSync(file));
    // Nothing started: the panel's backend is off, so stopping it does nothing.
    assert.equal((await post('/api/backend/stop')).status, 200);
    assert.equal((await post('/api/browser/close')).status, 200);
    assert.deepEqual((await send({ url: '/api/state' })).json.job, null);
});

test('the environment settings can be changed through the panel, and bad ones are refused', async () => {
    const { paths, post, send } = await startPanel();

    const saved = await post('/api/environment', { window: { width: 1024, height: 768 }, locale: 'es-CO', timezone: 'America/Bogota', colorScheme: 'light' });
    assert.equal(saved.status, 200);
    assert.equal((await send({ url: '/api/environment' })).json.locale, 'es-CO');

    const refused = await post('/api/environment', { window: { width: -1, height: 768 }, locale: 'es-CO', timezone: 'UTC' });
    assert.equal(refused.status, 400);
    assert.equal(refused.json.error, 'environment-invalid');
    assert.match(refused.json.detail, /"window" needs a whole "width" from 200/);
    assert.equal(readEnvironment(paths).window.width, 1024);
});

// ----------------------------------------------------------- processes

/** Resolves once `check` is true, checking every 50 ms, or fails after `ms`. */
async function until(check, ms = 10000) {
    const deadline = Date.now() + ms;
    while (!check()) {
        if (Date.now() > deadline) throw new Error('timed out');
        await new Promise(resolve => setTimeout(resolve, 50));
    }
}

const alive = (pid) => {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
};

test('a task is run, followed while it runs, and its result kept', async () => {
    const supervisor = new Supervisor({ paths: temporaryPaths(), backendUrl: 'http://127.0.0.1:9' });
    const lines = [];
    supervisor.on('log', entry => lines.push(entry));
    const states = [];
    supervisor.on('state', state => states.push(state));
    const script = 'console.log("Replaying a.feature"); console.log("\\u001b[32mRun 1: passed 2/2 steps\\u001b[39m"); console.error("warning on stderr")';

    await supervisor.startJob('replay', {
        steps: [{ command: process.execPath, args: ['-e', script], cwd: os.tmpdir() }],
        summarize: (output, codes) => ({ ok: codes[0] === 0, sawRun: output.includes('Run 1: passed') }),
        names: ['a.feature'],
    });
    await assert.rejects(supervisor.startJob('lint', { steps: [], summarize: () => ({}) }), { code: 'job-running' });
    await until(() => supervisor.job === null);

    assert.ok(states.some(state => state.job && state.job.current === 'a.feature'));
    assert.deepEqual(lines.filter(line => line.source === 'job').map(line => line.text).slice(1).sort(), ['Replaying a.feature', 'Run 1: passed 2/2 steps', 'warning on stderr']);
    assert.equal(supervisor.results.replay.ok, true);
    assert.equal(supervisor.results.replay.sawRun, true);
});

test('stopping a task stops it with everything it started', { skip: process.platform === 'win32' && 'taskkill ends the tree there' }, async () => {
    const supervisor = new Supervisor({ paths: temporaryPaths(), backendUrl: 'http://127.0.0.1:9' });
    let grandchild = null;
    supervisor.on('log', ({ text }) => {
        const pid = /^grandchild (\d+)$/.exec(text);
        if (pid) grandchild = Number(pid[1]);
    });
    // A task that starts a process of its own, as Kraken starts Cucumber and a browser.
    const script = [
        "const { spawn } = require('node:child_process');",
        "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
        "console.log('grandchild ' + child.pid);",
        'setInterval(() => {}, 1000);',
    ].join('\n');

    await supervisor.startJob('bench', { steps: [{ command: process.execPath, args: ['-e', script], cwd: os.tmpdir() }], summarize: () => ({ ok: true }) });
    await until(() => grandchild !== null);
    await supervisor.stopJob();
    await until(() => supervisor.job === null);

    assert.deepEqual(supervisor.results.bench.stopped, true);
    await until(() => !alive(grandchild));
});

test('stopTree leaves a process that already ended alone', async () => {
    const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    await new Promise(resolve => child.once('exit', resolve));
    assert.doesNotThrow(() => stopTree(child));
    assert.doesNotThrow(() => stopTree(null));
});

// ------------------------------------------------------------- a backend the panel didn't start

/** A port on 127.0.0.1 that nothing listens on. */
async function freePort() {
    const server = http.createServer();
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    await new Promise(resolve => server.close(resolve));
    return port;
}

/** A program of its own listening on `port`, that answers every request with `answer` (as JSON). */
async function startListener(port, answer) {
    const script = `require('node:http').createServer((req, res) => {
        res.setHeader('Content-Type', 'application/json');
        res.end(${JSON.stringify(JSON.stringify(answer))});
    }).listen(${port}, '127.0.0.1', () => console.log('ready'));
    setInterval(() => {}, 1000);`;
    const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
    test.after(() => stopTree(child, { force: true }));
    await new Promise((resolve, reject) => {
        child.stdout.once('data', resolve);
        child.once('exit', () => reject(new Error('the listener ended before it was ready')));
    });
    return child;
}

const BACKEND_STATUS = { sessionActive: false, captureMode: null, errors: [], hasErrors: false, errorCount: 0, status: 'idle' };

test('the program listening on a port is found by its process', async () => {
    const port = await freePort();
    const listener = await startListener(port, BACKEND_STATUS);
    assert.equal(await listeningPid(port), listener.pid);
    assert.equal(await listeningPid(await freePort()), null);
});

test('a backend this panel did not start is stopped only once the user agreed to it', async () => {
    const port = await freePort();
    const backend = await startListener(port, BACKEND_STATUS);
    const supervisor = new Supervisor({ paths: temporaryPaths(), backendUrl: `http://127.0.0.1:${port}` });
    await supervisor.poll();
    assert.deepEqual([supervisor.backend.state, supervisor.backend.owner], ['on', 'other']);

    await assert.rejects(supervisor.stopBackend(), { code: 'backend-elsewhere' });
    assert.equal(backend.exitCode, null);

    const ended = new Promise(resolve => backend.once('exit', resolve));
    await supervisor.stopBackend({ includeOthers: true });
    await ended;
    assert.deepEqual([supervisor.backend.state, supervisor.backend.owner], ['off', null]);
});

test('another program on the backend port is not taken for the backend, nor stopped', async () => {
    const port = await freePort();
    const other = await startListener(port, { ok: true });
    const supervisor = new Supervisor({ paths: temporaryPaths(), backendUrl: `http://127.0.0.1:${port}` });
    await supervisor.poll();
    assert.deepEqual([supervisor.backend.state, supervisor.backend.owner], ['off', null]);

    await supervisor.stopBackend({ includeOthers: true });
    assert.equal(other.exitCode, null);
    assert.equal(other.signalCode, null);
});

test('closing the panel terminal stops it as Ctrl+C does', { skip: process.platform === 'win32' && 'a closed console ends the process there' }, async () => {
    const port = await freePort();
    const panel = spawn(process.execPath, [path.join(front, 'server.js'), '--no-open', '--port', String(port)], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, EYENAV_DATA_DIR: temporaryDir() },
    });
    test.after(() => stopTree(panel, { force: true }));
    await new Promise(resolve => panel.stdout.once('data', resolve));

    const ended = new Promise(resolve => panel.once('exit', (code, signal) => resolve({ code, signal })));
    // A closed terminal takes the panel's output with it, then hangs it up.
    panel.stdout.destroy();
    panel.stderr.destroy();
    panel.kill('SIGHUP');
    assert.deepEqual(await ended, { code: 0, signal: null });
});
