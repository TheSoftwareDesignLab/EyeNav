/**
 * What the clean recording environment is made of, kept apart from
 * record.js (which launches it) so it can be unit tested without a browser.
 *
 * A recording made in the user's everyday Chrome depends on that profile:
 * signed-in accounts, cookies, history, cached content, A/B buckets and
 * whatever other extensions rewrite the page. Kraken replays in an empty
 * browser, so the page it gets is not the page that was recorded, and the
 * steps stop matching. Recording in a browser that starts from nothing every
 * time, like the replay does, removes that difference:
 *  - Playwright's bundled Chromium, pinned through the exact Playwright
 *    version in package.json, so every recording uses the same build;
 *  - a brand-new, empty profile per run (record.js deletes it afterwards);
 *  - no extension other than EyeNav;
 *  - the window size, language, timezone and color scheme from
 *    environment.json, and the same fixed accessibility preferences.
 */
const fs = require('node:fs');
const path = require('node:path');

const EXTENSION_DIR = path.join(__dirname, '..', 'extension');

// Fixed by manifest.json's "key". The backend only accepts requests from this
// id (backend/security.py), and honours the same override.
const EXTENSION_ID = process.env.EYENAV_EXTENSION_ID || 'ineabieboinnonmihnblhngmfhbdilkl';

// 127.0.0.1, not localhost: the backend binds IPv4 only, and Node resolves
// localhost to ::1 first.
const BACKEND_STATUS_URL = 'http://127.0.0.1:5001/status';

const CONFIG_PATH = path.join(__dirname, 'environment.json');

// What a page is told about the user's display preferences besides its color
// scheme (environment.json), fixed to what Playwright gives the recording
// browser when it isn't told otherwise. Without them, the replay would follow
// whatever the computer is set to - "reduce motion", forced colors, high
// contrast - and pages can lay themselves out differently for each.
const FIXED_MEDIA = { reducedMotion: 'no-preference', forcedColors: 'none', contrast: 'no-preference' };

const COLOR_SCHEMES = ['light', 'dark'];

// Set by record.js in the recording browser's extension storage, so the
// popup and side panel can tell the user to close the window after Stop.
// The same name is in extension/shared/config.js.
const CLEAN_ENVIRONMENT_FLAG = 'eyenavCleanEnvironment';

const USAGE = 'Usage: npm run record -- <url>   (for example: npm run record -- https://example.com)';

/**
 * The page the recording starts on, from the command line.
 * @param {string|undefined} value
 * @returns {string} the normalized URL
 */
function parseTargetUrl(value) {
    if (!value) throw new Error(USAGE);
    let url;
    try {
        url = new URL(value);
    } catch {
        throw new Error(`Not a valid URL: ${value}\n${USAGE}`);
    }
    // content.js only runs on web pages, so nothing else would record anything.
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        throw new Error(`Only http and https pages can be recorded: ${value}`);
    }
    return url.href;
}

// The window sizes environment.json may ask for, from a small window to an
// 8K screen; the control panel's form offers the same (its min and max).
const WINDOW_LIMITS = { width: [200, 7680], height: [200, 4320] };

function isWindowSide(value, [min, max]) {
    return Number.isInteger(value) && value >= min && value <= max;
}

/**
 * Reads and checks environment.json, so a typo fails here with a clear
 * message instead of as an odd window size or an ignored locale.
 * @param {string} [file]
 * @returns {{window: {width: number, height: number}, locale: string, timezone: string}}
 */
function loadEnvironmentConfig(file = CONFIG_PATH) {
    return checkEnvironmentConfig(JSON.parse(fs.readFileSync(file, 'utf8')), file);
}

/**
 * The checks loadEnvironmentConfig makes, for settings that don't come from
 * a file yet (the control panel's form, before it writes environment.json).
 * @param {Object} config
 * @param {string} [source] - named in the error messages
 */
function checkEnvironmentConfig(config, source = CONFIG_PATH) {
    const { window: size, locale, timezone, colorScheme = 'light' } = config || {};
    if (!size || !isWindowSide(size.width, WINDOW_LIMITS.width) || !isWindowSide(size.height, WINDOW_LIMITS.height)) {
        const [width, height] = [WINDOW_LIMITS.width, WINDOW_LIMITS.height].map(([min, max]) => `${min} to ${max}`);
        throw new Error(`${source}: "window" needs a whole "width" from ${width} and "height" from ${height}`);
    }
    if (typeof locale !== 'string' || !isLanguageTag(locale)) throw new Error(`${source}: "locale" must be a language tag such as "en-US" or "es-CO"`);
    if (typeof timezone !== 'string' || !isTimezone(timezone)) throw new Error(`${source}: "timezone" must be an IANA name such as "UTC" or "America/Bogota"`);
    if (!COLOR_SCHEMES.includes(colorScheme)) throw new Error(`${source}: "colorScheme" must be "light" or "dark"`);
    return { window: { width: size.width, height: size.height }, locale, timezone, colorScheme };
}

function isLanguageTag(value) {
    try {
        return Intl.getCanonicalLocales(value).length === 1;
    } catch {
        return false;
    }
}

function isTimezone(value) {
    try {
        new Intl.DateTimeFormat('en', { timeZone: value });
        return value !== '';
    } catch {
        return false;
    }
}

/**
 * Options for chromium.launchPersistentContext. Extensions only load in a
 * persistent context, and only in Playwright's own Chromium: Google Chrome
 * ignores --load-extension.
 * @param {ReturnType<typeof loadEnvironmentConfig>} config
 * @param {string} [extensionDir]
 */
function buildLaunchOptions(config, extensionDir = EXTENSION_DIR) {
    return {
        channel: 'chromium',
        headless: false,
        // The page gets the real window's size instead of Playwright's fixed
        // 1280x720 emulation, which would keep the page at that size when the
        // side panel opens and hide every resize from content.js.
        viewport: null,
        locale: config.locale,
        timezoneId: config.timezone,
        colorScheme: config.colorScheme,
        ...FIXED_MEDIA,
        // record.js closes the browser itself, so the profile can be deleted after it.
        handleSIGINT: false,
        handleSIGTERM: false,
        handleSIGHUP: false,
        args: [
            `--disable-extensions-except=${extensionDir}`,
            `--load-extension=${extensionDir}`,
            `--window-size=${config.window.width},${config.window.height}`,
            '--window-position=0,0',
            `--lang=${config.locale}`,
        ],
    };
}

/**
 * Where the pinned Chromium is installed. Kraken replays in it too
 * (testing/features/web/support/hooks.js), so a recording and its replay
 * run in the same browser build. Required lazily: the rest of this file is
 * used by unit tests that must not need the browser.
 * @returns {string}
 */
function chromiumExecutablePath() {
    let executablePath;
    try {
        executablePath = require('playwright').chromium.executablePath();
    } catch {
        executablePath = null;
    }
    if (!executablePath || !fs.existsSync(executablePath)) {
        throw new Error('The clean environment\'s Chromium is not installed. Run npm install in environment/ first.');
    }
    return executablePath;
}

/**
 * WebdriverIO capabilities for Kraken's replay: this same Chromium, opened
 * the way Playwright opens it to record - in the environment's language
 * (--lang, which every tab starts with, before pageSettingsCommands reach
 * it), without --enable-automation, which
 * Kraken's launcher adds by default, and with --disable-infobars. Otherwise
 * the replay window has two bars the recording window doesn't ("controlled
 * by automated test software", "Chrome for Testing"), over 100 px taller,
 * and on a small screen the window can't fit the recorded page size.
 * AutomationControlled keeps navigator.webdriver true without that bar, as
 * the recording browser reports it, and the back/forward cache is off in
 * both, so going back reloads the page instead of restoring it in whatever
 * state it was left. Kraken still starts the browser with a new, empty
 * profile and no extensions.
 */
function replayCapabilities(config) {
    return {
        'goog:chromeOptions': {
            binary: chromiumExecutablePath(),
            args: [
                `--lang=${config.locale}`,
                '--disable-infobars', '--enable-blink-features=AutomationControlled', '--disable-back-forward-cache',
            ],
        },
        'wdio:devtoolsOptions': { ignoreDefaultArgs: ['--enable-automation'] },
    };
}

/**
 * The settings Playwright gives every page of the recording browser through
 * buildLaunchOptions - language, timezone, color scheme and the fixed display
 * preferences - as the same DevTools protocol commands Playwright sends, for
 * the replay, which opens its browser through WebdriverIO instead and has to
 * send them to each tab itself (hooks.js). An empty userAgent keeps the
 * browser's own, and its client hints with it.
 * @param {ReturnType<typeof loadEnvironmentConfig>} config
 * @returns {Array<[string, Object]>} [method, params] pairs
 */
function pageSettingsCommands(config) {
    return [
        ['Emulation.setLocaleOverride', { locale: config.locale }],
        ['Emulation.setTimezoneOverride', { timezoneId: config.timezone }],
        ['Emulation.setUserAgentOverride', { userAgent: '', acceptLanguage: config.locale }],
        ['Emulation.setEmulatedMedia', {
            media: '',
            features: [
                { name: 'prefers-color-scheme', value: config.colorScheme },
                { name: 'prefers-reduced-motion', value: FIXED_MEDIA.reducedMotion },
                { name: 'forced-colors', value: FIXED_MEDIA.forcedColors },
                { name: 'prefers-contrast', value: FIXED_MEDIA.contrast },
            ],
        }],
    ];
}

/**
 * Checks the backend is up and idle before a clean browser is opened for it.
 * A session that is already recording would mix the steps of whatever page
 * it started on with the new one's.
 * @param {typeof fetch} [fetchImpl]
 * @param {string} [url]
 * @returns {Promise<Object>} the backend's /status
 */
async function checkBackend(fetchImpl = fetch, url = BACKEND_STATUS_URL) {
    let status;
    try {
        const response = await fetchImpl(url);
        status = await response.json();
    } catch {
        throw new Error(`The EyeNav backend is not answering at ${url}. Start it first, from the repository root: python backend/main.py`);
    }
    if (status && status.sessionActive) {
        throw new Error(`A ${status.captureMode} session is already recording. Stop it before opening a clean environment.`);
    }
    return status;
}

/**
 * Ends the session if it is still recording once the clean browser is closed,
 * as Stop would: its .feature is written. Closing the window without Stop
 * would otherwise leave the backend recording, and the next clean
 * environment would refuse to open (checkBackend). The backend was idle when
 * this browser opened, so a session recording now was started in it.
 * @param {typeof fetch} [fetchImpl]
 * @param {string} [statusUrl]
 * @returns {Promise<boolean>} whether a session had to be stopped
 */
async function stopLeftoverSession(fetchImpl = fetch, statusUrl = BACKEND_STATUS_URL) {
    let status;
    try {
        status = await (await fetchImpl(statusUrl)).json();
    } catch {
        return false;   // A backend that doesn't answer isn't recording anything.
    }
    if (!status || !status.sessionActive) return false;

    const stopUrl = new URL('/stop', statusUrl).href;
    const response = await fetchImpl(stopUrl, { method: 'POST' });
    if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        throw new Error(`The session is still recording and the backend could not stop it (${body.status || response.status}). Stop it with: curl -X POST ${stopUrl}`);
    }
    return true;
}

/** Whether a service worker URL is EyeNav's background.js. */
function isEyeNavWorker(workerUrl, extensionId = EXTENSION_ID) {
    return workerUrl.startsWith(`chrome-extension://${extensionId}/`);
}

module.exports = {
    EXTENSION_DIR,
    EXTENSION_ID,
    BACKEND_STATUS_URL,
    CONFIG_PATH,
    CLEAN_ENVIRONMENT_FLAG,
    WINDOW_LIMITS,
    parseTargetUrl,
    loadEnvironmentConfig,
    checkEnvironmentConfig,
    buildLaunchOptions,
    checkBackend,
    stopLeftoverSession,
    isEyeNavWorker,
    chromiumExecutablePath,
    replayCapabilities,
    pageSettingsCommands,
};
