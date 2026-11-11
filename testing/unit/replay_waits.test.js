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
