// Shared scaffolding for the unit tests in this folder: the REAL content.js,
// background.js and step.js loaded into a sandbox with just enough browser and
// WebdriverIO stubs to run them - no Chrome, no Selenium.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const repo = path.join(__dirname, '..', '..');
const read = (...parts) => fs.readFileSync(path.join(repo, ...parts), 'utf8');
const flush = () => new Promise(resolve => setImmediate(resolve));
// Objects built inside the vm sandbox have that realm's Object.prototype, which
// assert.deepEqual (strict) refuses to equate with test-side literals.
const plain = (value) => JSON.parse(JSON.stringify(value));

// ---------------------------------------------------------------- content.js

function makeClock() {
    let now = 0;
    let nextId = 1;
    const timers = new Map();
    return {
        setTimeout(fn, ms) {
            const id = nextId++;
            timers.set(id, { fn, at: now + ms });
            return id;
        },
        clearTimeout(id) {
            timers.delete(id);
        },
        advance(ms) {
            now += ms;
            for (const [id, timer] of [...timers]) {
                if (timer.at <= now) {
                    timers.delete(id);
                    timer.fn();
                }
            }
        },
    };
}

// locator.js only keeps a locator after checking, on the page, that it finds
// exactly that element. These fake elements are in no page, so the two
// lookups it checks with are reduced to finding a registered element by its
// id, the way //*[@id="..."] and #id look it up. Which locator wins on a real
// page is tested against a real browser in locator.test.js.
const fakeElementsById = new Map();

/** Makes a fake element findable by its id, as it would be on a page. */
function registerFakeElement(element) {
    if (element.id) fakeElementsById.set(element.id, element);
    return element;
}

function registeredById(locator) {
    const match = /^\/\/\*\[@id="([^"]*)"\]$/.exec(locator) || /^#([\w-]+)$/.exec(locator);
    return (match && fakeElementsById.get(match[1])) || null;
}

const fakeDocumentLookups = {
    evaluate(xpath) {
        const element = registeredById(xpath);
        return { snapshotLength: element ? 1 : 0, snapshotItem: () => element };
    },
    querySelector: registeredById,
};

// relayResponse: what background.js answers each report with, or 'never'
// (the page is gone before any answer comes).
// pageInputs: the <input>s already on the page when content.js starts.
// recording: what background.js answers when the page asks whether a session
// is recording - true, false, or 'later' to answer with answerRecording().
function loadContentScript({ relayResponse = { success: true, ok: true, data: {} }, pageInputs = [], recording = true } = {}) {
    const clock = makeClock();
    const sent = [];
    const logs = { log: [], error: [] };
    const messageListeners = [];
    let observeMutations = null;
    let observerOptions = null;
    let answerRecording = null;

    const sandbox = {
        window: { innerWidth: 1280, innerHeight: 720, devicePixelRatio: 1, scrollX: 0, scrollY: 0, addEventListener() {} },
        document: {
            body: { nodeType: 1, tagName: 'BODY' },
            querySelectorAll: (selector) => (selector === 'input' ? pageInputs : []),
            addEventListener() {},
            ...fakeDocumentLookups,
        },
        Node: { ELEMENT_NODE: 1 },
        XPathResult: { ORDERED_NODE_SNAPSHOT_TYPE: 7 },
        MutationObserver: class {
            constructor(callback) { observeMutations = callback; }
            observe(target, options) { observerOptions = options; }
        },
        chrome: {
            runtime: {
                // `sent` holds what is reported; the question whether a
                // session is recording is answered here instead.
                sendMessage(message, callback) {
                    if (message.type === 'EYENAV_GET_RECORDING') {
                        answerRecording = (value) => callback({ recording: value });
                        if (recording !== 'later') answerRecording(recording);
                        return;
                    }
                    sent.push(message);
                    if (callback && relayResponse !== 'never') callback(relayResponse);
                },
                onMessage: { addListener(fn) { messageListeners.push(fn); } },
            },
        },
        console: { log: (...a) => logs.log.push(a.join(' ')), error: (...a) => logs.error.push(a.join(' ')) },
        setTimeout: clock.setTimeout,
        clearTimeout: clock.clearTimeout,
    };
    vm.createContext(sandbox);
    vm.runInContext(read('extension', 'shared', 'config.js'), sandbox);
    vm.runInContext(read('extension', 'locator.js'), sandbox);
    vm.runInContext(read('extension', 'content.js'), sandbox);

    const call = (expression) => vm.runInContext(expression, sandbox);
    const deliver = (message) => {
        let response;
        messageListeners.forEach(listener => listener(message, {}, (r) => { response = r; }));
        return response;
    };
    sandbox.__element = registerFakeElement({
        nodeType: 1, tagName: 'BUTTON', id: 'go', className: '', textContent: ' Go ', parentNode: null,
        getAttribute: () => null,
    });
    return {
        clock, sent, logs, sandbox, window: sandbox.window, document: sandbox.document, run: call,
        click: () => call('handleClick({ target: __element })'),
        resize: () => call('handleResize()'),
        /** Delivers DOM changes to content.js's MutationObserver, as one batch of MutationRecords. */
        mutate: (records) => observeMutations(records.map(record => ({ addedNodes: [], ...record }))),
        endpoints: () => sent.map(message => message.endpoint),
        askViewport: () => deliver({ type: 'EYENAV_GET_VIEWPORT' }),
        /** background.js telling the page that Play or Stop was pressed. */
        announceRecording: (value) => deliver({ type: 'EYENAV_RECORDING_CHANGED', recording: value }),
        /** background.js answering the page's question, when loaded with recording: 'later'. */
        answerRecording: (value) => answerRecording(value),
        /** What content.js's MutationObserver was asked to watch. */
        observerOptions: () => observerOptions,
    };
}

// ---------------------------------------------------------------- background.js

const EXTENSION_ID = 'eyenav-extension-id';
/** The sender Chrome gives a message from the popup. */
const POPUP = { id: EXTENSION_ID, url: `chrome-extension://${EXTENSION_ID}/popup/popup.html` };
/** The sender Chrome gives a message from content.js in a web page, in tab 1. */
const WEB_PAGE = { id: EXTENSION_ID, url: 'https://example.com/', tab: { id: 1 } };

/**
 * background.js with fake Chrome APIs. `storage` stands for
 * chrome.storage.session: pass the same one to a second loadBackground to
 * play Chrome stopping and restarting the worker.
 */
// held: endpoints the fake backend only answers when the test calls
// answer(endpoint) - or never, as a backend that hangs.
function loadBackground({ sessionActive = true, storage = {}, backendDown = false, tabUrl = '/inicio', held = [] } = {}) {
    const requests = [];
    const waitingAnswers = new Map();
    const clock = makeClock();
    const announced = [];
    let messageListener = null;
    const navigationListeners = [];
    const tabListeners = { created: null, activated: [], removed: [] };
    let now = 0;

    const sandbox = {
        importScripts() {},
        chrome: {
            sidePanel: { setPanelBehavior: () => Promise.resolve() },
            runtime: {
                id: EXTENSION_ID,
                getURL: (path = '') => `chrome-extension://${EXTENSION_ID}/${path}`,
                onMessage: { addListener(fn) { messageListener = fn; } },
            },
            webNavigation: {
                ...Object.fromEntries(['onCommitted', 'onHistoryStateUpdated', 'onReferenceFragmentUpdated']
                    .map(name => [name, { addListener(fn) { navigationListeners.push(fn); } }])),
                onCreatedNavigationTarget: { addListener(fn) { tabListeners.created = fn; } },
            },
            tabs: {
                onActivated: { addListener(fn) { tabListeners.activated.push(fn); } },
                onRemoved: { addListener(fn) { tabListeners.removed.push(fn); } },
                // A web page and a chrome:// page, which has no content.js to answer.
                query: async () => [{ id: 1 }, { id: 99 }],
                /** Every tab is on `tabUrl`. */
                get: async (tabId) => ({ id: tabId, url: tabUrl }),
                sendMessage: async (tabId, message) => {
                    if (tabId === 99) throw new Error('Could not establish connection. Receiving end does not exist.');
                    announced.push({ tabId, ...message });
                },
            },
            storage: {
                session: {
                    get: async (key) => (key === null
                        ? Object.fromEntries(Object.entries(storage).map(([k, v]) => [k, JSON.parse(v)]))
                        : key in storage ? { [key]: JSON.parse(storage[key]) } : {}),
                    set: async (items) => { for (const [key, value] of Object.entries(items)) storage[key] = JSON.stringify(value); },
                    remove: async (keys) => { for (const key of [].concat(keys)) delete storage[key]; },
                },
            },
        },
        fetch(url, options = {}) {
            requests.push({ url, method: options.method || 'GET', body: options.body ? JSON.parse(options.body) : undefined });
            if (backendDown) return Promise.reject(new TypeError('Failed to fetch'));
            const body = url.endsWith('/status') ? { sessionActive } : { status: 'received' };
            const response = { ok: true, json: () => Promise.resolve(body) };
            const endpoint = url.replace(/^.*\/\/[^/]+/, '');
            if (!held.includes(endpoint)) return Promise.resolve(response);
            return new Promise((resolve, reject) => {
                waitingAnswers.set(endpoint, () => resolve(response));
                // As a real fetch does when its signal is aborted.
                if (options.signal) options.signal.addEventListener('abort', () => reject(new DOMException('This operation was aborted', 'AbortError')));
            });
        },
        AbortController,
        URL,
        URLSearchParams,
        setTimeout: clock.setTimeout,
        clearTimeout: clock.clearTimeout,
        Date: { now: () => now },
        console,
    };
    vm.createContext(sandbox);
    vm.runInContext(read('extension', 'shared', 'config.js'), sandbox);
    vm.runInContext(read('extension', 'background.js'), sandbox);

    return {
        requests,
        storage,
        /** What every page was told about Play and Stop. */
        announced,
        advance: (ms) => { now += ms; clock.advance(ms); },
        /** The fake backend answering a request to `endpoint` it was holding (see held). */
        answer: (endpoint) => waitingAnswers.get(endpoint)(),
        report: (endpoint) => new Promise((resolve) => {
            messageListener({ type: 'EYENAV_REPORT', endpoint, data: {} }, {}, resolve);
        }),
        /** The page in tab 1 saying it moved through its history by itself. */
        pageMoved: () => messageListener({ type: 'EYENAV_PAGE_MOVED' }, { tab: { id: 1 } }, () => {}),
        /**
         * A top-frame navigation, in tab 1 unless said, as chrome.webNavigation
         * reports it: a link unless it was a reload, or `transition` says what.
         */
        navigate: (url, { backForward = false, reload = false, frameId = 0, tabId = 1, transition, qualifiers = [] } = {}) => navigationListeners[0]({
            tabId, frameId, url,
            transitionType: transition || (reload ? 'reload' : 'link'),
            transitionQualifiers: backForward ? ['forward_back', ...qualifiers] : qualifiers,
        }),
        /** What background.js sent to /page-info, in order. */
        pageSteps: () => requests.filter(r => r.url.endsWith('/page-info')).map(r => r.body),
        /** The history moves POSTed to the backend, in order. */
        historyReports: () => requests.filter(r => r.url.endsWith('/history-info')).map(r => r.body.direction),
        /** Play pressed with `tabId` in front: the popup tells background.js. */
        startSession: (tabId) => messageListener({ type: 'EYENAV_SESSION_STARTED', tabId }, POPUP, () => {}),
        /** Stop pressed: the popup or side panel tells background.js. */
        stopSession: () => messageListener({ type: 'EYENAV_SESSION_STOPPED' }, POPUP, () => {}),
        /** A popup or side panel passing on what /status just said. */
        followStatus: (active) => messageListener({ type: 'EYENAV_RECORDING_STATE', recording: active }, POPUP, () => {}),
        /** Any message, from `sender`. */
        send: (message, sender) => messageListener(message, sender, () => {}),
        /** The addresses kept for each tab, by tab id. */
        tabHistories: () => Object.fromEntries(Object.entries(storage)
            .filter(([key]) => key.startsWith('eyenav-tab-history-'))
            .map(([key, value]) => [key.replace('eyenav-tab-history-', ''), JSON.parse(value)])),
        /** A page asking whether a session is recording, as content.js does when it loads. */
        askRecording: () => new Promise((resolve) => {
            messageListener({ type: 'EYENAV_GET_RECORDING' }, { tab: { id: 1 } }, resolve);
        }),
        /** A link (target="_blank", or opened with Cmd+click) in `sourceTabId` opening `tabId`. */
        openTab: (sourceTabId, tabId) => tabListeners.created({ sourceTabId, sourceFrameId: 0, tabId, url: 'https://example.com/' }),
        /** The user bringing `tabId` to the front. */
        activateTab: (tabId) => tabListeners.activated.forEach(fn => fn({ tabId, windowId: 1 })),
        /** The user closing `tabId`. */
        closeTab: (tabId) => tabListeners.removed.forEach(fn => fn(tabId, { windowId: 1, isWindowClosing: false })),
        /** Something the page in `tabId` reports, like a click. */
        reportFrom: (tabId, endpoint = '/tag-info') => new Promise((resolve) => {
            messageListener({ type: 'EYENAV_REPORT', endpoint, data: {} }, { tab: { id: tabId } }, resolve);
        }),
        /** What reached the backend, in order: tab steps as "switch 1" / "close 2", the rest by endpoint. */
        steps: () => requests.filter(r => r.method === 'POST')
            .map(r => (r.url.endsWith('/tab-info') ? `${r.body.action} ${r.body.tab}` : r.url.replace(/^.*\/\/[^/]+/, ''))),
    };
}

// ---------------------------------------------------------------- panel.js

/**
 * The popup's / side panel's panel.js with fake page and Chrome APIs, opened
 * with no session running, on a window whose active tab is tab 7.
 * start: how the backend answers /start - an HTTP status, or 'down' when it
 * doesn't answer at all. stopOk: whether it accepts Stop.
 */
function loadPanel({ start = 200, stopOk = true } = {}) {
    const messages = [];
    const events = [];   // fetches and messages to background.js, in the order they happened
    let status = { sessionActive: false, captureMode: null, errors: [] };
    let pollTick = null;
    const playButton = {
        style: {}, listeners: new Set(),
        addEventListener(type, fn) { if (type === 'click') this.listeners.add(fn); },
        removeEventListener(type, fn) { if (type === 'click') this.listeners.delete(fn); },
    };
    const elements = { 'play-button': playButton, 'alert-below-button': { style: {} } };
    const answer = (body, code = 200) => Promise.resolve({ ok: code < 300, status: code, json: () => Promise.resolve(body) });
    const sandbox = {
        navigator: { language: 'en-US' },
        document: {
            documentElement: { setAttribute() {} },
            getElementById: (id) => elements[id] || null,
            addEventListener() {},
            hidden: false,
        },
        fetch(url) {
            events.push(`fetch ${url.replace(/^.*\/\/[^/]+/, '')}`);
            if (url.endsWith('/start')) {
                if (start === 'down') return Promise.reject(new TypeError('Failed to fetch'));
                return answer({ status: start === 409 ? 'A session is already running' : 'started', activeCaptureMode: 'eye_voice' }, start);
            }
            if (url.endsWith('/stop')) return answer({ status: stopOk ? 'stopped' : 'Timed out waiting for: eye_tracking' }, stopOk ? 200 : 400);
            if (url.endsWith('/status')) return answer(status);
            return answer({});   // the locale and commands.json
        },
        AbortSignal: { timeout: () => undefined },
        setInterval(fn) { pollTick = fn; },
        chrome: {
            tabs: {
                query: (query, callback) => callback([{ id: 7, title: 'Example', url: 'https://example.com/' }]),
                sendMessage: (tabId, message, callback) => callback({ width: 1280, height: 720 }),
            },
            runtime: { sendMessage: async (message) => { messages.push(message); events.push(message.type); } },
            storage: { session: { get: async () => ({}) } },
        },
        console: { log() {}, warn() {}, error() {} },
    };
    vm.createContext(sandbox);
    vm.runInContext(read('extension', 'shared', 'config.js'), sandbox);
    vm.runInContext(read('extension', 'shared', 'panel.js'), sandbox);
    sandbox.initEyeNavPanel('mouse_keyboard', { sessionActive: false, captureMode: null, errors: [] });
    return {
        /** What the panel told background.js, in order. */
        messages,
        events,
        /** Clicks the Play / Stop button, and lets what it started finish. */
        press: async () => {
            [...playButton.listeners].forEach(fn => fn());
            await flush();
        },
        /** One tick of the panel's /status polling, answered with `newStatus`. */
        poll: async (newStatus) => {
            status = newStatus;
            pollTick();
            await flush();
        },
    };
}

// ---------------------------------------------------------------- step.js

// globals: what the page's own window reports (innerWidth, devicePixelRatio, ...)
// to functions the steps run in the page through driver.execute.
// What the fake page has at the point a click would go (document.elementFromPoint):
// the element the step acts on, unless a driver was made with something covering it.
const pointer = { at: null };

function loadStepsWithPage(globals = {}) {
    const steps = {};
    const page = {
        calls: [],
        scrollTo(x, y) { page.calls.push(['window.scrollTo', x, y]); },
        scrollBy(x, y) { page.calls.push(['window.scrollBy', x, y]); },
    };
    const sandbox = {
        require: () => ({
            Given: (pattern, fn) => { steps[pattern] = fn; },
        }),
        window: page,
        console,
        URL,
        URLSearchParams,
        innerWidth: 1280,
        innerHeight: 720,
        document: { elementFromPoint: () => pointer.at },
    };
    Object.defineProperties(sandbox, Object.getOwnPropertyDescriptors(globals));
    vm.createContext(sandbox);
    vm.runInContext(read('testing', 'features', 'web', 'step_definitions', 'step.js'), sandbox);
    return { steps, page };
}

function loadSteps() {
    return loadStepsWithPage().steps;
}

// size/visibility: what the page reports for it; { width: 0, height: 0 } is display: none.
// box: where it is in the window, for steps that read it in the page.
function makeElement(log, { size = { width: 40, height: 40 }, visibility = 'visible', box } = {}) {
    return {
        selector: '//fake',
        isConnected: true,
        waitForExist: async (options) => { log.push(['waitForExist', options]); },
        getSize: async () => size,
        getCSSProperty: async (name) => ({ property: name, value: name === 'visibility' ? visibility : '' }),
        waitUntil: async (condition, options) => {
            log.push(['waitUntil', options]);
            for (let attempt = 0; attempt < 50; attempt++) {
                if (await condition()) return true;
            }
            throw new Error(options.timeoutMsg);
        },
        click: async (options) => { log.push(options === undefined ? ['click'] : ['click', options]); },
        getBoundingClientRect: () => box || { left: 0, top: 0, width: size.width, height: size.height },
        clearValue: async () => { log.push(['clearValue']); },
        scrollIntoView: async (options) => { log.push(['scrollIntoView', options]); },
        selectByVisibleText: async (text) => { log.push(['selectByVisibleText', text]); },
        dragAndDrop: async (target) => { log.push(['dragAndDrop', target]); },
        // what the in-page function of the element-scroll step calls on it
        scrollTo: (x, y) => { log.push(['element.scrollTo', x, y]); },
    };
}

// $$ answers [] until `renderAfterCalls` lookups have happened, like WebdriverIO
// does for an element a slow request has not rendered yet.
// covering: what is on top of the element at the point a click would go, or
// a function of how many times the page was looked at (a cover that goes away).
function makeDriver(log, { renderAfterCalls = 0, size, visibility, box, covering } = {}) {
    let lookups = 0;
    let looks = 0;
    const element = makeElement(log, { size, visibility, box });
    return {
        $$: async () => (++lookups > renderAfterCalls ? [element] : []),
        $: async () => element,
        waitUntil: async (condition, options) => {
            log.push(['waitUntil', options]);
            for (let attempt = 0; attempt < 50; attempt++) {
                if (await condition()) return true;
            }
            throw new Error(options.timeoutMsg);
        },
        keys: async (text) => { log.push(['keys', text]); },
        // Runs the page-side function for real, against the sandbox's fake window.
        execute: async (fn, ...args) => {
            log.push(['execute']);
            const cover = typeof covering === 'function' ? covering(++looks) : covering;
            pointer.at = cover || args[0];
            return fn(...args);
        },
        pause: async (ms) => { log.push(['pause', ms]); },
    };
}

const names = (log) => log.map(entry => entry[0]);

module.exports = {
    read, flush, plain, makeClock, loadContentScript, loadBackground, POPUP, WEB_PAGE, loadPanel, registerFakeElement,
    loadSteps, loadStepsWithPage, makeElement, makeDriver, names,
};
