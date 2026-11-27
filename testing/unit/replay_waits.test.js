// Run from the repo root:  node --test testing/unit/*.test.js
//
// How the replay (step.js) waits after a step that moves the page, instead of
// pausing a fixed time: Back and Forward, Enter, and a voice scroll.
const test = require('node:test');
const assert = require('node:assert/strict');
const { plain, loadSteps, loadStepsWithPage, makeDriver, names } = require('./support');

test('the back and forward steps wait for the browser to move, and no fixed time after', async () => {
    // hooks.js makes back and forward wait for the document to load.
    const log = [];
    const driver = {
        back: () => new Promise(resolve => setTimeout(() => { log.push('back'); resolve(); }, 5)),
        forward: () => new Promise(resolve => setTimeout(() => { log.push('forward'); resolve(); }, 5)),
        pause: async () => { log.push('pause'); },
    };
    const steps = loadSteps();
    await steps['I go back'].call({ driver });
    await steps['I go forward'].call({ driver });
    assert.deepEqual(log, ['back', 'forward']);
});

/** The steps run in a page whose `document` the test can replace, as a navigation does. */
function loadStepsInReplaceablePage(href) {
    const page = { document: {}, location: { href } };
    const { steps } = loadStepsWithPage({ get document() { return page.document; }, location: page.location });
    return { steps, page };
}

/** Driver commands logged after Enter was pressed. */
const afterEnter = (log) => names(log).slice(names(log).indexOf('keys') + 1);

test('Enter that loads another page is waited for, so the next step looks in the new one', async () => {
    const log = [];
    const { steps, page } = loadStepsInReplaceablePage('https://example.com/search');
    const driver = makeDriver(log);
    const execute = driver.execute;
    let pressed = false;
    let looks = 0;
    driver.keys = async (key) => { log.push(['keys', key]); pressed = true; };
    driver.execute = async (fn, ...args) => {
        if (pressed && ++looks <= 2) throw new Error('Execution context was destroyed');   // being replaced
        if (looks === 3) page.document = {};                                                  // the new page
        return execute(fn, ...args);
    };

    await steps['I hit enter'].call({ driver });

    assert.equal(looks, 3);
    assert.equal(log.find(entry => entry[0] === 'keys')[1], 'Enter');
    assert.equal(log.find(entry => entry[0] === 'waitUntil')[1].timeout, 1500);
    assert.equal(names(log).includes('pause'), false);
});

test('Enter in a single-page app that only changes the address is waited for too', async () => {
    const log = [];
    const { steps, page } = loadStepsInReplaceablePage('https://example.com/#/search');
    const driver = makeDriver(log);
    driver.keys = async () => { log.push(['keys']); page.location.href = 'https://example.com/#/results'; };

    await steps['I hit enter'].call({ driver });
    assert.deepEqual(afterEnter(log), ['waitUntil', 'execute']);   // found changed at the first look
});

test('an Enter that does not navigate goes on once the wait is over', async () => {
    const log = [];
    const { steps } = loadStepsInReplaceablePage('https://example.com/form');
    await steps['I hit enter'].call({ driver: makeDriver(log) });   // the fake wait gives up after 50 looks

    assert.equal(log.find(entry => entry[0] === 'waitUntil')[1].timeout, 1500);
    assert.equal(afterEnter(log).filter(name => name === 'execute').length, 50);
    assert.equal(names(log).includes('pause'), false);
});

test('the voice scroll steps really scroll the page, down and up', async () => {
    const log = [];
    const { steps, page } = loadStepsWithPage();
    await steps['I scroll down'].call({ driver: makeDriver(log) });
    await steps['I scroll up'].call({ driver: makeDriver(log) });

    assert.deepEqual(plain(page.calls), [['window.scrollBy', 0, 400], ['window.scrollBy', 0, -400]]);
    assert.equal(names(log).includes('pause'), false);
});

test('a voice scroll waits for the page to stop moving, not a fixed time', async () => {
    const log = [];
    const { steps, page } = loadStepsWithPage();
    const positions = [120, 260, 400, 400];
    let looks = 0;
    Object.defineProperty(page, 'scrollY', { get: () => positions[Math.min(looks++, positions.length - 1)] });

    await steps['I scroll down'].call({ driver: makeDriver(log) });

    assert.equal(looks, 4);   // two looks in a row found it in the same place
    assert.equal(log.find(entry => entry[0] === 'waitUntil')[1].timeout, 1000);
    assert.equal(names(log).includes('pause'), false);
});

test('a page that keeps scrolling is waited for only up to the limit', async () => {
    const { steps, page } = loadStepsWithPage();
    let y = 0;
    Object.defineProperty(page, 'scrollY', { get: () => (y += 10) });
    await steps['I scroll up'].call({ driver: makeDriver([]) });   // the fake wait gives up after 50 looks
    assert.equal(y, 500);
});

/** A driver whose page is at each of `addresses` in turn, one per look. */
function driverAt(...addresses) {
    const driver = makeDriver([]);
    let looks = 0;
    driver.getUrl = async () => addresses[Math.min(looks++, addresses.length - 1)];
    return driver;
}

test('the address check waits for the page to get there, as one that is still loading', async () => {
    const check = loadSteps()['the page address is {string}'];
    await check.call({ driver: driverAt('https://site.test/form', 'https://site.test/form', 'https://site.test/sent') }, 'https://site.test/sent');
});

test('the address check ignores tracking parameters, and nothing else', async () => {
    const check = loadSteps()['the page address is {string}'];
    await check.call({ driver: driverAt('https://site.test/p?utm_source=mail&q=1&fbclid=x') }, 'https://site.test/p?q=1&gclid=y');
    await assert.rejects(check.call({ driver: driverAt('https://site.test/p?q=2') }, 'https://site.test/p?q=1'),
        /The page is at https:\/\/site\.test\/p\?q=2, not at https:\/\/site\.test\/p\?q=1 as when it was recorded/);
    await assert.rejects(check.call({ driver: driverAt('https://site.test/left') }, 'https://site.test/right'), /not at/);
});

test('the address check takes the same query encoded another way, and a tracking parameter added in the replay', async () => {
    // Removing the tracking parameter re-encoded the query (a space as +), and the same page failed the check.
    const check = loadSteps()['the page address is {string}'];
    await check.call({ driver: driverAt('https://site.test/search?q=civil%20engineering&utm_source=mail') }, 'https://site.test/search?q=civil%20engineering');
    await check.call({ driver: driverAt('https://site.test/search?q=civil+engineering') }, 'https://site.test/search?q=civil%20engineering');
});

test('a value the recording hid (a sign-in code, a token) can be any, but the parameter has to be there', async () => {
    const check = loadSteps()['the page address is {string}'];
    await check.call({ driver: driverAt('https://site.test/callback?code=NEW&state=other&lang=es') }, 'https://site.test/callback?code=*&state=*&lang=es');
    await check.call({ driver: driverAt('https://site.test/app#access_token=NEW&token_type=Bearer') }, 'https://site.test/app#access_token=*&token_type=Bearer');
    await assert.rejects(check.call({ driver: driverAt('https://site.test/callback?lang=es') }, 'https://site.test/callback?code=*&lang=es'), /not at/);
    await assert.rejects(check.call({ driver: driverAt('https://site.test/callback?code=1&lang=en') }, 'https://site.test/callback?code=*&lang=es'), /not at/);
    await assert.rejects(check.call({ driver: driverAt('https://site.test/p#b') }, 'https://site.test/p#a'), /not at/);
});

test('Escape is pressed in the page, and a reload goes through the driver hooks.js makes wait for the document', async () => {
    const log = [];
    const driver = makeDriver(log);
    driver.refresh = async () => { log.push(['refresh']); };
    const steps = loadSteps();
    await steps['I press escape'].call({ driver });
    await steps['I reload the page'].call({ driver });
    assert.deepEqual(log, [['keys', 'Escape'], ['refresh']]);
});

// ------------------------------------------------------ a click that can land

const cover = { localName: 'div', id: 'cover', className: 'overlay', textContent: ' Loading... ' };
const click = (driver) => loadSteps()['I click on tag with xpath {string}'].call({ driver }, '//button[normalize-space()="Continue"]');

test('a click waits for a cover over its element to go, then clicks', async () => {
    // A click sent under the cover landed on it: nothing happened, and the step passed.
    const log = [];
    await click(makeDriver(log, { covering: (look) => (look <= 3 ? cover : null) }));
    // 3 looks covered; on the 4th it is free, in the same place as on the 3rd.
    assert.equal(names(log).filter(name => name === 'execute').length, 4);
    assert.equal(names(log).at(-1), 'click');
});

test('a click whose element stays covered fails saying what covers it, and does not click', async () => {
    const log = [];
    const driver = makeDriver(log, { covering: cover });
    driver.$$ = async () => [Object.assign(await driver.$(), { selector: '//button[normalize-space()="Continue"]' })];
    await assert.rejects(click(driver),
        /Could not click \/\/button\[normalize-space\(\)="Continue"\]: it is under <div id="cover" class="overlay"> "Loading\.\.\." \(waited 10 s\)/);
    assert.equal(names(log).includes('click'), false);
});

test('a click waits for a disabled button to be enabled', async () => {
    const log = [];
    let element;
    const driver = makeDriver(log, { covering: (look) => { element.disabled = look < 4; return null; } });
    element = await driver.$();
    await click(driver);
    assert.equal(names(log).at(-1), 'click');

    let stuck;
    const neverEnabled = makeDriver([], { covering: () => { stuck.disabled = true; return null; } });
    stuck = await neverEnabled.$();
    await assert.rejects(click(neverEnabled), /it is disabled/);
});

test('a click waits for its element to stop moving (sliding in)', async () => {
    const log = [];
    const driver = makeDriver(log);
    const element = await driver.$();
    let left = 0;
    element.getBoundingClientRect = () => ({ left: Math.min(left += 50, 200), top: 10, width: 40, height: 40 });
    await click(driver);
    assert.equal(names(log).at(-1), 'click');
    // One that never stops is clicked after STILL_LOOKS looks (the endless-animation test below).
});

test("a field's own label over it takes the click for it: a floating label on an empty field", async () => {
    const log = [];
    let field;
    const driver = makeDriver(log, { covering: () => ({ localName: 'label', textContent: 'Email', control: field }) });
    field = await driver.$();
    await loadSteps()['I type {string} into field with xpath {string}'].call({ driver }, 'ana@example.com', '//input[@name="email"]');
    assert.deepEqual(log.find(entry => entry[0] === 'keys'), ['keys', 'ana@example.com']);

    // Another label is no help.
    await assert.rejects(click(makeDriver([], { covering: () => ({ localName: 'label', textContent: 'Other', control: {} }) })), /it is under <label> "Other"/);
});

test('an element that never stops moving (an endless animation) is clicked once it has had time to settle, if nothing covers it', async () => {
    // A "pulsing" button: it never holds still, but a click at its middle lands on it.
    const log = [];
    const driver = makeDriver(log);
    const element = await driver.$();
    let size = 40;
    element.getBoundingClientRect = () => ({ left: 10, top: 10, width: size += 1, height: 40 });
    await click(driver);
    assert.equal(names(log).at(-1), 'click');
});

test('a button inside a disabled group (fieldset disabled) is waited for, though it says nothing itself', async () => {
    let element;
    const driver = makeDriver([], { covering: () => null });
    element = await driver.$();
    element.matches = (selector) => selector === ':disabled';
    await assert.rejects(click(driver), /it is disabled/);
});

test("what is under the click point may be inside the element, or inside a shadow root it holds", async () => {
    const log = [];
    let element;
    const driver = makeDriver(log, { covering: () => ({ localName: 'span', parentNode: element }) });   // the text of a button
    element = await driver.$();
    await click(driver);
    assert.equal(names(log).at(-1), 'click');

    // A cookie banner's button: the page only says the banner's host is there.
    const target = await makeDriver([]).$();
    const host = { localName: 'cookie-banner', shadowRoot: { elementFromPoint: () => target } };
    const shadowDriver = makeDriver([], { covering: () => host });
    shadowDriver.$ = async () => target;
    await loadSteps()['I click on tag with shadow selector {string}'].call({ driver: shadowDriver }, 'button[data-testid="accept"]');
});

// ------------------------------------------------------------ double click

/** A tab whose mouse logs its clicks. */
function tabWithMouse(log) {
    return { mouse: { click: async (x, y, options) => { log.push(['mouse.click', x, y, options.clickCount]); } } };
}

test("a double click is made as a person makes one: a click, then a second the browser counts as the second", async () => {
    // WebdriverIO's doubleClick() left the first click out.
    const log = [];
    const tab = tabWithMouse(log);
    await loadSteps()['I double click on {word} {string} with xpath {string}'].call(
        { driver: makeDriver(log), currentPage: () => tab }, 'element', 'Report.pdf', '//li');
    assert.deepEqual(log.filter(entry => entry[0] === 'mouse.click'), [['mouse.click', 20, 20, 1], ['mouse.click', 20, 20, 2]]);
    assert.equal(names(log).includes('click'), false);
});

test('a double click waits, like a click, until its element can take it, and at its recorded point', async () => {
    const log = [];
    const tab = tabWithMouse(log);
    await loadSteps()['I double click on tag with xpath {string} at {int},{int} from its center'].call(
        { driver: makeDriver(log, { covering: (look) => (look <= 2 ? cover : null), size: { width: 200, height: 100 },
            box: { left: 0, top: 0, width: 200, height: 100 } }), currentPage: () => tab }, '//p', -40, 10);
    assert.deepEqual(log.filter(entry => entry[0] === 'mouse.click'), [['mouse.click', 60, 60, 1], ['mouse.click', 60, 60, 2]]);
    await assert.rejects(loadSteps()['I double click on tag with xpath {string}'].call(
        { driver: makeDriver([], { covering: cover }), currentPage: () => tabWithMouse([]) }, '//li'), /it is under <div id="cover"/);
});

// ------------------------------------------------- steps that name their element

test('a step that names its element says it when it fails: not found, or not clickable', async () => {
    const steps = loadSteps();
    const nowhere = makeDriver([], { renderAfterCalls: 1000 });
    await assert.rejects(steps['I click on {word} {string} with xpath {string}'].call({ driver: nowhere }, 'link', 'Second page', '//a[@href="/2"]'),
        /No link "Second page" found for xpath \/\/a\[@href="\/2"\]/);
    await assert.rejects(steps['I type {string} into {word} {string} with xpath {string}'].call({ driver: nowhere }, 'ana', 'field', 'Email', '//input'),
        /No field "Email" found for xpath \/\/input/);

    const covered = makeDriver([], { covering: cover });
    await assert.rejects(steps['I click on {word} {string} with xpath {string}'].call({ driver: covered }, 'button', 'Save', '//button'),
        /Could not click button "Save" \(\/\/fake\): it is under <div id="cover"/);
});

test('a named step acts as the step without the name does', async () => {
    const steps = loadSteps();
    const log = [];
    await steps['I click on {word} {string} with xpath {string}'].call({ driver: makeDriver(log) }, 'link', 'Second page', '//a');
    await steps['I select {string} in {word} {string} with xpath {string}'].call({ driver: makeDriver(log) }, 'Colombia', 'dropdown', 'Country', '//select');
    await steps['I type {string} into {word} {string} with xpath {string}'].call({ driver: makeDriver(log) }, 'ana', 'field', 'Email', '//input');
    assert.deepEqual(log.filter(entry => ['click', 'selectByVisibleText', 'keys'].includes(entry[0])),
        [['click'], ['selectByVisibleText', 'Colombia'], ['click'], ['keys', 'ana']]);
});

test("Cucumber reads a named step's role and name as the recording writes them, quotes included", { skip: !cucumberExpressionsInstalled() && 'needs npm install in testing/' }, () => {
    const { CucumberExpression, ParameterTypeRegistry } = require('../node_modules/@cucumber/cucumber-expressions');
    const named = new CucumberExpression('I click on {word} {string} with xpath {string}', new ParameterTypeRegistry());
    const old = new CucumberExpression('I click on tag with xpath {string}', new ParameterTypeRegistry());
    const args = named.match('I click on button "Say \\"hi\\"" with xpath "//button"').map(arg => arg.getValue(null));
    assert.deepEqual(args, ['button', 'Say "hi"', '//button']);
    assert.equal(named.match('I click on tag with xpath "//a"'), null);   // the old step is still the old one
    assert.ok(old.match('I click on tag with xpath "//a"'));
});

function cucumberExpressionsInstalled() {
    try {
        require.resolve('../node_modules/@cucumber/cucumber-expressions');
        return true;
    } catch {
        return false;
    }
}

// ------------------------------------------------- Kraken's screenshot after each step

/** hooks.js's own functions, with Cucumber and Kraken stubbed: its Before and After are only registered. */
function loadHooks() {
    const vm = require('node:vm');
    const { read } = require('./support');
    const sandbox = {
        require: (name) => (name.startsWith('node:') ? require(name) : { Before() {}, After() {}, WebClient: class {} }),
        setTimeout, clearTimeout, Promise, Error, Buffer,
    };
    vm.createContext(sandbox);
    vm.runInContext(read('testing', 'features', 'web', 'support', 'hooks.js'), sandbox);
    return sandbox;
}

/**
 * A tab whose DevTools connections answer a screenshot as `answers` says, one
 * entry per connection: true answers, false never does. `log` gets what was sent.
 */
function tabAnswering(answers, log) {
    let opened = 0;
    return {
        target: () => ({
            _targetId: 'TAB1',
            createCDPSession: async () => {
                const connection = ++opened;
                return {
                    send: (method, params) => {
                        log.push(`${connection} ${method}${params && params.targetId ? ` ${params.targetId}` : ''}`);
                        if (method !== 'Page.captureScreenshot') return Promise.resolve({});
                        return answers[connection - 1] ? Promise.resolve({ data: Buffer.from('png').toString('base64') }) : new Promise(() => {});
                    },
                    detach: async () => { log.push(`${connection} detach`); },
                };
            },
        }),
    };
}

test('a screenshot the browser does not answer, as after a form sent by POST, is asked again over a new connection', async () => {
    const { captureScreenshot } = loadHooks();
    const log = [];
    const shot = await captureScreenshot(tabAnswering([false, true], log), 50);
    assert.equal(String(shot), 'png');
    assert.deepEqual(log, [
        '1 Target.activateTarget TAB1', '1 Page.captureScreenshot', '1 detach',
        '2 Target.activateTarget TAB1', '2 Page.captureScreenshot', '2 detach',
    ]);
});

test('a screenshot answered at once takes one connection; one never answered fails, which Kraken skips', async () => {
    const { captureScreenshot } = loadHooks();
    const log = [];
    await captureScreenshot(tabAnswering([true], log), 50);
    assert.deepEqual(log, ['1 Target.activateTarget TAB1', '1 Page.captureScreenshot', '1 detach']);
    await assert.rejects(captureScreenshot(tabAnswering([false, false], []), 20), /did not answer a screenshot/);
});

test('every screenshot after one that was never answered is still taken', async () => {
    // puppeteer's page.screenshot() takes them one at a time: one never
    // answered held every later one, so a replay lost them all after a POST.
    const { captureScreenshot } = loadHooks();
    const page = tabAnswering([false, true, true, true], []);
    await captureScreenshot(page, 30);
    for (let step = 0; step < 2; step++) assert.equal(String(await captureScreenshot(page, 30)), 'png');
});
