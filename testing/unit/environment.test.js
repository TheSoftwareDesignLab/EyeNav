// Run from the repo root:  node --test testing/unit/*.test.js
//
// The clean recording environment (environment/launch.js): what it opens,
// with which browser options, and when it refuses to open at all. No browser
// is launched here.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
    EXTENSION_DIR, EXTENSION_ID, CONFIG_PATH,
    parseTargetUrl, loadEnvironmentConfig, buildLaunchOptions, checkBackend, stopLeftoverSession, isEyeNavWorker,
    replayCapabilities, pageSettingsCommands, CLEAN_ENVIRONMENT_FLAG,
} = require('../../environment/launch');

const repo = path.join(__dirname, '..', '..');

function writeConfig(config) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eyenav-env-test-'));
    const file = path.join(dir, 'environment.json');
    fs.writeFileSync(file, JSON.stringify(config));
    test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return file;
}

const fakeFetch = (status) => async () => ({ json: async () => status });

test('the start page must be an http(s) URL', () => {
    assert.equal(parseTargetUrl('https://example.com'), 'https://example.com/');
    assert.equal(parseTargetUrl('http://localhost:3000/login?next=1'), 'http://localhost:3000/login?next=1');
    assert.throws(() => parseTargetUrl(undefined), /Usage: npm run record/);
    assert.throws(() => parseTargetUrl('example.com'), /Not a valid URL/);
    assert.throws(() => parseTargetUrl('file:///etc/hosts'), /Only http and https/);
    assert.throws(() => parseTargetUrl('chrome://settings'), /Only http and https/);
});

test("the repository's environment.json is valid", () => {
    const config = loadEnvironmentConfig(CONFIG_PATH);
    assert.ok(config.window.width > 0 && config.window.height > 0);
    assert.ok(config.locale && config.timezone);
    assert.equal(config.colorScheme, 'light');
});

test('environment.json mistakes are reported, not ignored', () => {
    const valid = { window: { width: 1280, height: 800 }, locale: 'es-CO', timezone: 'America/Bogota', colorScheme: 'dark' };
    assert.deepEqual(loadEnvironmentConfig(writeConfig(valid)), valid);
    // An environment.json without colorScheme gets Playwright's default.
    const { colorScheme, ...older } = valid;
    assert.equal(loadEnvironmentConfig(writeConfig(older)).colorScheme, 'light');
    assert.throws(() => loadEnvironmentConfig(writeConfig({ ...valid, colorScheme: 'auto' })), /"colorScheme"/);
    assert.throws(() => loadEnvironmentConfig(writeConfig({ ...valid, window: { width: '1280', height: 800 } })), /"window"/);
    assert.throws(() => loadEnvironmentConfig(writeConfig({ ...valid, window: { width: 0, height: 800 } })), /"window"/);
    assert.throws(() => loadEnvironmentConfig(writeConfig({ ...valid, window: { width: 5, height: 800 } })), /"width" from 200 to 7680/);
    assert.throws(() => loadEnvironmentConfig(writeConfig({ ...valid, window: { width: 1280, height: 4321 } })), /"height" from 200 to 4320/);
    assert.equal(loadEnvironmentConfig(writeConfig({ ...valid, window: { width: 200, height: 4320 } })).window.height, 4320);
    assert.throws(() => loadEnvironmentConfig(writeConfig({ ...valid, locale: '' })), /"locale"/);
    assert.throws(() => loadEnvironmentConfig(writeConfig({ ...valid, timezone: undefined })), /"timezone"/);
});

test('the browser is bundled Chromium with only EyeNav, at the configured size, language and appearance', () => {
    const config = { window: { width: 1366, height: 768 }, locale: 'en-US', timezone: 'UTC', colorScheme: 'light' };
    const options = buildLaunchOptions(config);

    assert.equal(options.channel, 'chromium');
    assert.equal(options.headless, false);
    assert.equal(options.viewport, null);
    assert.equal(options.locale, 'en-US');
    assert.equal(options.timezoneId, 'UTC');
    assert.deepEqual(
        [options.colorScheme, options.reducedMotion, options.forcedColors, options.contrast],
        ['light', 'no-preference', 'none', 'no-preference'],
    );
    assert.ok(options.args.includes(`--disable-extensions-except=${EXTENSION_DIR}`));
    assert.ok(options.args.includes(`--load-extension=${EXTENSION_DIR}`));
    assert.ok(options.args.includes('--window-size=1366,768'));
    assert.ok(options.args.includes('--lang=en-US'));
    assert.ok(fs.existsSync(path.join(EXTENSION_DIR, 'manifest.json')), 'EXTENSION_DIR points at the extension');
});

test('the extension id is the one the backend accepts', () => {
    const security = fs.readFileSync(path.join(repo, 'backend', 'security.py'), 'utf8');
    const backendDefault = security.match(/EYENAV_EXTENSION_ID", "([a-p]{32})"/)[1];
    assert.equal(EXTENSION_ID, backendDefault);
    assert.ok(isEyeNavWorker(`chrome-extension://${EXTENSION_ID}/background.js`));
    assert.ok(!isEyeNavWorker('chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/background.js'));
});

test('no clean browser opens while the backend is down or already recording', async () => {
    const down = async () => { throw new TypeError('fetch failed'); };
    await assert.rejects(checkBackend(down), /not answering .*python backend\/main\.py/);
    await assert.rejects(checkBackend(fakeFetch({ sessionActive: true, captureMode: 'mouse_keyboard' })), /mouse_keyboard session is already recording/);
    assert.deepEqual(await checkBackend(fakeFetch({ sessionActive: false, captureMode: null })), { sessionActive: false, captureMode: null });
});

/** A backend whose /status says `sessionActive`, and whose /stop answers `stopStatus`; `calls` lists what was asked. */
function fakeBackend(sessionActive, stopStatus = 200) {
    const calls = [];
    const fetchImpl = async (url, options = {}) => {
        calls.push(`${options.method || 'GET'} ${new URL(url).pathname}`);
        if (url.endsWith('/status')) return { ok: true, json: async () => ({ sessionActive }) };
        return { ok: stopStatus === 200, status: stopStatus, json: async () => ({ status: 'Timed out waiting for: voice' }) };
    };
    return { fetchImpl, calls };
}

test('a session still recording when the clean browser closes is stopped, as Stop would', async () => {
    const backend = fakeBackend(true);
    assert.equal(await stopLeftoverSession(backend.fetchImpl), true);
    assert.deepEqual(backend.calls, ['GET /status', 'POST /stop']);
});

test('nothing is stopped after Stop was pressed, or with the backend down', async () => {
    const idle = fakeBackend(false);
    assert.equal(await stopLeftoverSession(idle.fetchImpl), false);
    assert.deepEqual(idle.calls, ['GET /status']);
    assert.equal(await stopLeftoverSession(async () => { throw new TypeError('fetch failed'); }), false);
});

test('a session the backend could not stop is reported, with how to stop it', async () => {
    await assert.rejects(stopLeftoverSession(fakeBackend(true, 400).fetchImpl), /could not stop it \(Timed out waiting for: voice\).*curl -X POST http:\/\/127\.0\.0\.1:5001\/stop/);
});

test('the replay gets the same language, timezone and appearance, as the commands Playwright sends', () => {
    const commands = pageSettingsCommands({ window: { width: 1280, height: 800 }, locale: 'en-US', timezone: 'UTC', colorScheme: 'dark' });
    assert.deepEqual(commands, [
        ['Emulation.setLocaleOverride', { locale: 'en-US' }],
        ['Emulation.setTimezoneOverride', { timezoneId: 'UTC' }],
        // An empty user agent keeps the browser's own, client hints included.
        ['Emulation.setUserAgentOverride', { userAgent: '', acceptLanguage: 'en-US' }],
        // What the recording browser's colorScheme, reducedMotion, forcedColors and contrast options send.
        ['Emulation.setEmulatedMedia', {
            media: '',
            features: [
                { name: 'prefers-color-scheme', value: 'dark' },
                { name: 'prefers-reduced-motion', value: 'no-preference' },
                { name: 'forced-colors', value: 'none' },
                { name: 'prefers-contrast', value: 'no-preference' },
            ],
        }],
    ]);
});

test('the clean environment flag has the same name in record.js and in the extension', () => {
    const config = fs.readFileSync(path.join(repo, 'extension', 'shared', 'config.js'), 'utf8');
    assert.equal(config.match(/EYENAV_CLEAN_ENVIRONMENT_FLAG = '([^']+)'/)[1], CLEAN_ENVIRONMENT_FLAG);
});

test('the replay browser is the installed Chromium, opened without the bars the recording browser lacks', () => {
    let capabilities;
    try {
        capabilities = replayCapabilities({ locale: 'es-CO' });
    } catch (error) {
        assert.match(error.message, /npm install in environment\//);
        return;
    }
    assert.ok(fs.existsSync(capabilities['goog:chromeOptions'].binary), capabilities['goog:chromeOptions'].binary);
    // Every tab starts in the environment's language, as in the recording browser.
    assert.deepEqual(capabilities['goog:chromeOptions'].args, [
        '--lang=es-CO', '--disable-infobars', '--enable-blink-features=AutomationControlled', '--disable-back-forward-cache',
    ]);
    assert.deepEqual(capabilities['wdio:devtoolsOptions'].ignoreDefaultArgs, ['--enable-automation']);
});

