// Run from the repo root:  node --test testing/unit/*.test.js
//
// Loads the REAL content.js and step.js into a sandbox with just enough
// browser/WebdriverIO stubs to run them - no Chrome, no Selenium.
// (The scaffolding lives in ./support.js, shared with interactions.test.js.)
const test = require('node:test');
const assert = require('node:assert/strict');
const {
    flush, plain, loadContentScript, loadBackground, POPUP, WEB_PAGE, loadPanel, loadSteps, loadStepsWithPage, makeDriver, makeElement, names, registerFakeElement,
} = require('./support');

// ---------------------------------------------------------------- content.js


test('a resize that settles is reported once, at its final size', async () => {
    const page = loadContentScript();
    page.resize();
    page.clock.advance(100);
    page.window.innerWidth = 900;
    page.resize();
    page.clock.advance(100);
    page.resize();
    page.clock.advance(1000);
    await flush();

    assert.deepEqual(page.endpoints(), ['/viewport-info']);
    assert.deepEqual(plain(page.sent[0].data), { width: 900, height: 720 });
});

test('a click made right after a resize is reported after it, and the resize is not repeated', async () => {
    const page = loadContentScript();
    page.resize();
    page.clock.advance(100);
    page.click();
    page.clock.advance(5000);
    await flush();

    assert.deepEqual(page.endpoints(), ['/viewport-info', '/tag-info']);
});

test('a zoom change is not recorded as a resize and drops the pending report', async () => {
    const page = loadContentScript();
    page.resize();                      // a real resize is pending...
    page.window.devicePixelRatio = 2;   // ...then the user zooms to 200%
    page.window.innerWidth = 640;
    page.resize();
    page.clock.advance(1000);
    await flush();
    assert.deepEqual(page.endpoints(), []);

    page.window.innerWidth = 600;       // a genuine resize at the new zoom is still recorded
    page.resize();
    page.clock.advance(1000);
    await flush();
    assert.deepEqual(page.endpoints(), ['/viewport-info']);
});

/** A textarea holding what the user typed, which the page's console must never show. */
function typedNote(page) {
    page.sandbox.__note = registerFakeElement({
        nodeType: 1, tagName: 'TEXTAREA', id: 'note', value: 'texto privado', defaultValue: '', parentNode: null,
        getAttribute: () => null,
    });
    page.run('handleInputCommit({ target: __note })');
}

test('a backend rejection is logged as an error, without what was typed', async () => {
    const page = loadContentScript({ relayResponse: { success: true, ok: false, data: { status: 'bad event' } } });
    typedNote(page);
    await flush();

    assert.ok(page.logs.error.some(line => line.includes('Backend rejected /input-info: bad event')), page.logs.error.join('|'));
    assert.equal(page.logs.error.join('|').includes('texto privado'), false);
    assert.deepEqual(page.logs.log, []);
});

test('accepted reports write nothing to the page console', async () => {
    const page = loadContentScript();
    typedNote(page);
    page.click();
    await flush();

    assert.deepEqual(page.endpoints(), ['/input-info', '/tag-info']);
    assert.deepEqual(page.logs.log, []);
    assert.deepEqual(page.logs.error, []);
});

test('the content script answers a viewport request with the current window size', () => {
    const page = loadContentScript();
    page.window.innerWidth = 777;
    assert.deepEqual(plain(page.askViewport()), { width: 777, height: 720 });
});

test('a click reports only what becomes a step, not the element text', async () => {
    const page = loadContentScript();
    page.click();
    await flush();

    // role and name say what it is (describeElement); the name is never the text of something that isn't a control.
    assert.deepEqual(Object.keys(page.sent[0].data).sort(), ['name', 'offsetX', 'offsetY', 'role', 'shadowSelector', 'tagName', 'xpath']);
});

test('text typed into a field that keeps the focus is reported before a click on a suggestion, once', async () => {
    // An autocomplete list keeps the focus in the field while a suggestion is
    // clicked, so the field's `change` never fires before the page changes.
    const page = loadContentScript();
    const field = registerFakeElement({
        nodeType: 1, tagName: 'INPUT', id: 'search', value: 'hola', defaultValue: '', parentNode: null,
        getAttribute: (name) => (name === 'type' ? 'search' : null),
    });
    page.document.activeElement = field;
    page.sandbox.__suggestion = registerFakeElement({ nodeType: 1, tagName: 'A', id: 'suggestion', parentNode: null, getAttribute: () => null });
    page.sandbox.__field = field;

    page.run('handleClick({ target: __suggestion })');
    page.run('handleInputCommit({ target: __field })');   // the field's late `change`, same value
    await flush();

    assert.deepEqual(page.endpoints(), ['/input-info', '/tag-info']);
    assert.equal(page.sent[0].data.text, 'hola');
});

test('a click on a suggestion is sent with the text typed before it, without waiting for any answer', async () => {
    // The click loads another page, which ends this one before background.js
    // answers: a report waiting here for the one before would be lost.
    const page = loadContentScript({ relayResponse: 'never' });
    page.document.activeElement = registerFakeElement({
        nodeType: 1, tagName: 'INPUT', id: 'buscar', value: 'Ing', defaultValue: '', parentNode: null,
        getAttribute: (name) => (name === 'type' ? 'search' : null),
    });
    page.sandbox.__suggestion = registerFakeElement({ nodeType: 1, tagName: 'A', id: 'sugerencia', parentNode: null, getAttribute: () => null });

    page.run('handleClick({ target: __suggestion })');
    await flush();
    assert.deepEqual(page.endpoints(), ['/input-info', '/tag-info']);
});

test('a click while the focused field has nothing new to report reports only the click', async () => {
    const page = loadContentScript();
    page.document.activeElement = registerFakeElement({
        nodeType: 1, tagName: 'INPUT', id: 'untouched', value: 'preset', defaultValue: 'preset', parentNode: null,
        getAttribute: () => null,
    });
    page.click();
    await flush();
    assert.deepEqual(page.endpoints(), ['/tag-info']);
});

test('a click on the bare page background is not reported', async () => {
    const page = loadContentScript();
    page.run('handleClick({ target: document.body })');
    await flush();
    assert.deepEqual(page.endpoints(), []);
});

test("a click on a label is reported once, not again for the browser's own click on its control", async () => {
    const page = loadContentScript();
    const checkbox = { nodeType: 1, tagName: 'INPUT', id: '', parentNode: null, getAttribute: () => null };
    page.sandbox.__label = { nodeType: 1, tagName: 'LABEL', id: '', control: checkbox, parentNode: null, childNodes: [], getAttribute: () => null };
    page.sandbox.__checkbox = checkbox;

    page.run('handleClick({ target: __label })');
    page.run('handleClick({ target: __checkbox })');   // dispatched by the browser in the same task
    await flush();
    assert.deepEqual(page.sent.map(message => message.data.tagName), ['label']);

    page.clock.advance(0);                               // that task is over
    page.run('handleClick({ target: __checkbox })');   // the user clicking the checkbox itself
    await flush();
    assert.deepEqual(page.sent.map(message => message.data.tagName), ['label', 'input']);
});

// ------------------------------------------------------------ password fields
//
// What is typed into a password field must never reach the .feature, even
// after a "show password" button turns it into a text field.

const SECRET = 'correct-horse-battery';
let inputCount = 0;

/** An <input> whose type a script can change, as a "show password" button does. */
function fakeInput(type, props = {}) {
    const input = registerFakeElement({
        nodeType: 1, tagName: 'INPUT', id: `input-${++inputCount}`, type, value: '', defaultValue: '',
        parentNode: null, style: {},
        getAttribute: (name) => ({ type: input.type, autocomplete: input.autocomplete }[name] ?? null),
        hasAttribute: () => false,
        addEventListener() {},
        querySelectorAll: () => [],
        ...props,
    });
    return input;
}

/** The MutationRecord for a script changing `input`'s type from `oldType`. */
const typeChanged = (input, oldType) => ({ type: 'attributes', attributeName: 'type', oldValue: oldType, target: input });

/** Commits `field` every way a field is recorded: its change, Enter in it, and a click elsewhere while it has the focus. */
async function commitEveryWay(page, field) {
    page.sandbox.__field = field;
    page.run('handleInputCommit({ target: __field })');
    page.run("handleKeyDown({ key: 'Enter', target: __field })");
    page.document.activeElement = field;
    page.click();
    await flush();
}

function assertNothingTypedWasReported(page) {
    assert.deepEqual(page.endpoints(), ['/tag-info']);   // only the click elsewhere
    assert.equal(JSON.stringify(page.sent).includes(SECRET), false);
}

test('what is typed into a password field is not reported, however the field is left', async () => {
    const field = fakeInput('password', { value: SECRET });
    const page = loadContentScript({ pageInputs: [field] });
    await commitEveryWay(page, field);
    assertNothingTypedWasReported(page);
});

test('a password field that was on the page when it loaded stays excluded once shown as text', async () => {
    const field = fakeInput('password', { value: SECRET });
    const page = loadContentScript({ pageInputs: [field] });
    field.type = 'text';
    await commitEveryWay(page, field);
    assertNothingTypedWasReported(page);
});

test('a password field the page rendered later stays excluded once shown as text', async () => {
    const field = fakeInput('password', { value: SECRET });
    const page = loadContentScript();
    const form = { nodeType: 1, tagName: 'FORM', id: '', parentNode: null, getAttribute: () => null, hasAttribute: () => false,
        querySelectorAll: (selector) => (selector === 'input' ? [field] : []) };
    page.mutate([{ type: 'childList', addedNodes: [form] }]);
    field.type = 'text';
    await commitEveryWay(page, field);
    assertNothingTypedWasReported(page);
});

test('a password field shown as text before the page reported it is still excluded, by its old type', async () => {
    const field = fakeInput('text', { value: SECRET });
    const page = loadContentScript();
    page.mutate([{ type: 'childList', addedNodes: [field] }, typeChanged(field, 'password')]);
    await commitEveryWay(page, field);
    assertNothingTypedWasReported(page);
});

test('a text field turned into a password field stays excluded once shown as text again', async () => {
    const field = fakeInput('text', { value: SECRET });
    const page = loadContentScript({ pageInputs: [field] });
    field.type = 'password';
    page.mutate([typeChanged(field, 'text')]);
    field.type = 'text';
    await commitEveryWay(page, field);
    assertNothingTypedWasReported(page);
});

test('password fields are followed before Play too', async () => {
    const field = fakeInput('text', { value: SECRET });
    const page = loadContentScript({ recording: false });
    page.mutate([{ type: 'childList', addedNodes: [field] }, typeChanged(field, 'password')]);
    page.announceRecording(true);
    await commitEveryWay(page, field);
    assertNothingTypedWasReported(page);
});

// A card's details, a sign-in code, or a password in a field that is not
// type="password" are marked by the page's autocomplete attribute.

test('what is typed into a field the page marks as a card, a sign-in code or a password is not reported', async () => {
    for (const [type, autocomplete] of [
        ['text', 'cc-number'], ['tel', 'billing cc-csc'], ['text', 'section-pago CC-EXP'], ['text', 'cc-name'],
        ['number', 'one-time-code'], ['text', 'current-password'], ['email', 'new-password'],
    ]) {
        const field = fakeInput(type, { value: SECRET, autocomplete });
        const page = loadContentScript({ pageInputs: [field] });
        await commitEveryWay(page, field);
        assertNothingTypedWasReported(page);
    }
});

test('a textarea marked as a secret is not reported either', async () => {
    const field = fakeInput(undefined, { tagName: 'TEXTAREA', value: SECRET, autocomplete: 'one-time-code' });
    const page = loadContentScript();
    await commitEveryWay(page, field);
    assertNothingTypedWasReported(page);
});

test("the option chosen in a card's <select> is not reported", async () => {
    const select = registerFakeElement({
        nodeType: 1, tagName: 'SELECT', id: 'mes', multiple: false, selectedOptions: [{ text: '12' }], parentNode: null,
        getAttribute: (name) => (name === 'autocomplete' ? 'cc-exp-month' : null),
    });
    const page = loadContentScript();
    page.sandbox.__select = select;
    page.run('handleInputCommit({ target: __select })');
    await flush();
    assert.deepEqual(page.endpoints(), []);
});

test('fields with an autocomplete that is not a secret are still reported', async () => {
    for (const autocomplete of ['email', 'shipping street-address', 'off', 'cc', 'username webauthn']) {
        const field = fakeInput('text', { value: 'Calle 1', autocomplete });
        const page = loadContentScript({ pageInputs: [field] });
        page.sandbox.__field = field;
        page.run('handleInputCommit({ target: __field })');
        await flush();
        assert.deepEqual(page.endpoints(), ['/input-info'], autocomplete);
    }
});

test('the page is only watched for type changes, so a class or style change does not walk it', () => {
    const page = loadContentScript();
    assert.deepEqual(plain(page.observerOptions()),
        { childList: true, subtree: true, attributes: true, attributeFilter: ['type'], attributeOldValue: true });
    const element = { nodeType: 1, tagName: 'DIV', getAttribute: () => null, querySelectorAll() { throw new Error('the subtree was walked'); } };
    page.mutate([typeChanged(element, 'text')]);
});

test('a field whose type changes between kinds of text is still reported', async () => {
    const field = fakeInput('search', { value: 'hola' });
    const page = loadContentScript({ pageInputs: [field] });
    field.type = 'text';
    page.mutate([typeChanged(field, 'search')]);
    await commitEveryWay(page, field);
    assert.deepEqual(page.endpoints(), ['/input-info', '/key-info', '/tag-info']);
    assert.equal(page.sent[0].data.text, 'hola');
});

// ------------------------------------------------------------- background.js


test('the relay refuses endpoints other than the report ones', async () => {
    const background = loadBackground();
    for (const endpoint of ['/start', '/stop', '@evil.example/x']) {
        const response = await background.report(endpoint);
        assert.equal(response.success, false, endpoint);
    }
    assert.deepEqual(background.requests, []);
});

const paths = (background) => background.requests.map(r => r.url.replace('http://localhost:5001', ''));

test('nothing is sent to the backend while no session is recording', async () => {
    const background = loadBackground({ sessionActive: false });
    const response = await background.report('/input-info');

    assert.equal(response.ok, true);
    assert.deepEqual(background.requests.map(r => r.method), ['GET']);
});

test('a worker that does not know whether a session is recording asks the backend once', async () => {
    // As after the extension is reloaded in the middle of a session.
    const background = loadBackground();
    await Promise.all([background.report('/tag-info'), background.report('/input-info')]);
    background.advance(60000);
    await background.report('/tag-info');
    assert.deepEqual(paths(background), ['/status', '/tag-info', '/input-info', '/tag-info']);

    // Chrome stopping and restarting the worker between events: still known.
    const restarted = loadBackground({ sessionActive: false, storage: background.storage });
    await restarted.report('/tag-info');
    assert.deepEqual(paths(restarted), ['/tag-info']);
});

// Lets background.js finish what it queued.
const settle = async () => { for (let i = 0; i < 30; i++) await flush(); };
const posted = (background) => paths(background).filter(path => path !== '/status');

test('reports reach the backend one at a time, in the order they arrived, even if the first is slow to answer', async () => {
    const background = loadBackground({ held: ['/input-info'] });
    const typed = background.report('/input-info');
    const clicked = background.report('/tag-info');
    await settle();
    assert.deepEqual(posted(background), ['/input-info']);   // the click waits for the text's answer

    background.answer('/input-info');
    await settle();
    assert.deepEqual(posted(background), ['/input-info', '/tag-info']);
    assert.equal((await typed).ok, true);
    assert.equal((await clicked).ok, true);
});

test('a backend that never answers a report holds the ones after it only 5 s, and the page is told', async () => {
    const background = loadBackground({ held: ['/input-info'] });
    const typed = background.report('/input-info');
    const clicked = background.report('/tag-info');
    await settle();
    assert.deepEqual(posted(background), ['/input-info']);

    background.advance(5000);
    await settle();
    assert.deepEqual(posted(background), ['/input-info', '/tag-info']);
    const unanswered = await typed;
    assert.equal(unanswered.success, false);
    assert.match(unanswered.error, /did not answer \/input-info in 5 s/);
    assert.equal((await clicked).ok, true);
});

test('a backend that does not answer has no session recording', async () => {
    const background = loadBackground({ backendDown: true });
    assert.deepEqual(plain(await background.askRecording()), { recording: false });
    await background.report('/tag-info');
    assert.deepEqual(paths(background), ['/status']);
});

test('Play and Stop decide what is sent, without asking the backend, and every page is told', async () => {
    const background = loadBackground({ sessionActive: false });
    background.startSession(1);
    await background.report('/tag-info');
    background.stopSession();
    await background.report('/tag-info');
    await flush();

    assert.deepEqual(paths(background), ['/tag-info']);
    assert.deepEqual(plain(background.announced), [
        { tabId: 1, type: 'EYENAV_RECORDING_CHANGED', recording: true },
        { tabId: 1, type: 'EYENAV_RECORDING_CHANGED', recording: false },
    ]);
});

test('a web page cannot start, stop or turn on a recording, even through content.js', async () => {
    const background = loadBackground({ sessionActive: false });
    background.send({ type: 'EYENAV_SESSION_STARTED', tabId: 1 }, WEB_PAGE);
    background.send({ type: 'EYENAV_RECORDING_STATE', recording: true }, WEB_PAGE);
    // Another extension, or a sender Chrome gives no url.
    background.send({ type: 'EYENAV_SESSION_STARTED', tabId: 1 }, { id: 'other-extension', url: 'chrome-extension://other-extension/x.html' });
    background.send({ type: 'EYENAV_SESSION_STARTED', tabId: 1 }, { id: POPUP.id });
    await background.report('/tag-info');
    assert.deepEqual(paths(background), ['/status']);
    assert.deepEqual(background.storage['eyenav-session-tabs'], undefined);

    background.startSession(1);
    background.send({ type: 'EYENAV_SESSION_STOPPED' }, WEB_PAGE);
    await background.report('/tag-info');
    assert.deepEqual(paths(background), ['/status', '/tag-info']);
});

test("what a popup or side panel reads from /status turns recording on or off, and leaves the session's tabs alone", async () => {
    const background = loadBackground({ sessionActive: false });
    background.startSession(1);
    await background.openTab(1, 2);
    const tabs = background.storage['eyenav-session-tabs'];
    background.advance(20000);           // long after the Play
    background.followStatus(false);      // the session was stopped from elsewhere
    await background.report('/tag-info');
    background.followStatus(true);       // and one started again
    await background.report('/input-info');

    assert.deepEqual(paths(background), ['/input-info']);
    assert.equal(background.storage['eyenav-session-tabs'], tabs);

    // A worker that doesn't know yet takes it from there, without asking the backend.
    const restarted = loadBackground({ sessionActive: false });
    restarted.followStatus(true);
    await restarted.report('/tag-info');
    assert.deepEqual(paths(restarted), ['/tag-info']);
});

test('a /status answer that nothing records does not undo a Play the backend may still be starting', async () => {
    const background = loadBackground({ sessionActive: false });
    background.startSession(1);
    background.advance(1000);
    background.followStatus(false);      // asked before the session existed
    await background.report('/tag-info');
    background.advance(20000);
    background.followStatus(false);      // still nothing long after: the start failed
    await background.report('/input-info');
    assert.deepEqual(paths(background), ['/tag-info']);
});

test("a page asking whether a session is recording gets the answer, and a Play while it's looked up wins", async () => {
    assert.deepEqual(plain(await loadBackground({ sessionActive: false }).askRecording()), { recording: false });

    const background = loadBackground({ sessionActive: false });
    const answer = background.askRecording();
    background.startSession(1);
    assert.deepEqual(plain(await answer), { recording: true });
});

// ------------------------------------------------------------------- panel.js

/** What the panel told background.js about Play and Stop, leaving out what it passes on from /status. */
const sessionMessages = (panel) => plain(panel.messages).filter(message => message.type !== 'EYENAV_RECORDING_STATE');
const STARTED = { type: 'EYENAV_SESSION_STARTED', tabId: 7 };
const STOPPED = { type: 'EYENAV_SESSION_STOPPED' };

test('Play and Stop in the popup or side panel tell background.js', async () => {
    const panel = loadPanel();
    await flush();
    await panel.press();   // Play
    await panel.press();   // Stop
    assert.deepEqual(sessionMessages(panel), [STARTED, STOPPED]);
});

test('Play tells background.js before /start is sent, so a popup closed meanwhile still records', async () => {
    const panel = loadPanel();
    await flush();
    await panel.press();
    const started = panel.events.indexOf('EYENAV_SESSION_STARTED');
    assert.ok(started >= 0 && started < panel.events.indexOf('fetch /start'), panel.events.join(', '));
});

test('a /start that fails, or a backend that does not answer, undoes the Play', async () => {
    for (const start of [400, 500, 'down']) {
        const panel = loadPanel({ start });
        await flush();
        await panel.press();
        assert.deepEqual(sessionMessages(panel), [STARTED, STOPPED], String(start));
    }
});

test("a /start refused because the other surface's session is running leaves the pages recording", async () => {
    const panel = loadPanel({ start: 409 });
    await flush();
    await panel.press();
    assert.deepEqual(sessionMessages(panel), [STARTED]);
    assert.deepEqual(plain(panel.messages.at(-1)), { type: 'EYENAV_RECORDING_STATE', recording: true });
});

test('a Stop the backend refuses leaves the pages recording', async () => {
    const panel = loadPanel({ stopOk: false });
    await flush();
    await panel.press();
    await panel.press();
    assert.deepEqual(sessionMessages(panel), [STARTED]);
});

test('every /status answer tells background.js whether a session is recording', async () => {
    const panel = loadPanel();
    await flush();
    await panel.poll({ sessionActive: true, captureMode: 'eye_voice', errors: [] });
    assert.deepEqual(plain(panel.messages.at(-1)), { type: 'EYENAV_RECORDING_STATE', recording: true });
    await panel.poll({ sessionActive: false, captureMode: null, errors: [] });
    assert.deepEqual(plain(panel.messages.at(-1)), { type: 'EYENAV_RECORDING_STATE', recording: false });
});

// ------------------------------------------------------------------- step.js





test('an xpath step waits for an element that renders late, then acts on it', async () => {
    const log = [];
    const steps = loadSteps();
    await steps['I click on tag with xpath {string}'].call({ driver: makeDriver(log, { renderAfterCalls: 4 }) }, '//*[@id="late"]');

    assert.deepEqual(names(log), ['waitUntil', 'waitUntil', 'execute', 'execute', 'click']);
});

test('an xpath step acts on the first visible match, skipping copies the page keeps hidden', async () => {
    // The phone-only copy of a link comes first in the page and has no size on a desktop window.
    const hiddenCopy = [];
    const visibleLink = [];
    const driver = makeDriver([]);
    driver.$$ = async () => [makeElement(hiddenCopy, { size: { width: 0, height: 0 } }), makeElement(visibleLink)];

    await loadSteps()['I click on tag with xpath {string}'].call({ driver }, '//a[@href="/es/noticias"]');
    assert.deepEqual(names(hiddenCopy), []);
    assert.deepEqual(names(visibleLink), ['click']);
});

test('an xpath step for an element that never renders fails with a clear message, not a TypeError', async () => {
    const log = [];
    const steps = loadSteps();
    const driver = makeDriver(log, { renderAfterCalls: Infinity });

    await assert.rejects(
        steps['I click on tag with xpath {string}'].call({ driver }, '//*[@id="ghost"]'),
        /No element found for xpath \/\/\*\[@id="ghost"\]/,
    );
});

test('a click recorded where it landed is replayed at that point, not at the center', async () => {
    // A banner whose center holds a link the user never clicked.
    const log = [];
    const { steps, page } = loadStepsWithPage({ innerWidth: 1280, innerHeight: 703 });
    const driver = makeDriver(log, { size: { width: 1280, height: 492 }, box: { left: 0, top: 100, width: 1280, height: 492 } });
    await steps['I click on tag with xpath {string} at {int},{int} from its center'].call({ driver }, '//*[@id="block-bannerhome"]', -320, 85);

    assert.deepEqual(names(log), ['waitUntil', 'execute', 'waitUntil', 'execute', 'execute', 'click']);
    assert.deepEqual(plain(log.find(entry => entry[0] === 'click')[1]), { x: -320, y: 85 });
    assert.deepEqual(page.calls, [], 'the point is already on screen');
});

test('the point is kept inside an element that is smaller than when it was recorded', async () => {
    const log = [];
    const { steps } = loadStepsWithPage({ innerWidth: 1280, innerHeight: 703 });
    await steps['I click on tag with xpath {string} at {int},{int} from its center'].call(
        { driver: makeDriver(log, { size: { width: 100, height: 50 } }) }, '//section', -320, 85);
    assert.deepEqual(plain(log.find(entry => entry[0] === 'click')[1]), { x: -49, y: 24 });
});

test('a point off screen, on an element taller than the window, is scrolled to before the click', async () => {
    const log = [];
    const { steps, page } = loadStepsWithPage({ innerWidth: 1280, innerHeight: 703 });
    const driver = makeDriver(log, { size: { width: 1280, height: 3000 }, box: { left: 0, top: -1148, width: 1280, height: 3000 } });
    await steps['I click on tag with xpath {string} at {int},{int} from its center'].call({ driver }, '//main', 0, 1200);

    // The element's center is at -1148 + 1500 = 352, so the point is at 1552,
    // below a 703 px window: the page is scrolled to put it in the middle.
    assert.equal(page.calls.length, 1);
    assert.equal(page.calls[0][0], 'window.scrollBy');
    assert.equal(page.calls[0][1].top, 1552 - 703 / 2);
    assert.deepEqual(plain(log.find(entry => entry[0] === 'click')[1]), { x: 0, y: 1200 });
});

test('a click in a shadow root recorded where it landed is replayed there too', async () => {
    const log = [];
    const { steps } = loadStepsWithPage({ innerWidth: 1280, innerHeight: 703 });
    const driver = makeDriver(log, { size: { width: 600, height: 200 } });
    const lookup = driver.$;
    driver.$ = (selector) => { log.push(['$', selector]); return lookup(selector); };
    await steps['I click on tag with shadow selector {string} at {int},{int} from its center'].call(
        { driver }, 'div[data-testid="uc-message-container"]', 120, -40);

    assert.deepEqual(log[0], ['$', '>>>div[data-testid="uc-message-container"]']);
    assert.deepEqual(plain(log.find(entry => entry[0] === 'click')[1]), { x: 120, y: -40 });
});

/**
 * A page whose xpath finds an image map's <area>: the browser gives it no box
 * (0x0) and no point to click, so the steps work out where it is from its
 * image (areaBoxInPage, which runs in the page and is answered here with `box`).
 */
function fakeAreaDriver(log, box) {
    const area = {
        selector: '//area[@title="Uniandes Inicio"]',
        getTagName: async () => 'area',
        getSize: async () => ({ width: 0, height: 0 }),
        getCSSProperty: async (name) => ({ property: name, value: 'visible' }),
        click: async () => { log.push(['element.click']); },
        scrollIntoView: async () => { log.push(['element.scrollIntoView']); },
    };
    return {
        $$: async () => [area],
        waitUntil: async (condition, options) => {
            for (let attempt = 0; attempt < 50; attempt++) if (await condition()) return true;
            throw new Error(options.timeoutMsg);
        },
        execute: async (fn, ...args) => (fn.name === 'areaBoxInPage' ? box : fn(...args)),
        performActions: async (actions) => { log.push(['performActions', actions]); },
        releaseActions: async () => { log.push(['releaseActions']); },
    };
}

test('a link drawn on an image (an image map <area>) is clicked in the middle of what it covers', async () => {
    // As sistemas.uniandes.edu.co's "Uniandes Inicio": the left part of a banner image.
    const log = [];
    const { steps } = loadStepsWithPage({ innerWidth: 1280, innerHeight: 703 });
    const driver = fakeAreaDriver(log, { left: 128, top: 0, width: 196, height: 92 });
    await steps['I click on tag with xpath {string}'].call({ driver }, '//area[@title="Uniandes Inicio"]');

    const [, [pointer]] = log.find(([name]) => name === 'performActions');
    assert.deepEqual(plain(pointer.actions[0]), { type: 'pointerMove', duration: 0, x: 226, y: 46 });
    assert.ok(!names(log).includes('element.click'), 'the area itself has no point to click');
});

test('an <area> recorded with an offset from its empty box is still clicked in its middle', async () => {
    const log = [];
    const { steps } = loadStepsWithPage({ innerWidth: 1280, innerHeight: 703 });
    const driver = fakeAreaDriver(log, { left: 128, top: 0, width: 196, height: 92 });
    await steps['I click on tag with xpath {string} at {int},{int} from its center'].call({ driver }, '//area[@title="Uniandes Inicio"]', 268, 48);

    const [, [pointer]] = log.find(([name]) => name === 'performActions');
    assert.deepEqual([pointer.actions[0].x, pointer.actions[0].y], [226, 46]);
});

test('a double click on an <area> is made in its middle, as a double click', async () => {
    const log = [];
    const { steps } = loadStepsWithPage({ innerWidth: 1280, innerHeight: 703 });
    const driver = fakeAreaDriver(log, { left: 128, top: 0, width: 196, height: 92 });
    const tab = { mouse: { click: async (x, y, options) => { log.push(['mouse.click', x, y, options.clickCount]); } } };
    await steps['I double click on tag with xpath {string}'].call({ driver, currentPage: () => tab }, '//area[@title="Logo"]');

    assert.deepEqual(log.filter(([name]) => name === 'mouse.click'), [['mouse.click', 226, 46, 1], ['mouse.click', 226, 46, 2]]);
    assert.equal(names(log).includes('performActions'), false);
});

test('the scroll step brings an <area> to the middle of the window, by its image', async () => {
    const log = [];
    const { steps, page } = loadStepsWithPage({ innerWidth: 1280, innerHeight: 703 });
    const driver = fakeAreaDriver(log, { left: 128, top: 1500, width: 196, height: 92 });
    await steps['I scroll until I can see the element with xpath {string}'].call({ driver }, '//area[@title="Uniandes Inicio"]');

    assert.equal(page.calls[0][0], 'window.scrollBy');
    assert.equal(page.calls[0][1].top, 1546 - 703 / 2);
    assert.ok(!names(log).includes('element.scrollIntoView'));
});

test('an <area> whose image is not visible is waited for, then fails clearly', async () => {
    const { steps } = loadStepsWithPage({ innerWidth: 1280, innerHeight: 703 });
    await assert.rejects(
        steps['I click on tag with xpath {string}'].call({ driver: fakeAreaDriver([], null) }, '//area[@title="Uniandes Inicio"]'),
        /1 element\(s\) found for xpath \/\/area\[@title="Uniandes Inicio"\], but none visible/,
    );
});

/**
 * A page where the xpath finds a link of a menu that opens when the mouse is
 * over its entry, as on sistemas.uniandes.edu.co ("Plan de estudios" under
 * "Pregrado"). `point` is where hoverPointInPage, which runs in the page,
 * says the mouse goes (null: no menu entry to put it on); `showsAt`, when
 * the link would show by itself. Time passes half a second per look.
 */
function fakeMenuPage({ point = { x: 370, y: 172 }, showsAt = Infinity } = {}) {
    const log = [];
    let now = 0;
    let menuOpen = false;
    const link = {
        selector: '//a[@href="/es/isis-curriculo/plan-estudios"]',
        getSize: async () => (menuOpen || now >= showsAt ? { width: 120, height: 20 } : { width: 0, height: 0 }),
        getCSSProperty: async (name) => ({ property: name, value: 'visible' }),
        getTagName: async () => 'a',
        scrollIntoView: async () => { log.push(['scrollIntoView']); },
    };
    const driver = {
        $$: async () => [link],
        waitUntil: async (condition, options) => {
            for (let look = 0; look < 30; look++, now += 500) if (await condition()) return true;
            throw new Error(options.timeoutMsg);
        },
        execute: async (fn) => (fn.name === 'hoverPointInPage' ? point : null),
        performActions: async (actions) => { log.push(['performActions', actions]); if (point) menuOpen = true; },
        pause: async () => {},
    };
    return { log, driver, link, globals: { Date: { now: () => now }, innerWidth: 1280, innerHeight: 693 } };
}

test('a link in a menu that opens on hover is shown by moving the mouse onto its menu entry', async () => {
    const menu = fakeMenuPage();
    const { steps } = loadStepsWithPage(menu.globals);
    await steps['I scroll until I can see the element with xpath {string}'].call({ driver: menu.driver }, menu.link.selector);

    const [, [pointer]] = menu.log.find(([name]) => name === 'performActions');
    assert.deepEqual(plain(pointer.actions), [{ type: 'pointerMove', duration: 0, x: 370, y: 172 }]);
    // Scrolling would move the menu from under the mouse and close it.
    assert.ok(!names(menu.log).includes('scrollIntoView'));
});

test('a link that shows by itself within a second gets no mouse moved', async () => {
    const menu = fakeMenuPage({ showsAt: 500 });
    const { steps } = loadStepsWithPage(menu.globals);
    await steps['I scroll until I can see the element with xpath {string}'].call({ driver: menu.driver }, menu.link.selector);
    assert.deepEqual(names(menu.log), ['scrollIntoView']);
});

test('a link hidden where no menu entry opens it is tried once with the mouse, then fails clearly', async () => {
    const menu = fakeMenuPage({ point: null });
    const { steps } = loadStepsWithPage(menu.globals);
    await assert.rejects(
        steps['I click on tag with xpath {string}'].call({ driver: menu.driver }, menu.link.selector),
        /1 element\(s\) found for xpath .*, but none visible/,
    );
    assert.ok(!names(menu.log).includes('performActions'));
});

test('the scroll step centers the element (not top-aligned under a sticky header)', async () => {
    const log = [];
    const steps = loadSteps();
    await steps['I scroll until I can see the element with xpath {string}'].call({ driver: makeDriver(log) }, '//a');

    assert.deepEqual(names(log), ['waitUntil', 'scrollIntoView']);
    assert.deepEqual(plain(log[1][1]), { block: 'center', inline: 'center' });
});

test('waits use an explicit timeout instead of the framework default', async () => {
    const log = [];
    const steps = loadSteps();
    await steps['I click on tag with xpath {string}'].call({ driver: makeDriver(log) }, '//a');

    const [, waitOptions] = log.find(entry => entry[0] === 'waitUntil');
    assert.ok(waitOptions.timeout > 5000, `timeout was ${waitOptions.timeout}`);
});

test('typing into a field waits for it, focuses it, clears it, then types', async () => {
    const log = [];
    const steps = loadSteps();
    await steps['I type {string} into field with xpath {string}'].call({ driver: makeDriver(log, { renderAfterCalls: 2 }) }, 'hello', '//input');

    assert.deepEqual(names(log), ['waitUntil', 'waitUntil', 'execute', 'execute', 'click', 'execute', 'clearValue', 'keys']);
});

test('typing into a rich text editor first selects and deletes what it holds, which clearValue cannot', async () => {
    // An editor has no value: replaying a second recorded text appended it to the first.
    const selected = [];
    const { steps } = loadStepsWithPage({ getSelection: () => ({ selectAllChildren: (node) => selected.push(node) }) });
    const log = [];
    const driver = makeDriver(log);
    const editor = await driver.$('//editor');
    editor.isContentEditable = true;
    await steps['I type {string} into field with xpath {string}'].call({ driver }, 'Hello @ana, look at this', '//editor');

    assert.deepEqual(log.filter(entry => ['clearValue', 'keys'].includes(entry[0])), [['keys', 'Backspace'], ['keys', 'Hello @ana, look at this']]);
    assert.deepEqual(selected, [editor]);
});

// What feature_writer.py writes for a value (escape_gherkin_string), read back
// through Cucumber's own {string}, as Kraken does.
let cucumberExpressions = null;
try { cucumberExpressions = require('../node_modules/@cucumber/cucumber-expressions'); } catch { /* testing/ not installed */ }

test('text written on several lines, with backslashes or quotes, is typed as it was recorded', { skip: !cucumberExpressions && 'needs npm install in testing/' }, async () => {
    const { CucumberExpression, ParameterTypeRegistry } = cucumberExpressions;
    const pattern = 'I type {string} into field with xpath {string}';
    const expression = new CucumberExpression(pattern, new ParameterTypeRegistry());
    for (const [value, written] of [
        ['uno\ndos', 'uno\\ndos'],
        ['C:\\Users\\ana', 'C:\\\\Users\\\\ana'],
        ['dijo "hola"', 'dijo \\"hola\\"'],
        ['\\n sin salto', '\\\\n sin salto'],
        ['barra y comilla \\"', 'barra y comilla \\\\\\"'],
    ]) {
        const args = expression.match(`I type "${written}" into field with xpath "//textarea"`).map(arg => arg.getValue(null));
        const log = [];
        await loadSteps()[pattern].call({ driver: makeDriver(log) }, ...args);
        assert.deepEqual(log.find(entry => entry[0] === 'keys'), ['keys', value], written);
    }
});

test('the old id and href steps find ids and addresses with characters CSS treats specially', async () => {
    for (const [pattern, arg, selector] of [
        ['I click on tag with id {string}', 'skip-button:2', '[id="skip-button:2"]'],
        ['I click on tag with id {string}', '2024-menu', '[id="2024-menu"]'],
        ['I click on tag with href {string}', '/buscar?q="a b"', 'a[href="/buscar?q=\\"a b\\""]'],
    ]) {
        const driver = makeDriver([]);
        const lookUp = driver.$;
        const selectors = [];
        driver.$ = (s) => { selectors.push(s); return lookUp(s); };
        await loadSteps()[pattern].call({ driver }, arg);
        assert.deepEqual(selectors, [selector], arg);
    }
});

test('a transparent element (opacity 0) that takes up space is ready to be clicked', async () => {
    // A carousel's arrow before the mouse is over it, an open accordion's "+":
    // WebdriverIO's isDisplayed() calls these hidden and waited for them forever.
    const log = [];
    await loadSteps()['I click on tag with xpath {string}'].call({ driver: makeDriver(log) }, '//*[@id="carousel"]/div[8]/span[1]');
    assert.deepEqual(names(log), ['waitUntil', 'waitUntil', 'execute', 'execute', 'click']);
});

test('an element with no size (display: none) or visibility: hidden is waited for, then fails clearly', async () => {
    for (const hidden of [{ size: { width: 0, height: 0 } }, { visibility: 'hidden' }]) {
        const log = [];
        await assert.rejects(
            loadSteps()['I click on tag with xpath {string}'].call({ driver: makeDriver(log, hidden) }, '//a'),
            /1 element\(s\) found for xpath \/\/a, but none visible after 15000ms/,
        );
        assert.ok(!names(log).includes('click'));
    }
});

test('shadow selector steps look the element up through shadow roots, and wait for it', async () => {
    const steps = loadSteps();
    for (const [pattern, action] of [
        ['I scroll until I can see the element with shadow selector {string}', ['scrollIntoView']],
        // A click first waits until its element can take it: one wait, two looks at the page.
        ['I click on tag with shadow selector {string}', ['waitUntil', 'execute', 'execute', 'click']],
    ]) {
        const log = [];
        const driver = makeDriver(log);
        const lookup = driver.$;
        driver.$ = (selector) => { log.push(['$', selector]); return lookup(selector); };

        await steps[pattern].call({ driver }, 'button[data-testid="uc-accept-all-button"]');
        assert.deepEqual(log[0], ['$', '>>>button[data-testid="uc-accept-all-button"]'], pattern);
        assert.deepEqual(names(log).slice(1), ['waitForExist', 'waitUntil', ...action], pattern);
    }
});

/**
 * A browser window on a Retina screen: bars 87 px tall above the page, and
 * at most maxHeight tall. Commands sent over the DevTools protocol go to `sent`.
 */
function fakeWindow({ maxHeight = 2000 } = {}) {
    const win = { outerWidth: 1200, outerHeight: 790, bars: 87, devicePixelRatio: 2, sent: [] };
    const session = {
        send: async (method, params) => {
            win.sent.push([method, params]);
            if (method === 'Browser.getWindowForTarget') return { windowId: 7 };
            if (method === 'Browser.setWindowBounds') {
                win.outerWidth = params.bounds.width;
                win.outerHeight = Math.min(params.bounds.height, maxHeight);
            }
            return {};
        },
    };
    const page = { target: () => ({ createCDPSession: async () => session }) };
    const driver = {
        getPuppeteer: async () => ({ pages: async () => [page] }),
        execute: async (fn) => fn(),
        pause: async () => {},
    };
    const globals = {
        get innerWidth() { return win.outerWidth; },
        get innerHeight() { return win.outerHeight - win.bars; },
        get outerWidth() { return win.outerWidth; },
        get outerHeight() { return win.outerHeight; },
        get devicePixelRatio() { return win.devicePixelRatio; },
    };
    return { win, driver, globals };
}

test('the viewport step resizes the window so the page is exactly the recorded size', async () => {
    const { win, driver, globals } = fakeWindow();
    const { steps } = loadStepsWithPage(globals);
    await steps['I set the viewport to {int}x{int}'].call({ driver }, 1280, 703);

    assert.equal(globals.innerWidth, 1280);
    assert.equal(globals.innerHeight, 703);
    assert.deepEqual(plain(win.sent.find(([method]) => method === 'Browser.setWindowBounds')),
        ['Browser.setWindowBounds', { windowId: 7, bounds: { width: 1280, height: 790 } }]);
    // Not emulated: the page keeps the screen's own pixel density.
    assert.ok(!win.sent.some(([method]) => method === 'Emulation.setDeviceMetricsOverride'));
});

test('the viewport step acts on the tab the replay is in, not always the first one', async () => {
    // hooks.js follows the driver into a tab a link opened (world.currentPage).
    const { win, driver, globals } = fakeWindow();
    const firstTab = [];
    driver.getPuppeteer = async () => ({
        pages: async () => [{ target: () => ({ createCDPSession: async () => ({ send: async (method) => { firstTab.push(method); return {}; } }) }) }],
    });
    const newTab = { target: () => ({ createCDPSession: async () => ({ send: (method, params) => (win.sent.push([method, params]), method === 'Browser.getWindowForTarget' ? { windowId: 7 } : {}) }) }) };
    const { steps } = loadStepsWithPage(globals);
    await steps['I set the viewport to {int}x{int}'].call({ driver, currentPage: () => newTab }, 1280, 703);

    assert.deepEqual(firstTab, []);
    assert.ok(win.sent.some(([method]) => method === 'Browser.getWindowForTarget'));
});

test('if the screen cannot fit the window, the page size is emulated at the screen\'s density', async () => {
    const { win, driver, globals } = fakeWindow({ maxHeight: 600 });
    const { steps } = loadStepsWithPage(globals);
    await steps['I set the viewport to {int}x{int}'].call({ driver }, 1280, 703);

    assert.deepEqual(plain(win.sent.at(-1)),
        ['Emulation.setDeviceMetricsOverride', { width: 1280, height: 703, deviceScaleFactor: 2, mobile: false }]);
});

/** A driver with `count` tabs open, the replay in tab `current`, closing and switching like DevTools. */
function fakeTabs(count, current) {
    const log = [];
    let handles = Array.from({ length: count }, (_, i) => `tab-${i + 1}`);
    let currentHandle = handles[current - 1];
    const driver = {
        getWindowHandles: async () => [...handles],
        getWindowHandle: async () => currentHandle,
        switchToWindow: async (handle) => { log.push(['switch', handle]); currentHandle = handle; },
        // DevTools' closeWindow moves to the last tab left.
        closeWindow: async () => { log.push(['close', currentHandle]); handles = handles.filter(h => h !== currentHandle); currentHandle = handles.at(-1); },
        getPuppeteer: async () => ({ pages: async () => handles.map(handle => ({ handle })) }),
    };
    const world = { driver, followed: null, selectPage(page) { this.followed = page.handle; } };
    return { log, world, current: () => currentHandle };
}

test('the switch step moves the replay, and the navigation steps with it, to that tab', async () => {
    const tabs = fakeTabs(2, 2);
    await loadSteps()['I switch to tab {int}'].call(tabs.world, 1);
    assert.deepEqual(tabs.log, [['switch', 'tab-1']]);
    assert.equal(tabs.world.followed, 'tab-1');
});

test('closing the tab the replay is in goes on in the first tab left, as the recording assumes', async () => {
    const tabs = fakeTabs(3, 3);
    await loadSteps()['I close tab {int}'].call(tabs.world, 3);
    assert.equal(tabs.current(), 'tab-1');
    assert.equal(tabs.world.followed, 'tab-1');
});

test('closing another tab leaves the replay in the tab it was in', async () => {
    const tabs = fakeTabs(3, 2);
    await loadSteps()['I close tab {int}'].call(tabs.world, 3);
    assert.deepEqual(tabs.log, [['switch', 'tab-3'], ['close', 'tab-3'], ['switch', 'tab-2']]);
    assert.equal(tabs.world.followed, 'tab-2');
});

test('a tab that is not open fails with a clear message', async () => {
    const tabs = fakeTabs(2, 1);
    await assert.rejects(loadSteps()['I switch to tab {int}'].call(tabs.world, 3), /There is no tab 3: 2 tabs are open/);
});

test('href and id steps wait for their element before clicking', async () => {
    for (const [pattern, arg] of [['I click on tag with href {string}', '/x'], ['I click on tag with id {string}', 'go']]) {
        const log = [];
        await loadSteps()[pattern].call({ driver: makeDriver(log) }, arg);
        assert.deepEqual(names(log), ['waitForExist', 'waitUntil', 'waitUntil', 'execute', 'execute', 'click'], pattern);
    }
});
