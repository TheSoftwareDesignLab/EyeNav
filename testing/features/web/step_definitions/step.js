const { Given, When, Then } = require('@cucumber/cucumber');

// How long a step waits for its target to exist and be visible. Explicit
// instead of WebdriverIO's default (5 s), which is short for the very case
// these waits exist for: a component filled in by a slow request.
const ELEMENT_WAIT_TIMEOUT_MS = 15000;

/**
 * Whether an element is visible the way Playwright defines it: it takes up
 * space on the page and isn't visibility: hidden (display: none leaves it no
 * size). Unlike WebdriverIO's isDisplayed(), a transparent element
 * (opacity: 0) counts, because it still takes clicks and the recorded click
 * landed on it: a carousel's arrows before the mouse is over the carousel,
 * an accordion's "+" once its item is open, the real input under a styled
 * checkbox. Element commands, so WebdriverIO re-finds an element the page
 * re-rendered in the meantime; one the page removed in the meantime is not
 * visible. extension/locator.js has the same check for the recording side.
 * @param {WebdriverIO.Element} element
 */
async function isRendered(element) {
    try {
        const { width, height } = await element.getSize();
        if (!(width > 0 && height > 0)) return false;
        return (await element.getCSSProperty('visibility')).value === 'visible';
    } catch (error) {
        return false;
    }
}

const XPATH_WAIT_TIMED_OUT = 'xpath wait timed out';

/**
 * The element an xpath from getXPath() (extension/locator.js) refers to: its
 * first visible match (isRendered), waiting up to ELEMENT_WAIT_TIMEOUT_MS for
 * one - an element a slow request fills in isn't there yet. Matches the page
 * keeps hidden are skipped, the same way getXPath ignores them when it checks
 * that a locator is unique: many sites repeat a link in a copy that only
 * shows on a phone, and that copy can come first.
 * @param {WebdriverIO.Browser} driver
 * @param {string} xpath
 */
async function resolveXpathElement(driver, xpath) {
    let found = null;
    let matched = 0;
    try {
        await driver.waitUntil(async () => {
            const elements = await driver.$$(xpath);
            matched = elements.length;
            for (const element of elements) {
                if (await isRendered(element)) {
                    found = element;
                    return true;
                }
            }
            return false;
        }, { timeout: ELEMENT_WAIT_TIMEOUT_MS, timeoutMsg: XPATH_WAIT_TIMED_OUT });
    } catch (error) {
        if (error.message !== XPATH_WAIT_TIMED_OUT) throw error;
        throw new Error(matched === 0
            ? `No element found for xpath ${xpath} after ${ELEMENT_WAIT_TIMEOUT_MS}ms`
            : `${matched} element(s) found for xpath ${xpath}, but none visible after ${ELEMENT_WAIT_TIMEOUT_MS}ms`);
    }
    return found;
}

/**
 * Waits for an element to actually exist and be visible before a step acts
 * on it, instead of assuming it's already rendered the instant replay
 * reaches that step - a component that loads asynchronously (an XHR-backed
 * list, a modal) may not be there yet even though it was there by the time
 * the original recording session clicked it.
 * @param {WebdriverIO.Element} element
 */
async function waitUntilReady(element) {
    await element.waitForExist({ timeout: ELEMENT_WAIT_TIMEOUT_MS });
    return element.waitUntil(() => isRendered(element), {
        timeout: ELEMENT_WAIT_TIMEOUT_MS,
        timeoutMsg: `element (${element.selector}) still not visible after ${ELEMENT_WAIT_TIMEOUT_MS}ms`,
    });
}

/**
 * Resolves a selector for an element inside a shadow root (a cookie banner,
 * a web component), recorded by getShadowSelector in extension/locator.js.
 * WebdriverIO's ">>>" prefix looks it up through every open shadow root,
 * which neither XPath nor a plain CSS selector can reach into. Waits for it
 * like every other step does.
 * @param {WebdriverIO.Browser} driver
 * @param {string} selector
 */
async function resolveShadowElement(driver, selector) {
    const element = await driver.$(`>>>${selector}`);
    await waitUntilReady(element);
    return element;
}

// A click is recorded with one locator, the xpath its scroll step uses too
// (feature_writer.py). Recordings made before that clicked by href or id
// instead; these two steps are kept so they still replay.
Given('I click on tag with href {string}', async function (href) {
    const element = await this.driver.$(`a[href="${href}"]`);
    await waitUntilReady(element);
    return await element.click();
});

Given('I click on tag with id {string}', async function (id) {
    const element = await this.driver.$(`#${id}`);
    await waitUntilReady(element);
    return await element.click();
});


Given('I click on tag with xpath {string}', async function (xpath) {
    const element = await resolveXpathElement(this.driver, xpath);
    return await element.click();
});

/** An offset kept inside an element of `size` pixels, in case it is smaller than when it was recorded. */
function insideElement(offset, size) {
    const limit = Math.max(0, Math.floor(size / 2) - 1);
    return Math.max(-limit, Math.min(limit, offset));
}

/**
 * Clicks `element` where the recording clicked it: x,y pixels from its
 * center. Recorded for a click on something that isn't a control (a banner,
 * a section): its center may hold a link or button the user never clicked.
 * The scroll step before it centers the element, so on an element taller or
 * wider than the window the point can still be off screen; the page is
 * scrolled to it first then. A real mouse click at that point, as WebdriverIO
 * makes for click({ x, y }).
 * @param {WebdriverIO.Browser} driver
 * @param {WebdriverIO.Element} element
 * @param {number} x
 * @param {number} y
 */
async function clickAtOffset(driver, element, x, y) {
    const { width, height } = await element.getSize();
    const offsetX = insideElement(x, width);
    const offsetY = insideElement(y, height);
    await driver.execute((target, dx, dy) => {
        const box = target.getBoundingClientRect();
        const pointX = box.left + box.width / 2 + dx;
        const pointY = box.top + box.height / 2 + dy;
        if (pointX < 0 || pointY < 0 || pointX >= innerWidth || pointY >= innerHeight) {
            window.scrollBy({ left: pointX - innerWidth / 2, top: pointY - innerHeight / 2, behavior: 'instant' });
        }
    }, element, offsetX, offsetY);
    return element.click({ x: offsetX, y: offsetY });
}

Given('I click on tag with xpath {string} at {int},{int} from its center', async function (xpath, x, y) {
    const element = await resolveXpathElement(this.driver, xpath);
    return await clickAtOffset(this.driver, element, x, y);
});

/**
 * Scrolls the target element into view before the click step that follows
 * it tries to act on it - feature_writer.py emits this ahead of every click
 * event that has an xpath, so a target below the fold (or anywhere outside
 * the current viewport) gets scrolled to instead of the click silently
 * acting on whatever happened to be at that screen position.
 */
Given('I scroll until I can see the element with xpath {string}', async function (xpath) {
    const element = await resolveXpathElement(this.driver, xpath);
    // Centered, not wdio's default (aligned to the top edge): a sticky or
    // fixed header would sit on top of a target scrolled to the top, and the
    // click that follows would be intercepted by it.
    return await element.scrollIntoView({ block: 'center', inline: 'center' });
});

Given('I scroll until I can see the element with shadow selector {string}', async function (selector) {
    const element = await resolveShadowElement(this.driver, selector);
    return await element.scrollIntoView({ block: 'center', inline: 'center' });
});

Given('I click on tag with shadow selector {string}', async function (selector) {
    const element = await resolveShadowElement(this.driver, selector);
    return await element.click();
});

Given('I click on tag with shadow selector {string} at {int},{int} from its center', async function (selector, x, y) {
    const element = await resolveShadowElement(this.driver, selector);
    return await clickAtOffset(this.driver, element, x, y);
});

Given('I select {string} in the dropdown with xpath {string}', async function (optionText, xpath) {
    const element = await resolveXpathElement(this.driver, xpath);
    // By visible text, as recorded: it reads the same in the .feature as on the
    // page, and survives an option's value being renumbered.
    return await element.selectByVisibleText(optionText);
});

Given('I scroll the page to {int},{int}', async function (x, y) {
    return await this.driver.execute((left, top) => window.scrollTo(left, top), x, y);
});

Given('I scroll the element with xpath {string} to {int},{int}', async function (xpath, x, y) {
    const element = await resolveXpathElement(this.driver, xpath);
    return await this.driver.execute((el, left, top) => el.scrollTo(left, top), element, x, y);
});

Given('I drag the element with xpath {string} onto the element with xpath {string}', async function (sourceXpath, targetXpath) {
    const source = await resolveXpathElement(this.driver, sourceXpath);
    const target = await resolveXpathElement(this.driver, targetXpath);
    return await source.dragAndDrop(target);
});

Given('I input {string}', async function (text) {
    return await this.driver.keys(text);
});

Given('I type {string} into field with xpath {string}', async function (text, xpath) {
    const element = await resolveXpathElement(this.driver, xpath);
    await element.click();
    // Without this, replaying into a field that already has content
    // (autofill, a default value) appends instead of matching what was
    // actually recorded.
    await element.clearValue();
    return await this.driver.keys(text);
});

/**
 * Makes the page exactly width x height (content.js records innerWidth x
 * innerHeight) by resizing the browser window around it, as the recording
 * browser's window holds its page. WebdriverIO's setWindowSize, over the
 * DevTools protocol Kraken uses, emulates a page of that size inside an
 * unchanged window instead: the page sits in a corner of a bigger window
 * (or is cut off by a smaller one) and renders at a pixel density of 1, not
 * the screen's - not what the recording saw. Only if the screen can't fit
 * the window is the size emulated, at the screen's own density.
 * @param {WebdriverIO.Browser} driver
 * @param {number} width
 * @param {number} height
 * @param {import('puppeteer-core').Page} page the tab the driver acts on
 */
async function setPageSize(driver, width, height, page) {
    const session = await page.target().createCDPSession();
    await session.send('Emulation.clearDeviceMetricsOverride');
    const { windowId } = await session.send('Browser.getWindowForTarget');
    for (let attempt = 0; attempt < 3; attempt++) {
        const size = await driver.execute(() => ({ innerWidth, innerHeight, outerWidth, outerHeight }));
        if (size.innerWidth === width && size.innerHeight === height) return;
        // The window is the page plus the browser's own bars, which the difference measures.
        await session.send('Browser.setWindowBounds', {
            windowId,
            bounds: { width: width + size.outerWidth - size.innerWidth, height: height + size.outerHeight - size.innerHeight },
        });
        await driver.pause(200);
    }
    const deviceScaleFactor = await driver.execute(() => devicePixelRatio);
    await session.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor, mobile: false });
}

/**
 * The tab the driver acts on, as hooks.js follows it into new tabs; the
 * first tab when nothing follows them.
 */
async function currentPage(world) {
    if (world.currentPage) return world.currentPage();
    const [page] = await (await world.driver.getPuppeteer()).pages();
    return page;
}

Given('I set the viewport to {int}x{int}', async function (width, height) {
    return await setPageSize(this.driver, width, height, await currentPage(this));
});

// A voice "scroll" is recorded as a direction only (pyautogui's 10 wheel clicks),
// not a distance, so the replay scrolls a fixed, roughly equivalent amount.
const VOICE_SCROLL_PIXELS = 400;

async function scrollBy(driver, pixels) {
    await driver.execute((distance) => window.scrollBy(0, distance), pixels);
    // Lets a smooth scroll finish and anything it loads (lazy images, infinite lists) start.
    return await driver.pause(500);
}

Given('I scroll down', async function () {
    return await scrollBy(this.driver, VOICE_SCROLL_PIXELS);
});

Given('I scroll up', async function () {
    return await scrollBy(this.driver, -VOICE_SCROLL_PIXELS);
});

Given('I go back', async function () {
    await this.driver.back();
    return await this.driver.pause(1000);
});

Given('I go forward', async function () {
    await this.driver.forward();
    return await this.driver.pause(1000);
});

Given('I hit enter', async function () {
    await this.driver.keys('Enter');
    return await this.driver.pause(1000);
});

