const { Given } = require('@cucumber/cucumber');

// How long a step waits for its target to exist and be visible. Explicit
// instead of WebdriverIO's default (5 s), which is short for the very case
// these waits exist for: a component filled in by a slow request.
const ELEMENT_WAIT_TIMEOUT_MS = 15000;

/**
 * The value a {string} of a recording stands for. feature_writer.py writes a
 * line break as \n and a backslash as \\, since a step is one line, and
 * Cucumber only turns \" back into ": without this, text typed on several
 * lines (a textarea, an editor) would be replayed with a literal "\n"
 * instead of the line break, and a backslash would be typed twice.
 * @param {string} value
 */
function fromFeature(value) {
    return value.replace(/\\([\\n])/g, (escape, character) => (character === 'n' ? '\n' : '\\'));
}

/** `value` as a CSS string, between double quotes. */
function cssString(value) {
    return `"${value.replace(/["\\]/g, '\\$&').replace(/\n/g, '\\a ')}"`;
}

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

/**
 * Where an <area> of an image map is on screen. It has no box of its own -
 * the browser reports 0x0 for it, and no point to click - but covers part of
 * its image: the shape its coords draw from the image's top left corner (a
 * rectangle, circle or polygon; "default" is the whole image). Null when its
 * image isn't visible. Runs in the page.
 * @param {HTMLAreaElement} area
 */
function areaBoxInPage(area) {
    const map = area.closest('map');
    const name = map && (map.name || map.id);
    const image = name ? document.querySelector(`img[usemap="#${CSS.escape(name)}"]`) : null;
    if (!image) return null;
    const box = image.getBoundingClientRect();
    if (!(box.width > 0 && box.height > 0) || getComputedStyle(image).visibility !== 'visible') return null;
    const n = (area.getAttribute('coords') || '').split(',').map(Number).filter(Number.isFinite);
    const shape = (area.getAttribute('shape') || 'rect').toLowerCase();
    let [left, top, right, bottom] = [0, 0, box.width, box.height];
    if (shape.startsWith('circ') && n.length >= 3) {
        [left, top, right, bottom] = [n[0] - n[2], n[1] - n[2], n[0] + n[2], n[1] + n[2]];
    } else if (shape.startsWith('poly') && n.length >= 6) {
        const xs = n.filter((_, i) => i % 2 === 0);
        const ys = n.filter((_, i) => i % 2 === 1);
        [left, top, right, bottom] = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
    } else if (shape.startsWith('rect') && n.length >= 4) {
        [left, top, right, bottom] = [Math.min(n[0], n[2]), Math.min(n[1], n[3]), Math.max(n[0], n[2]), Math.max(n[1], n[3])];
    }
    return { left: box.left + left, top: box.top + top, width: right - left, height: bottom - top };
}

/** Whether `element` is an <area> of an image map (see areaBoxInPage). */
async function isArea(element) {
    try {
        return (await element.getTagName()).toLowerCase() === 'area';
    } catch (error) {
        return false;
    }
}

/** An <area>'s box, if its image is visible and the shape covers something. */
async function visibleAreaBox(driver, element) {
    if (!(await isArea(element))) return null;
    const box = await driver.execute(areaBoxInPage, element);
    return box && box.width > 0 && box.height > 0 ? box : null;
}

/** Scrolls the page so the middle of `box` (window coordinates) is in the middle of the window. */
async function centerOnScreen(driver, box) {
    await driver.execute((x, y) => {
        window.scrollBy({ left: x - innerWidth / 2, top: y - innerHeight / 2, behavior: 'instant' });
    }, box.left + box.width / 2, box.top + box.height / 2);
}

/**
 * Clicks an <area> in the middle of the part of its image it covers, with a
 * real mouse click there, which the browser hands to the area. Its own
 * element can't be clicked: WebdriverIO finds no point on it.
 * @param {WebdriverIO.Browser} driver
 * @param {WebdriverIO.Element} element
 * @param {import('puppeteer-core').Page} [twiceOn] - for a double click: the tab, whose mouse makes it
 */
async function clickArea(driver, element, twiceOn) {
    let box = await visibleAreaBox(driver, element);
    const onScreen = await driver.execute((b) => b.left + b.width / 2 >= 0 && b.top + b.height / 2 >= 0
        && b.left + b.width / 2 < innerWidth && b.top + b.height / 2 < innerHeight, box);
    if (!onScreen) {
        await centerOnScreen(driver, box);
        box = await visibleAreaBox(driver, element);
    }
    if (twiceOn) return doubleClickAt(twiceOn, Math.round(box.left + box.width / 2), Math.round(box.top + box.height / 2));
    await driver.performActions([{
        type: 'pointer',
        id: 'mouse',
        parameters: { pointerType: 'mouse' },
        actions: [
            { type: 'pointerMove', duration: 0, x: Math.round(box.left + box.width / 2), y: Math.round(box.top + box.height / 2) },
            { type: 'pointerDown', button: 0 },
            { type: 'pointerUp', button: 0 },
        ],
    }]);
    return driver.releaseActions();
}

const XPATH_WAIT_TIMED_OUT = 'xpath wait timed out';

// How long a step waits for a hidden match to show by itself before it does
// what a person does with a menu that opens when the mouse is over it, and
// how long it then gives the menu to open (many fade or slide in).
const HOVER_AFTER_MS = 1000;
const HOVER_SETTLE_MS = 500;

/**
 * In the page: where to put the mouse to make `target` show, when it is
 * hidden inside something shown - a menu entry whose list opens when the
 * mouse is over it: the middle of its nearest visible ancestor, scrolled
 * into view first. Only a small one (a menu entry), not the page or a large
 * section it happens to be in: a phone-only copy of a menu is hidden in the
 * page itself, and moving the mouse there opens nothing. Null otherwise.
 * @param {Element} target
 * @returns {?{x: number, y: number}}
 */
function hoverPointInPage(target) {
    const shown = (node) => {
        const box = node.getBoundingClientRect();
        return box.width > 0 && box.height > 0 && getComputedStyle(node).visibility === 'visible';
    };
    let ancestor = target.parentElement;
    while (ancestor && ancestor !== document.body && !shown(ancestor)) ancestor = ancestor.parentElement;
    if (!ancestor || ancestor === document.body) return null;
    let box = ancestor.getBoundingClientRect();
    if (box.width * box.height > (innerWidth * innerHeight) / 4) return null;
    if (box.left < 0 || box.top < 0 || box.right > innerWidth || box.bottom > innerHeight) {
        ancestor.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        box = ancestor.getBoundingClientRect();
    }
    return { x: Math.round(box.left + box.width / 2), y: Math.round(box.top + box.height / 2) };
}

/** Matches made visible by moving the mouse onto their menu, which their scroll step must leave where it is. */
const shownByHover = new WeakSet();

/**
 * Moves the mouse onto the menu entry `element` is hidden in (hoverPointInPage)
 * and says whether that made it show. The recording has no step for it:
 * EyeNav records clicks, and the mouse passing over the menu was only how
 * the list opened.
 */
async function showByHover(driver, element) {
    const point = await driver.execute(hoverPointInPage, element);
    if (!point) return false;
    await driver.performActions([{
        type: 'pointer',
        id: 'mouse',
        parameters: { pointerType: 'mouse' },
        actions: [{ type: 'pointerMove', duration: 0, x: point.x, y: point.y }],
    }]);
    await driver.pause(HOVER_SETTLE_MS);
    return isRendered(element);
}

/**
 * The element an xpath from getXPath() (extension/locator.js) refers to: its
 * first visible match (isRendered), waiting up to ELEMENT_WAIT_TIMEOUT_MS for
 * one - an element a slow request fills in isn't there yet. Matches the page
 * keeps hidden are skipped, the same way getXPath ignores them when it checks
 * that a locator is unique: many sites repeat a link in a copy that only
 * shows on a phone, and that copy can come first. If they are all still
 * hidden after HOVER_AFTER_MS, each one's menu entry gets the mouse once
 * (showByHover): the recorded click was on a link of a menu that opens on
 * hover.
 * @param {WebdriverIO.Browser} driver
 * @param {string} xpath
 * @param {?string} [what] - what the step calls it ('link "Second page"'), for what a failure says
 */
async function resolveXpathElement(driver, xpath, what) {
    let found = null;
    let matched = 0;
    const startedAt = Date.now();
    const hovered = new Set();
    try {
        await driver.waitUntil(async () => {
            const elements = await driver.$$(xpath);
            matched = elements.length;
            for (const element of elements) {
                if (await isRendered(element) || await visibleAreaBox(driver, element)) {
                    found = element;
                    return true;
                }
            }
            if (Date.now() - startedAt < HOVER_AFTER_MS) return false;
            for (const [index, element] of elements.entries()) {
                if (hovered.has(index)) continue;
                hovered.add(index);
                if (await showByHover(driver, element)) {
                    shownByHover.add(element);
                    found = element;
                    return true;
                }
            }
            return false;
        }, { timeout: ELEMENT_WAIT_TIMEOUT_MS, timeoutMsg: XPATH_WAIT_TIMED_OUT });
    } catch (error) {
        if (error.message !== XPATH_WAIT_TIMED_OUT) throw error;
        throw new Error(matched === 0
            ? `No ${what || 'element'} found for xpath ${xpath} after ${ELEMENT_WAIT_TIMEOUT_MS}ms`
            : `${matched} element(s) found for xpath ${xpath}${what ? ` (the ${what})` : ''}, but none visible after ${ELEMENT_WAIT_TIMEOUT_MS}ms`);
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

// How long a click waits for its target to take it: not under something
// else (a "Loading..." cover, a banner, a dialog still closing), not moving
// (sliding in), not disabled (a button waiting for what it needs).
const CLICKABLE_WAIT_MS = 10000;
const NOT_CLICKABLE = 'not clickable';
// How often a click looks whether its target can take it, and for how many
// looks it waits for the target to hold still: one that never does (an
// endless "pulse" animation) is clicked anyway after that, if nothing covers
// it - a click at its middle lands on it all the same.
const CLICKABLE_LOOK_MS = 100;
const STILL_LOOKS = 20;

/**
 * In the page: whether `target` would take a click at its center plus
 * dx,dy, as the recorded click did - what is at that point is the target,
 * inside it (through shadow roots too), or a label of it (a floating label
 * over an empty field passes the click to its field) - and where it is, to
 * tell whether it is still moving. Disabled includes being in a disabled
 * <fieldset>, which the element itself doesn't say. Scrolls it into view first if that point is off screen,
 * as the click itself would.
 * @param {Element} target
 * @param {number} dx
 * @param {number} dy
 * @returns {{where: ?string, x?: number, y?: number, problem: ?string}} problem is null if it would take the click at x,y
 */
function clickabilityInPage(target, dx, dy) {
    const describe = (node) => {
        const text = (node.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 40);
        const id = node.id ? ` id="${node.id}"` : '';
        const classes = typeof node.className === 'string' && node.className.trim() ? ` class="${node.className.trim()}"` : '';
        return `<${node.localName}${id}${classes}>${text ? ` "${text}"` : ''}`;
    };
    if (!target.isConnected) return { where: null, problem: 'it is no longer on the page' };
    const pointOf = () => {
        const box = target.getBoundingClientRect();
        return { box, x: box.left + box.width / 2 + dx, y: box.top + box.height / 2 + dy };
    };
    let point = pointOf();
    if (point.x < 0 || point.y < 0 || point.x >= innerWidth || point.y >= innerHeight) {
        target.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        point = pointOf();
    }
    const where = [point.box.left, point.box.top, point.box.width, point.box.height].map(Math.round).join(',');
    if (target.disabled === true || (typeof target.matches === 'function' && target.matches(':disabled'))) {
        return { where, problem: 'it is disabled' };
    }
    let hit = document.elementFromPoint(point.x, point.y);
    while (hit && hit.shadowRoot) {
        const inner = hit.shadowRoot.elementFromPoint(point.x, point.y);
        if (!inner || inner === hit) break;
        hit = inner;
    }
    for (let node = hit; node; node = node.parentNode || node.host) {
        if (node === target || (node.localName === 'label' && node.control === target)) return { where, x: point.x, y: point.y, problem: null };
    }
    return { where, problem: hit ? `it is under ${describe(hit)}` : 'there is nothing at its place on the page' };
}

/**
 * Clicks `element` once it would take the click the way the recorded one
 * did, as a person waits for it: not under something else, still in the
 * same place on two looks in a row (for up to STILL_LOOKS looks), not
 * disabled. A click sent before then
 * lands on whatever covers it, or on a disabled button, and nothing happens
 * - while the step still passes. If it doesn't get there in
 * CLICKABLE_WAIT_MS, the step fails saying why, instead of clicking anyway.
 * @param {WebdriverIO.Browser} driver
 * @param {WebdriverIO.Element} element
 * @param {Object} [how]
 * @param {{x: number, y: number}} [how.offset] - from its center, for a click on something that isn't a control
 * @param {string} [how.what] - what the step calls it, for what a failure says
 * @param {import('puppeteer-core').Page} [how.twiceOn] - for a double click: the tab, whose mouse makes it
 */
async function clickWhenClickable(driver, element, { offset, what, twiceOn } = {}) {
    const dx = offset ? offset.x : 0;
    const dy = offset ? offset.y : 0;
    let state = null;
    let previousPlace;
    let looks = 0;
    try {
        await driver.waitUntil(async () => {
            state = await driver.execute(clickabilityInPage, element, dx, dy);
            const still = state.where !== null && state.where === previousPlace;
            previousPlace = state.where;
            if (!state.problem && !still && ++looks < STILL_LOOKS) state = { ...state, problem: 'it kept moving' };
            return !state.problem;
        }, { timeout: CLICKABLE_WAIT_MS, interval: CLICKABLE_LOOK_MS, timeoutMsg: NOT_CLICKABLE });
    } catch (error) {
        if (error.message !== NOT_CLICKABLE) throw error;
        const target = what ? `${what} (${element.selector})` : element.selector;
        throw new Error(`Could not click ${target}: ${state.problem} (waited ${CLICKABLE_WAIT_MS / 1000} s)`);
    }
    if (twiceOn) return doubleClickAt(twiceOn, state.x, state.y);
    return offset ? element.click(offset) : element.click();
}

/**
 * A double click as a person makes one: a click, then a second one the
 * browser counts as the second (click with detail 1, then 2, then dblclick).
 * WebdriverIO's doubleClick() leaves the first out (only detail 2 and the
 * dblclick reach the page), so the tab's own mouse makes it.
 * @param {import('puppeteer-core').Page} tab
 * @param {number} x
 * @param {number} y
 */
async function doubleClickAt(tab, x, y) {
    await tab.mouse.click(x, y, { clickCount: 1 });
    await tab.mouse.click(x, y, { clickCount: 2 });
}

// A click is recorded with one locator, the xpath its scroll step uses too
// (feature_writer.py). Older recordings click by href or id instead: these
// two steps keep them replaying.
Given('I click on tag with href {string}', async function (href) {
    const element = await this.driver.$(`a[href=${cssString(fromFeature(href))}]`);
    await waitUntilReady(element);
    return await clickWhenClickable(this.driver, element);
});

Given('I click on tag with id {string}', async function (id) {
    // [id=...], not #id: an id can start with a digit or hold characters
    // like ":" (skip-button:2) that a #id selector reads as something else.
    const element = await this.driver.$(`[id=${cssString(fromFeature(id))}]`);
    await waitUntilReady(element);
    return await clickWhenClickable(this.driver, element);
});


/**
 * What a recorded step calls the element it acts on - 'link "Second page"',
 * role then name (feature_writer.py) - which the step's failures say. Steps
 * recorded without it name the element only by where it is.
 */
function named(role, name) {
    return `${role} "${fromFeature(name)}"`;
}

async function clickByXpath(driver, xpath, how = {}) {
    const element = await resolveXpathElement(driver, fromFeature(xpath), how.what);
    if (await isArea(element)) return await clickArea(driver, element, how.twiceOn);
    return await clickWhenClickable(driver, element, how);
}

Given('I click on tag with xpath {string}', async function (xpath) {
    return await clickByXpath(this.driver, xpath);
});

Given('I click on {word} {string} with xpath {string}', async function (role, name, xpath) {
    return await clickByXpath(this.driver, xpath, { what: named(role, name) });
});

Given('I double click on tag with xpath {string}', async function (xpath) {
    return await clickByXpath(this.driver, xpath, { twiceOn: this.currentPage() });
});

Given('I double click on {word} {string} with xpath {string}', async function (role, name, xpath) {
    return await clickByXpath(this.driver, xpath, { what: named(role, name), twiceOn: this.currentPage() });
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
 * @param {Object} [how] - what the step calls it, and a double click's tab (clickWhenClickable)
 */
async function clickAtOffset(driver, element, x, y, how = {}) {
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
    return clickWhenClickable(driver, element, { ...how, offset: { x: offsetX, y: offsetY } });
}

async function clickByXpathAt(driver, xpath, x, y, how = {}) {
    const element = await resolveXpathElement(driver, fromFeature(xpath), how.what);
    // An older recording of an <area> carries an offset from the empty box
    // the browser reports for it, which is no offset at all.
    if (await isArea(element)) return await clickArea(driver, element, how.twiceOn);
    return await clickAtOffset(driver, element, x, y, how);
}

Given('I click on tag with xpath {string} at {int},{int} from its center', async function (xpath, x, y) {
    return await clickByXpathAt(this.driver, xpath, x, y);
});

Given('I click on {word} {string} with xpath {string} at {int},{int} from its center', async function (role, name, xpath, x, y) {
    return await clickByXpathAt(this.driver, xpath, x, y, { what: named(role, name) });
});

Given('I double click on tag with xpath {string} at {int},{int} from its center', async function (xpath, x, y) {
    return await clickByXpathAt(this.driver, xpath, x, y, { twiceOn: this.currentPage() });
});

Given('I double click on {word} {string} with xpath {string} at {int},{int} from its center', async function (role, name, xpath, x, y) {
    return await clickByXpathAt(this.driver, xpath, x, y, { what: named(role, name), twiceOn: this.currentPage() });
});

/**
 * Scrolls the target element into view before the click step that follows
 * it tries to act on it - feature_writer.py emits this ahead of every click
 * event that has an xpath, so a target below the fold (or anywhere outside
 * the current viewport) gets scrolled to instead of the click silently
 * acting on whatever happened to be at that screen position.
 */
Given('I scroll until I can see the element with xpath {string}', async function (xpath) {
    const element = await resolveXpathElement(this.driver, fromFeature(xpath));
    // Already on screen, in a menu the mouse keeps open: scrolling would move
    // the menu from under the mouse and close it.
    if (shownByHover.has(element)) return undefined;
    const areaBox = await visibleAreaBox(this.driver, element);
    if (areaBox) return await centerOnScreen(this.driver, areaBox);
    // Centered, not wdio's default (aligned to the top edge): a sticky or
    // fixed header would sit on top of a target scrolled to the top, and the
    // click that follows would be intercepted by it.
    return await element.scrollIntoView({ block: 'center', inline: 'center' });
});

Given('I scroll until I can see the element with shadow selector {string}', async function (selector) {
    const element = await resolveShadowElement(this.driver, fromFeature(selector));
    return await element.scrollIntoView({ block: 'center', inline: 'center' });
});

async function clickByShadowSelector(driver, selector, how = {}) {
    const element = await resolveShadowElement(driver, fromFeature(selector));
    return await clickWhenClickable(driver, element, how);
}

async function clickByShadowSelectorAt(driver, selector, x, y, how = {}) {
    const element = await resolveShadowElement(driver, fromFeature(selector));
    return await clickAtOffset(driver, element, x, y, how);
}

Given('I click on tag with shadow selector {string}', async function (selector) {
    return await clickByShadowSelector(this.driver, selector);
});

Given('I click on {word} {string} with shadow selector {string}', async function (role, name, selector) {
    return await clickByShadowSelector(this.driver, selector, { what: named(role, name) });
});

Given('I double click on tag with shadow selector {string}', async function (selector) {
    return await clickByShadowSelector(this.driver, selector, { twiceOn: this.currentPage() });
});

Given('I double click on {word} {string} with shadow selector {string}', async function (role, name, selector) {
    return await clickByShadowSelector(this.driver, selector, { what: named(role, name), twiceOn: this.currentPage() });
});

Given('I click on tag with shadow selector {string} at {int},{int} from its center', async function (selector, x, y) {
    return await clickByShadowSelectorAt(this.driver, selector, x, y);
});

Given('I click on {word} {string} with shadow selector {string} at {int},{int} from its center', async function (role, name, selector, x, y) {
    return await clickByShadowSelectorAt(this.driver, selector, x, y, { what: named(role, name) });
});

Given('I double click on tag with shadow selector {string} at {int},{int} from its center', async function (selector, x, y) {
    return await clickByShadowSelectorAt(this.driver, selector, x, y, { twiceOn: this.currentPage() });
});

Given('I double click on {word} {string} with shadow selector {string} at {int},{int} from its center', async function (role, name, selector, x, y) {
    return await clickByShadowSelectorAt(this.driver, selector, x, y, { what: named(role, name), twiceOn: this.currentPage() });
});

async function selectIn(driver, optionText, xpath, what) {
    const element = await resolveXpathElement(driver, fromFeature(xpath), what);
    // By visible text, as recorded: it reads the same in the .feature as on the
    // page, and survives an option's value being renumbered.
    return await element.selectByVisibleText(fromFeature(optionText));
}

Given('I select {string} in the dropdown with xpath {string}', async function (optionText, xpath) {
    return await selectIn(this.driver, optionText, xpath);
});

Given('I select {string} in {word} {string} with xpath {string}', async function (optionText, role, name, xpath) {
    return await selectIn(this.driver, optionText, xpath, named(role, name));
});

Given('I scroll the page to {int},{int}', async function (x, y) {
    return await this.driver.execute((left, top) => window.scrollTo(left, top), x, y);
});

Given('I scroll the element with xpath {string} to {int},{int}', async function (xpath, x, y) {
    const element = await resolveXpathElement(this.driver, fromFeature(xpath));
    return await this.driver.execute((el, left, top) => el.scrollTo(left, top), element, x, y);
});

Given('I drag the element with xpath {string} onto the element with xpath {string}', async function (sourceXpath, targetXpath) {
    const source = await resolveXpathElement(this.driver, fromFeature(sourceXpath));
    const target = await resolveXpathElement(this.driver, fromFeature(targetXpath));
    return await source.dragAndDrop(target);
});

Given('I input {string}', async function (text) {
    return await this.driver.keys(fromFeature(text));
});

async function typeInto(driver, text, xpath, what) {
    const element = await resolveXpathElement(driver, fromFeature(xpath), what);
    await clickWhenClickable(driver, element, { what });
    // The recording holds the field's whole text: what was there before
    // (autofill, a default value, text recorded in an earlier step) is
    // cleared, or the replay would append to it.
    await clearField(driver, element);
    return await driver.keys(fromFeature(text));
}

Given('I type {string} into field with xpath {string}', async function (text, xpath) {
    return await typeInto(this.driver, text, xpath);
});

Given('I type {string} into {word} {string} with xpath {string}', async function (text, role, name, xpath) {
    return await typeInto(this.driver, text, xpath, named(role, name));
});

/**
 * Empties a text field, or a rich text editor (contenteditable). The
 * driver's clearValue only sets a field's value, which an editor doesn't
 * have: its text is selected and deleted with a real key instead, which the
 * editor's own code (one that keeps its own copy of the text) sees too.
 * @param {WebdriverIO.Browser} driver
 * @param {WebdriverIO.Element} element - already clicked, so it has the focus
 */
async function clearField(driver, element) {
    const isEditor = await driver.execute((field) => {
        if (!field.isContentEditable) return false;
        getSelection().selectAllChildren(field);
        return true;
    }, element);
    if (isEditor) await driver.keys('Backspace');
    else await element.clearValue();
}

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

// Longest a voice scroll waits for the page to stop moving: a smooth scroll
// takes a few hundred ms. What it makes the page load (lazy images, infinite
// lists) is waited for by the step that needs it.
const SCROLL_SETTLE_TIMEOUT_MS = 1000;
const SCROLL_DID_NOT_SETTLE = 'scroll did not settle';

/** Scrolls the page by `pixels`, then waits until two looks in a row find it in the same place. */
async function scrollBy(driver, pixels) {
    await driver.execute((distance) => window.scrollBy(0, distance), pixels);
    let last = null;
    try {
        await driver.waitUntil(async () => {
            const y = await driver.execute(() => window.scrollY);
            const settled = y === last;
            last = y;
            return settled;
        }, { timeout: SCROLL_SETTLE_TIMEOUT_MS, interval: 100, timeoutMsg: SCROLL_DID_NOT_SETTLE });
    } catch (error) {
        if (error.message !== SCROLL_DID_NOT_SETTLE) throw error;
    }
}

Given('I scroll down', async function () {
    return await scrollBy(this.driver, VOICE_SCROLL_PIXELS);
});

Given('I scroll up', async function () {
    return await scrollBy(this.driver, -VOICE_SCROLL_PIXELS);
});

// Both wait for the document to load (hooks.js).
Given('I go back', async function () {
    return await this.driver.back();
});

Given('I go forward', async function () {
    return await this.driver.forward();
});

/**
 * The handle of tab `number` (1 = the tab the replay started in), counting
 * the tabs still open in the order they opened: how the recording numbers
 * them (background.js), and the order the driver lists its windows in.
 * @param {WebdriverIO.Browser} driver
 * @param {number} number
 */
async function tabHandle(driver, number) {
    const handles = await driver.getWindowHandles();
    if (!(number >= 1 && number <= handles.length)) {
        throw new Error(`There is no tab ${number}: ${handles.length} ${handles.length === 1 ? 'tab is' : 'tabs are'} open`);
    }
    return handles[number - 1];
}

/** Tells hooks.js which tab the replay is in now, so navigation steps act on it too. */
async function followTab(world, handle) {
    if (!world.selectPage) return;
    const index = (await world.driver.getWindowHandles()).indexOf(handle);
    const pages = await (await world.driver.getPuppeteer()).pages();
    if (pages[index]) world.selectPage(pages[index]);
}

// Recorded when what comes next happened in another tab than the one the
// replay would be acting on (a tab a link opens becomes that one by itself).
Given('I switch to tab {int}', async function (number) {
    const handle = await tabHandle(this.driver, number);
    await this.driver.switchToWindow(handle);
    return await followTab(this, handle);
});

// The replay then goes on in the tab it was in, or in the first tab left if
// it closed that one - the tab the recording assumes (background.js).
Given('I close tab {int}', async function (number) {
    const closing = await tabHandle(this.driver, number);
    const current = await this.driver.getWindowHandle();
    await this.driver.switchToWindow(closing);
    await this.driver.closeWindow();
    const left = await this.driver.getWindowHandles();
    const next = closing !== current && left.includes(current) ? current : left[0];
    await this.driver.switchToWindow(next);
    return await followTab(this, next);
});

// Longest "I hit enter" waits for a navigation Enter may start (a search
// box, a login form). An Enter that doesn't navigate goes on after it.
const ENTER_NAVIGATION_WAIT_MS = 1500;
const ENTER_DID_NOT_NAVIGATE = 'enter did not navigate';

/**
 * Presses Enter, then waits for the document or its address to change, so
 * the next step doesn't find its element on the page being left. The
 * document is marked first: a new one doesn't carry the mark, and a
 * single-page app changes only the address. A page being replaced can't be
 * asked anything, which counts as not there yet.
 * @param {WebdriverIO.Browser} driver
 */
async function pressEnter(driver) {
    const before = await driver.execute(() => {
        document.eyenavBeforeEnter = true;
        return location.href;
    });
    await driver.keys('Enter');
    try {
        await driver.waitUntil(async () => {
            try {
                return await driver.execute((url) => !document.eyenavBeforeEnter || location.href !== url, before);
            } catch (error) {
                return false;
            }
        }, { timeout: ENTER_NAVIGATION_WAIT_MS, interval: 100, timeoutMsg: ENTER_DID_NOT_NAVIGATE });
    } catch (error) {
        if (error.message !== ENTER_DID_NOT_NAVIGATE) throw error;
    }
}

Given('I hit enter', async function () {
    return await pressEnter(this.driver);
});

// How long the replay waits for the page to get to the address it was at
// when recording: a page that loads slowly, or redirects first.
const ADDRESS_WAIT_MS = 10000;
const ADDRESS_NOT_REACHED = 'address not reached';

// Query parameters that only say where a visit came from, which a site or
// an ad can add differently on each visit.
const TRACKING_PARAMETERS = /^(utm_.+|fbclid|gclid|dclid|msclkid|mc_cid|mc_eid|_ga|_gl)$/;

// The value a recording writes for a parameter that held a secret (a
// password, a sign-in code, a session id: SECRET_PARAMETERS in
// extension/background.js): any value is the same page.
const HIDDEN_VALUE = '*';

/**
 * Parameters (of a query, or of a fragment like #access_token=...) as the
 * replay compares them: in order, encoded one way, without tracking ones, and
 * with the value of each that the recording hid replaced the same way.
 * @param {string} part - a query or fragment, without its ? or #
 * @param {URLSearchParams} [recorded] - the recorded address's, for the hidden values
 */
function comparableParameters(part, recorded) {
    const parameters = new URLSearchParams(part);
    for (const name of [...new Set(parameters.keys())]) {
        if (TRACKING_PARAMETERS.test(name)) parameters.delete(name);
        else if (recorded && recorded.get(name) === HIDDEN_VALUE) parameters.set(name, HIDDEN_VALUE);
    }
    return parameters;
}

/**
 * Whether the page is at the address it was at when recording: the same
 * page with or without tracking parameters is the same page, a value the
 * recording hid can be any, and a query encoded another way (%20 or +) is
 * the same query. Anything else in it counts.
 * @param {string} current
 * @param {string} recorded
 */
function sameAddress(current, recorded) {
    let now;
    let then;
    try {
        now = new URL(current);
        then = new URL(recorded);
    } catch (error) {
        return current === recorded;
    }
    const parametersOf = (part) => new URLSearchParams(part.slice(1));
    // `url` written the one way both are compared in; `hidden`: the recorded
    // address, whose hidden values `url` takes.
    const comparable = (url, hidden) => {
        const query = comparableParameters(url.search.slice(1), hidden && parametersOf(hidden.search));
        const fragment = url.hash.includes('=')
            ? `#${comparableParameters(url.hash.slice(1), hidden && hidden.hash.includes('=') && parametersOf(hidden.hash))}`
            : url.hash;
        return `${url.origin}${url.pathname}?${query}${fragment}`;
    };
    return comparable(now, then) === comparable(then, null);
}

/**
 * The page has to get to the address it was at when recording, after the
 * step before it took it there: the first step that fails when a replay
 * ends up on another page - a click on another link, a Back that didn't
 * happen, a form that didn't go through - instead of later, or never.
 */
Given('the page address is {string}', async function (recorded) {
    const expected = fromFeature(recorded);
    let current = null;
    try {
        await this.driver.waitUntil(async () => {
            current = await this.driver.getUrl();
            return sameAddress(current, expected);
        }, { timeout: ADDRESS_WAIT_MS, interval: 200, timeoutMsg: ADDRESS_NOT_REACHED });
    } catch (error) {
        if (error.message !== ADDRESS_NOT_REACHED) throw error;
        throw new Error(`The page is at ${current}, not at ${expected} as when it was recorded (waited ${ADDRESS_WAIT_MS / 1000} s)`);
    }
});

// Escape closes what is open (a dialog, a menu, a list of suggestions): the
// next step waits for whatever it needs from the page as it is then.
Given('I press escape', async function () {
    return await this.driver.keys('Escape');
});

// The browser's reload button. Waits for the reloaded document, as hooks.js
// makes the navigation steps do (refresh is overwritten there).
Given('I reload the page', async function () {
    return await this.driver.refresh();
});
