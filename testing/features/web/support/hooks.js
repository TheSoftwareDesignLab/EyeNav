const fs = require('node:fs');
const path = require('node:path');
const { After, Before } = require('@cucumber/cucumber');
const { WebClient } = require('kraken-node');
const environment = require('../../../../environment/launch');

// Under the 30 s each step gets (support.js), so a page that never becomes
// ready fails with the browser's own "Navigation timeout" message.
const NAVIGATION_TIMEOUT_MS = 25 * 1000;

/**
 * Gives a tab the environment's settings: Playwright applies its locale,
 * timezoneId and color scheme options to every page of the recording
 * browser; here they go to each tab Kraken drives, over the DevTools
 * protocol.
 * @param {import('puppeteer-core').Page} page
 * @param {ReturnType<typeof environment.loadEnvironmentConfig>} config
 */
async function applyPageSettings(page, config) {
    const session = await page.target().createCDPSession();
    for (const [method, params] of environment.pageSettingsCommands(config)) {
        await session.send(method, params);
    }
}

/**
 * Gives every tab that opens from now on - a link with target="_blank", a
 * window.open - the environment's settings before it loads anything, the way
 * Playwright does for the recording browser: the browser holds each new tab
 * until it has them (Target.setAutoAttach with waitForDebuggerOnStart).
 * Sent once the tab exists, they would come too late: its page would already
 * have been requested and run with this computer's language, timezone and
 * color scheme.
 * The browser-level DevTools connection does it (puppeteer 13 doesn't
 * report the browser target itself), reached through any tab's session.
 * @param {import('puppeteer-core').Page} anyTab
 * @param {ReturnType<typeof environment.loadEnvironmentConfig>} config
 */
async function settleNewTabs(anyTab, config) {
    const browserSession = (await anyTab.target().createCDPSession()).connection();
    browserSession.on('Target.attachedToTarget', async ({ sessionId, targetInfo, waitingForDebugger }) => {
        const tab = browserSession.session(sessionId);
        if (!tab) return;
        // All sent at once, then the tab let go, as Playwright does: a held
        // tab only answers some commands after it runs, so waiting for each
        // answer first would hold it forever. They are applied in the order
        // sent, so before its page loads.
        const commands = targetInfo.type === 'page' ? environment.pageSettingsCommands(config) : [];
        const sent = commands.map(([method, params]) => tab.send(method, params));
        if (waitingForDebugger) sent.push(tab.send('Runtime.runIfWaitingForDebugger'));
        // A tab that closes before it gets them has nothing left to set.
        await Promise.all(sent.map(answer => answer.catch(() => {})));
    });
    await browserSession.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
}

/**
 * Follows the tab the driver acts on, by the same rule WebdriverIO's DevTools
 * driver follows it (devtools/build/devtoolsdriver.js, as patched): a tab
 * that opens becomes the current one, and when the current one closes, the
 * first tab left does. The tab steps (step.js) say when they switch.
 * Without this, going back, going forward or opening a page after a link
 * opened a new tab would act on the first tab.
 * @returns {Promise<{current: () => import('puppeteer-core').Page, select: (page) => void}>}
 */
async function followTabs(browser) {
    let [current] = await browser.pages();
    browser.on('targetcreated', async (target) => {
        const page = await target.page();
        if (page) current = page;
    });
    browser.on('targetdestroyed', async (target) => {
        if (target.type() !== 'page' || !current.isClosed()) return;
        const [first] = await browser.pages();
        if (first) current = first;
    });
    return { current: () => current, select: (page) => { current = page; } };
}

// A screenshot takes well under a second; one that takes longer than this
// isn't coming.
const SCREENSHOT_TIMEOUT_MS = 5000;

/**
 * The visible part of `page` as a PNG, the way WebdriverIO's DevTools driver
 * takes it (takeScreenshot), but asked over a DevTools connection of its own
 * each time instead of through puppeteer's page.screenshot().
 * Kraken takes a screenshot after every step (AfterStep in kraken-node), and
 * Chromium never answers one asked for while a form sent by POST is
 * replacing the page: every time with the back/forward cache off, as the
 * replay runs (replayCapabilities), now and then even with it on. The step
 * then failed at Cucumber's 30 s although it had done its part - a login, a
 * contact form. Puppeteer takes screenshots one at a time, so that one would
 * also hold every later screenshot of the replay. Asked again over a new
 * connection, the new page answers. A screenshot that fails twice is left
 * out of the report: Kraken goes on without it.
 * @param {import('puppeteer-core').Page} page
 * @param {number} [timeoutMs]
 * @returns {Promise<Buffer>}
 */
async function captureScreenshot(page, timeoutMs = SCREENSHOT_TIMEOUT_MS) {
    for (let attempt = 1; attempt <= 2; attempt++) {
        const session = await page.target().createCDPSession();
        let timer;
        try {
            const timedOut = new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs, null); });
            // As puppeteer asks for it: the tab brought to the front first (a
            // tab in the background has nothing drawn to capture). An answer
            // that never comes is rejected when the connection is closed
            // below: nothing is waiting for it by then.
            const asked = session.send('Target.activateTarget', { targetId: page.target()._targetId })
                .then(() => session.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true }))
                .catch(() => null);
            const shot = await Promise.race([asked, timedOut]);
            if (shot) return Buffer.from(shot.data, 'base64');
        } finally {
            clearTimeout(timer);
            session.detach().catch(() => {});
        }
    }
    throw new Error(`The browser did not answer a screenshot in ${(2 * timeoutMs) / 1000} s`);
}

/**
 * WebdriverIO's saveScreenshot (a .png file, its folder already there),
 * taken with captureScreenshot from the tab the replay is in.
 * @param {() => import('puppeteer-core').Page} currentPage
 * @param {string} filepath
 */
async function saveScreenshot(currentPage, filepath) {
    if (typeof filepath !== 'string' || !filepath.endsWith('.png')) {
        throw new Error('saveScreenshot expects a filepath of type string and ".png" file ending');
    }
    const screenshot = await captureScreenshot(currentPage());
    fs.writeFileSync(path.resolve(filepath), screenshot);
    return screenshot;
}

// Replays in the same browser, language, timezone and color scheme the clean
// recording environment records in (environment/environment.json), so a
// recording and its replay see the same page.
Before(async function() {
    const config = environment.loadEnvironmentConfig();
    this.deviceClient = new WebClient('chrome', environment.replayCapabilities(config), this.userId);
    this.driver = await this.deviceClient.startKrakenForUserId(this.userId);
    const browser = await this.driver.getPuppeteer();
    const [firstTab] = await browser.pages();
    await applyPageSettings(firstTab, config);
    await settleNewTabs(firstTab, config);
    const tabs = await followTabs(browser);
    this.currentPage = tabs.current;
    this.selectPage = tabs.select;

    // Kraken's "I navigate to page" (driver.url), and the back, forward and
    // reload steps otherwise wait for every resource of the page to finish loading - ads,
    // analytics, videos - and one slow resource would make the step time out
    // on a page that is long usable. They wait for the document itself instead,
    // as the recording environment opens its page; each step after them waits
    // for the element it needs.
    const ready = { waitUntil: 'domcontentloaded', timeout: NAVIGATION_TIMEOUT_MS };
    this.driver.overwriteCommand('url', async (_url, address) => { await this.currentPage().goto(address, ready); });
    this.driver.overwriteCommand('back', async () => { await this.currentPage().goBack(ready); });
    this.driver.overwriteCommand('forward', async () => { await this.currentPage().goForward(ready); });
    this.driver.overwriteCommand('refresh', async () => { await this.currentPage().reload(ready); });
    this.driver.overwriteCommand('saveScreenshot', (_saveScreenshot, filepath) => saveScreenshot(this.currentPage, filepath));

    // Every command also waits for a page that is still loading after a click
    // (see patches/devtools+7.40.0.patch: until its document is ready). Bounded
    // like the navigations above instead of WebdriverIO's 5 minutes, so a page
    // that never gets there fails its step - and the browser still closes.
    await this.driver.setTimeout({ pageLoad: NAVIGATION_TIMEOUT_MS });
});

After(async function() {
    await this.deviceClient.stopKrakenForUserId(this.userId);
});
