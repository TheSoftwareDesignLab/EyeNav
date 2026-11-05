#!/usr/bin/env node
// Compares the click locators of two versions of extension/locator.js on real
// pages: the version committed at a git revision ("before", HEAD by default)
// and the one in the working tree ("after").
//
//   node testing/evaluation/compare-locators.js [options] <url> [<url> ...]
//
//   --before <rev>     git revision to compare against (default: HEAD)
//   --max <n>          elements sampled per page (default: 150)
//   --viewport <WxH>   page size (default: the window size in environment/environment.json)
//   --out <file>       also write every element's result, and how the run was made, as JSON
//
// For every visible clickable element of each page (an even sample when a
// page has more than --max), both versions record a click on it, and the
// script checks whether the replay's lookup for that locator finds the same
// element: now, and after each of a set of simulated changes to the page,
// with the locator recorded before the change. The replay lookup is the one
// step.js used with each version: a version whose clicks carry an href or id
// was scrolled to by the first match of its xpath and clicked by the first
// a[href] / #id / xpath match; a version whose clicks carry only an xpath is
// scrolled to and clicked by its first visible match.
//
// What it does not measure: waits, navigation, timing, or a real site
// changing over time. "Found" means the lookup lands on the right element.
//
// Runs headless in the clean environment's Chromium, so it needs npm install
// in environment/.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const repo = path.join(__dirname, '..', '..');
const environment = require(path.join(repo, 'environment', 'launch'));

const USAGE = 'Usage: node testing/evaluation/compare-locators.js [--before <rev>] [--max <n>] [--viewport <WxH>] [--out <file>] <url> [<url> ...]';

// The simulated changes, in the order they are reported.
const CHANGES = {
    itemAddedBefore: 'a new item added right before it (a menu entry, a card)',
    blockAddedAbove: 'a new block added three levels above it (a new section)',
    wrapped: 'wrapped in one more container (a redesign)',
    textEdited: 'its text edited',
    hiddenCopyAdded: 'a hidden copy of it added before its block (a phone-only version)',
    visibleCopyAbove: 'a visible copy of it added at the top of the page (a featured box)',
};

function parseArguments(argv) {
    const options = { before: 'HEAD', max: 150, viewport: null, out: null, urls: [] };
    for (let i = 0; i < argv.length; i++) {
        const value = argv[i];
        const next = () => {
            if (i + 1 >= argv.length) throw new Error(`${value} needs a value\n${USAGE}`);
            return argv[++i];
        };
        if (value === '--before') options.before = next();
        else if (value === '--max') options.max = Number(next());
        else if (value === '--viewport') options.viewport = next();
        else if (value === '--out') options.out = next();
        else if (value.startsWith('--')) throw new Error(`Unknown option ${value}\n${USAGE}`);
        else options.urls.push(environment.parseTargetUrl(value));
    }
    if (!options.urls.length) throw new Error(USAGE);
    if (!Number.isInteger(options.max) || options.max < 1) throw new Error(`--max must be a positive integer\n${USAGE}`);
    if (options.viewport) {
        const match = /^(\d+)x(\d+)$/.exec(options.viewport);
        if (!match) throw new Error(`--viewport must look like 1280x703\n${USAGE}`);
        options.viewport = { width: Number(match[1]), height: Number(match[2]) };
    }
    return options;
}

function git(...args) {
    return execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/** Runs in the page: both versions record every sampled element, then each change is applied and undone. */
function measurePage([beforeSource, afterSource, max]) {
    const BEFORE = new Function(`${beforeSource}\nreturn { describeClickTarget };`)();
    const AFTER = new Function(`${afterSource}\nreturn { describeClickTarget };`)();
    // Visible the way step.js checks it: takes up space and isn't visibility: hidden.
    const rendered = (element) => {
        const { width, height } = element.getBoundingClientRect();
        return width > 0 && height > 0 && getComputedStyle(element).visibility === 'visible';
    };
    const CLICKABLE = 'a[href], button, input:not([type="hidden"]), select, textarea, summary, '
        + '[role="button"], [role="link"], [role="menuitem"], [role="tab"]';

    let elements = [...document.querySelectorAll(CLICKABLE)].filter(rendered);
    const total = elements.length;
    if (elements.length > max) {
        const stride = elements.length / max;
        elements = Array.from({ length: max }, (_, i) => elements[Math.floor(i * stride)]);
    }

    const matches = (xpath) => {
        try {
            const result = document.evaluate(xpath, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
            return Array.from({ length: result.snapshotLength }, (_, i) => result.snapshotItem(i));
        } catch (error) {
            return [];
        }
    };
    const firstCss = (selector) => {
        try {
            return document.querySelector(selector);
        } catch (error) {
            return null;
        }
    };
    const replayFinds = (recorded, element) => {
        if (!recorded.xpath) return false;
        if ('href' in recorded || 'id' in recorded) {
            const scrolled = matches(recorded.xpath)[0];
            const clicked = recorded.href ? firstCss(`a[href="${recorded.href}"]`)
                : recorded.id ? firstCss(`#${recorded.id}`)
                : scrolled;
            return scrolled === element && clicked === element && rendered(element);
        }
        return matches(recorded.xpath).find(rendered) === element;
    };
    const kind = (xpath) => !xpath ? 'none'
        : xpath.startsWith('/html') ? 'absolute'
        : /^\/\/\*\[@[^\]]+\]\//.test(xpath) ? 'anchored'
        : 'own';
    const positionalSteps = (xpath) => (xpath && (xpath.match(/\[\d+\]/g) || []).length) || 0;

    const copyOf = (element) => {
        const copy = element.cloneNode(true);
        copy.removeAttribute('id');
        copy.querySelectorAll('[id]').forEach(node => node.removeAttribute('id'));
        return copy;
    };
    const ancestorAbove = (element, levels) => {
        let ancestor = element;
        for (let i = 0; i < levels && ancestor.parentElement && ancestor.parentElement !== document.body; i++) {
            ancestor = ancestor.parentElement;
        }
        return ancestor;
    };
    // Each applies its change and returns how to undo it, or null when it doesn't apply.
    const changes = {
        itemAddedBefore(element) {
            const added = document.createElement(element.tagName);
            element.before(added);
            return () => added.remove();
        },
        blockAddedAbove(element) {
            const ancestor = ancestorAbove(element, 3);
            const added = document.createElement(ancestor.tagName);
            ancestor.before(added);
            return () => added.remove();
        },
        wrapped(element) {
            const wrapper = document.createElement('span');
            wrapper.style.display = 'contents';
            element.before(wrapper);
            wrapper.append(element);
            return () => {
                wrapper.before(element);
                wrapper.remove();
            };
        },
        textEdited(element) {
            if (!(element.textContent || '').trim()) return null;
            const note = document.createTextNode(' (updated)');
            element.append(note);
            return () => note.remove();
        },
        hiddenCopyAdded(element) {
            const copy = copyOf(element);
            copy.style.display = 'none';
            ancestorAbove(element, 2).before(copy);
            return () => copy.remove();
        },
        visibleCopyAbove(element) {
            const copy = copyOf(element);
            document.body.prepend(copy);
            if (!rendered(copy)) {
                copy.remove();
                return null;
            }
            return () => copy.remove();
        },
    };

    const rows = [];
    for (const element of elements) {
        if (!element.isConnected) continue;
        let before;
        let after;
        try {
            before = BEFORE.describeClickTarget(element);
            after = AFTER.describeClickTarget(element);
        } catch (error) {
            continue;
        }
        const row = {
            tag: element.tagName.toLowerCase(),
            before: { xpath: before.xpath, clickBy: before.href ? 'href' : before.id ? 'id' : 'xpath', kind: kind(before.xpath), positionalSteps: positionalSteps(before.xpath) },
            after: { xpath: after.xpath, clickBy: after.href ? 'href' : after.id ? 'id' : 'xpath', kind: kind(after.xpath), positionalSteps: positionalSteps(after.xpath) },
            foundNow: { before: replayFinds(before, element), after: replayFinds(after, element) },
            afterChange: {},
        };
        for (const [name, apply] of Object.entries(changes)) {
            let undo = null;
            try {
                undo = apply(element);
            } catch (error) {
                undo = null;
            }
            if (!undo) continue;
            row.afterChange[name] = { before: replayFinds(before, element), after: replayFinds(after, element) };
            undo();
        }
        rows.push(row);
    }
    return { total, rows };
}

const percent = (count, total) => (total ? `${count}/${total} (${Math.round((100 * count) / total)}%)` : '-');

function summarize(rows, title) {
    const lines = [title];
    for (const name of Object.keys(CHANGES)) {
        const applied = rows.filter(row => row.afterChange[name]);
        if (!applied.length) continue;
        const count = (side) => applied.filter(row => row.afterChange[name][side]).length;
        const better = applied.filter(row => row.afterChange[name].after && !row.afterChange[name].before).length;
        const worse = applied.filter(row => row.afterChange[name].before && !row.afterChange[name].after).length;
        lines.push(`  ${name.padEnd(17)} before ${percent(count('before'), applied.length).padEnd(16)} after ${percent(count('after'), applied.length).padEnd(16)} better on ${better}, worse on ${worse}`);
    }
    return lines.join('\n');
}

function report(pages) {
    const rows = pages.flatMap(page => page.rows);
    const lines = ['Per page (sampled elements, xpaths that changed, found now before/after):'];
    for (const page of pages) {
        const changed = page.rows.filter(row => row.before.xpath !== row.after.xpath).length;
        const found = (side) => page.rows.filter(row => row.foundNow[side]).length;
        lines.push(`  ${page.url}\n    ${page.rows.length} of ${page.total} elements, ${changed} xpaths changed, found now ${found('before')}/${found('after')}`);
    }
    for (const page of pages.filter(page => page.error)) lines.push(`  ${page.url}\n    skipped: ${page.error}`);
    lines.push('', `${rows.length} elements on ${pages.filter(page => !page.error).length} pages`);
    for (const side of ['before', 'after']) {
        const kinds = {};
        rows.forEach(row => { kinds[row[side].kind] = (kinds[row[side].kind] || 0) + 1; });
        const clickBy = {};
        rows.forEach(row => { clickBy[row[side].clickBy] = (clickBy[row[side].clickBy] || 0) + 1; });
        const long = rows.filter(row => row[side].positionalSteps >= 5).length;
        const longest = Math.max(0, ...rows.map(row => row[side].positionalSteps));
        lines.push(`  ${side.padEnd(6)} xpath kinds ${JSON.stringify(kinds)}, clicked by ${JSON.stringify(clickBy)}, ${long} with 5+ positional steps (longest ${longest})`);
    }
    const foundNow = (side) => rows.filter(row => row.foundNow[side]).length;
    const regressions = rows.filter(row => row.foundNow.before && !row.foundNow.after).length;
    lines.push(`  found now: before ${percent(foundNow('before'), rows.length)}, after ${percent(foundNow('after'), rows.length)}, ${regressions} found before but not after`);
    lines.push('', 'Simulated changes:');
    for (const [name, description] of Object.entries(CHANGES)) lines.push(`  ${name.padEnd(17)} ${description}`);
    lines.push('', summarize(rows, 'Still found after each change, all elements:'));
    const changedXpath = rows.filter(row => row.before.xpath !== row.after.xpath);
    if (changedXpath.length) lines.push('', summarize(changedXpath, 'Only the elements whose xpath changed:'));
    return lines.join('\n');
}

async function main() {
    const options = parseArguments(process.argv.slice(2));
    const beforeRevision = git('rev-parse', '--verify', `${options.before}^{commit}`).trim();
    const beforeSource = git('show', `${beforeRevision}:extension/locator.js`);
    const afterSource = fs.readFileSync(path.join(repo, 'extension', 'locator.js'), 'utf8');
    const config = environment.loadEnvironmentConfig();
    const viewport = options.viewport || config.window;

    const { chromium } = require(path.join(repo, 'environment', 'node_modules', 'playwright'));
    const browser = await chromium.launch({ channel: 'chromium', headless: true });
    const chromiumVersion = browser.version();
    const pages = [];
    try {
        for (const url of options.urls) {
            // bypassCSP: the two versions are loaded with new Function, which a page's CSP may forbid.
            const context = await browser.newContext({ locale: config.locale, timezoneId: config.timezone, viewport, bypassCSP: true });
            const page = await context.newPage();
            try {
                await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
                await page.waitForTimeout(5000);
                const { total, rows } = await page.evaluate(measurePage, [beforeSource, afterSource, options.max]);
                pages.push({ url, total, rows });
                console.error(`measured ${url}: ${rows.length} of ${total} elements`);
            } catch (error) {
                pages.push({ url, error: error.message.split('\n')[0], total: 0, rows: [] });
                console.error(`skipped ${url}: ${error.message.split('\n')[0]}`);
            }
            await context.close();
        }
    } finally {
        await browser.close();
    }

    console.log(report(pages));
    if (options.out) {
        const run = {
            date: new Date().toISOString(),
            before: beforeRevision,
            after: `working tree on ${git('rev-parse', 'HEAD').trim()}${git('status', '--porcelain', '--', 'extension/locator.js').trim() ? ' (locator.js modified)' : ''}`,
            chromium: chromiumVersion,
            viewport,
            locale: config.locale,
            timezone: config.timezone,
            maxElementsPerPage: options.max,
            changes: CHANGES,
        };
        fs.writeFileSync(options.out, `${JSON.stringify({ run, pages }, null, 1)}\n`);
        console.error(`wrote ${options.out}`);
    }
}

main().catch((error) => {
    console.error(error.message);
    process.exit(1);
});
