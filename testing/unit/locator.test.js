// Run from the repo root:  node --test testing/unit/*.test.js
//
// extension/locator.js on real pages in Chromium: which locator a click
// records, and that the replay's own lookup for it (the first visible match
// of its XPath, or WebdriverIO's ">>>" shadow lookup) finds that element, and
// no other visible one.
// XPath, CSS and shadow DOM have to behave exactly as in a browser for this,
// so it uses the Chromium the clean recording environment installs
// (npm install in environment/), and is skipped without it or without
// testing/'s own npm install.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { read } = require('./support');

const repo = path.join(__dirname, '..', '..');

function loadPlaywright() {
    try {
        const playwright = require(path.join(repo, 'environment', 'node_modules', 'playwright'));
        return fs.existsSync(playwright.chromium.executablePath()) ? playwright : null;
    } catch {
        return null;
    }
}

// The same library WebdriverIO resolves ">>>" selectors with, in its browser build.
const QUERY_SELECTOR_DEEP = path.join(repo, 'testing', 'node_modules', 'query-selector-shadow-dom', 'dist', 'querySelectorShadowDom.js');

const playwright = loadPlaywright();
const skip = !playwright ? 'needs the clean recording environment: run npm install in environment/'
    : !fs.existsSync(QUERY_SELECTOR_DEEP) ? 'needs the replay dependencies: run npm install in testing/'
    : false;

let browser;
let page;

test.before(async () => {
    if (skip) return;
    browser = await playwright.chromium.launch({ channel: 'chromium' });
    page = await browser.newPage();
});

test.after(async () => {
    if (browser) await browser.close();
});

/** Opens `html` with locator.js loaded, recording what each click would report. */
async function open(html) {
    await page.setContent(html);
    await page.addScriptTag({ content: read('extension', 'locator.js') });
    await page.addScriptTag({ path: QUERY_SELECTOR_DEEP });
    await page.evaluate(() => {
        document.addEventListener('click', (event) => {
            window.clicked = clickedElement(event);
            window.recorded = describeClickTarget(window.clicked, event);
        }, true);
        // A followed link or a submitted form would load another page, and
        // what was recorded with it.
        document.addEventListener('click', (event) => event.preventDefault());
    });
}

/**
 * Clicks `selector` (at `options.position`, if given) the way a user would (Playwright's CSS reaches into open
 * shadow roots too) and returns what EyeNav records, plus whether each
 * replay lookup it recorded lands on the element that was clicked.
 */
async function record(selector, options) {
    await page.click(selector, options);
    return page.evaluate(() => {
        const recorded = window.recorded;
        // The replay acts on the first visible match (resolveXpathElement in step.js).
        const onlyVisibleMatch = (xpath) => {
            const matches = document.evaluate(xpath, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
            const visible = Array.from({ length: matches.snapshotLength }, (_, i) => matches.snapshotItem(i)).filter(isRendered);
            return visible.length === 1 ? visible[0] : null;
        };
        const target = recorded.shadowSelector ? window.clicked : outermostHost(window.clicked);
        return {
            ...recorded,
            replayFinds: {
                xpath: recorded.xpath ? onlyVisibleMatch(recorded.xpath) === target : null,
                shadow: recorded.shadowSelector
                    ? querySelectorShadowDom.querySelectorDeep(recorded.shadowSelector) === target : null,
            },
        };
    });
}

test('a click on the text inside a link is recorded on the link, by its href', { skip }, async () => {
    await open(`<nav>
        <a href="/es/la-universidad"><span>La Universidad</span></a>
        <a href="/es/admisiones"><span>Admisiones</span></a>
    </nav>`);
    const click = await record('text=La Universidad');

    assert.equal(click.tagName, 'a');
    assert.equal(click.xpath, '//a[@href="/es/la-universidad"]');
    assert.deepEqual(click.replayFinds, { xpath: true, shadow: null });
    // A link is replayed at its center: no offset.
    assert.deepEqual([click.offsetX, click.offsetY], [null, null]);
});

test('a click on the highlighted part of a suggestion made of an <a> without href is recorded on the <a>, by its text', { skip }, async () => {
    // A search box's suggestions: links a script follows, with the typed part in bold.
    await open(`<input id="q" value="ing">
        <ul class="suggestions">
            <li><a onclick="return false"><b>Ing</b>eniería de Sistemas</a></li>
            <li><a onclick="return false"><b>Ing</b>eniería Civil</a></li>
        </ul>`);
    const click = await record('text=eniería Civil', { position: { x: 2, y: 5 } });
    assert.equal(click.tagName, 'a');
    assert.equal(click.xpath, '//a[normalize-space()="Ingeniería Civil"]');
    assert.deepEqual(click.replayFinds, { xpath: true, shadow: null });
    assert.deepEqual([click.offsetX, click.offsetY], [null, null]);

    const onBold = await record('li:nth-child(1) b');
    assert.equal(onBold.xpath, '//a[normalize-space()="Ingeniería de Sistemas"]');
});

test('a click on a link drawn on an image (an image map <area>) is recorded as that link, with no offset', { skip }, async () => {
    // As on sistemas.uniandes.edu.co: the university's logo is the left part of a banner image.
    await open(`<img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" usemap="#map_banner" width="1024" height="91" style="display: block">
        <map name="map_banner">
            <area shape="rect" coords="0,0,196,92" href="https://www.uniandes.edu.co" title="Uniandes Inicio">
            <area shape="rect" coords="700,0,1024,92" href="https://sistemas.uniandes.edu.co" title="Sistemas">
        </map>`);
    await page.mouse.click(140, 40);
    const recorded = await page.evaluate(() => window.recorded);

    assert.equal(recorded.tagName, 'area');
    assert.equal(recorded.xpath, '//area[@title="Uniandes Inicio"]');
    assert.deepEqual([recorded.offsetX, recorded.offsetY], [null, null]);
});

test('a click on something that is not a control records where it landed, from its center', { skip }, async () => {
    // Like a home page banner: clicked on its own area, with a link at its center.
    await open(`<section id="banner" style="position: relative; width: 800px; height: 400px">
        <a href="/es/noticia" style="position: absolute; left: 350px; top: 180px; width: 100px; height: 40px">Ver noticia</a>
    </section>`);
    const click = await record('#banner', { position: { x: 100, y: 50 } });

    assert.equal(click.xpath, '//*[@id="banner"]');
    assert.deepEqual([click.offsetX, click.offsetY], [-300, -150]);
    // At the center the replay would click the link; at the recorded point, the banner.
    const hits = await page.evaluate(() => {
        const box = document.getElementById('banner').getBoundingClientRect();
        const centerX = box.left + box.width / 2;
        const centerY = box.top + box.height / 2;
        return {
            center: document.elementFromPoint(centerX, centerY).tagName,
            recordedPoint: document.elementFromPoint(centerX - 300, centerY - 150).id,
        };
    });
    assert.deepEqual(hits, { center: 'A', recordedPoint: 'banner' });
});

test('elements a widget injects at the top of the page do not shift the locator', { skip }, async () => {
    // An accessibility widget that inserts 6 divs before the page's own, so
    // the page's elements' absolute paths all start at body/div[7].
    await open(`
        <div class="uwy"></div><div class="uw-guide"></div><div class="uw-guide"></div>
        <div class="uw-guide"></div><div class="uw-guide"></div><div class="uw-tooltip"></div>
        <div class="dialog-off-canvas-main-canvas"><div id="page-wrapper">
            <div class="row"><span class="icon" style="display:inline-block;width:20px;height:20px"></span></div>
            <div class="row"><span class="icon" style="display:inline-block;width:20px;height:20px"></span></div>
        </div></div>`);
    const click = await record('.row:nth-child(2) .icon');
    const absolute = await page.evaluate(() => absoluteXPath(window.clicked));

    assert.equal(click.xpath, '//*[@id="page-wrapper"]/div[2]/span[1]');
    assert.equal(absolute, '/html[1]/body[1]/div[7]/div[1]/div[2]/span[1]');

    // The widget loads one more element: the absolute path now points at the
    // wrong div, the anchored one still at the same span.
    const after = await page.evaluate(({ anchored, absolute }) => {
        document.body.prepend(document.createElement('div'));
        const find = (xpath) => document.evaluate(xpath, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue;
        return { anchored: find(anchored) === window.clicked, absolute: find(absolute) === window.clicked };
    }, { anchored: click.xpath, absolute });
    assert.deepEqual(after, { anchored: true, absolute: false });
});

test('ids generated at runtime are not recorded; the visible text is used instead', { skip }, async () => {
    await open('<div class="ad"><button id="skip-button:2">Omitir</button></div>');
    const click = await record('button');

    assert.equal(click.xpath, '//button[normalize-space()="Omitir"]');
    assert.equal(click.replayFinds.xpath, true);
});

test('which ids count as generated', { skip }, async () => {
    await open('<p></p>');
    const verdicts = await page.evaluate((ids) => Object.fromEntries(ids.map(id => [id, looksGenerated(id)])), [
        ':r1:', 'skip-button:2', 'ember1234', 'edit-submit--2', 'radix-12', 'a1b2c3d4e5f6', 'id-1697049123',
        'main-content', 'search', 'block-site-main-menu', 'step-2', 'h1-title', 'usercentrics-root',
    ]);
    assert.deepEqual(verdicts, {
        ':r1:': true, 'skip-button:2': true, ember1234: true, 'edit-submit--2': true, 'radix-12': true,
        a1b2c3d4e5f6: true, 'id-1697049123': true,
        'main-content': false, search: false, 'block-site-main-menu': false, 'step-2': false,
        'h1-title': false, 'usercentrics-root': false,
    });
});

test('an id two elements share is not recorded', { skip }, async () => {
    await open('<button id="save">Guardar borrador</button><button id="save">Guardar</button>');
    const click = await record('text="Guardar"');

    assert.equal(click.xpath, '//button[normalize-space()="Guardar"]');
    assert.equal(click.replayFinds.xpath, true);
});

test('a hidden copy of a link (its phone-only version) does not push it to a longer locator', { skip }, async () => {
    // As on real sites: each section's link twice, the copy for phones
    // hidden on a desktop window, and every one labelled "action-button".
    // Counting the copy would make the link's href ambiguous and the click
    // would be recorded with a long positional path instead.
    const section = (id, href, text) => `<div id="${id}"><div><div class="title">
            <a href="${href}" aria-label="action-button">${text}</a>
        </div></div>
        <div class="bottom-button" style="display: none">
            <a href="${href}" aria-label="action-button">${text}</a>
        </div></div>`;
    await open(section('block-noticias', '/es/noticias', 'Consulta todas las noticias')
        + section('block-medios', '/es/colecciones/uniandes-en-medios', 'Consulta todas las notas'));
    const click = await record('#block-noticias .title a');

    assert.equal(click.xpath, '//a[@href="/es/noticias"]');
    assert.equal(click.replayFinds.xpath, true);
});

test('a hidden copy that comes first in the page is skipped by the replay too', { skip }, async () => {
    await open(`<div hidden><a href="/contacto">Contacto</a></div>
        <footer><a href="/contacto">Contáctenos</a></footer>`);
    const click = await record('footer a');

    assert.equal(click.xpath, '//a[@href="/contacto"]');
    assert.equal(click.replayFinds.xpath, true);
});

test('a link whose copy is visible too is not recorded by an href both share', { skip }, async () => {
    await open(`<nav><a href="/contacto">Contacto</a></nav>
        <footer><a href="/contacto">Contáctenos</a></footer>`);
    const click = await record('footer a');

    assert.equal(click.xpath, '//a[normalize-space()="Contáctenos"]');
    assert.equal(click.replayFinds.xpath, true);
});

test('a test id is the first choice for the xpath', { skip }, async () => {
    await open('<form><button data-testid="submit-order" name="go" id="pay">Pagar</button></form>');
    const click = await record('button');

    assert.equal(click.xpath, '//*[@data-testid="submit-order"]');
    assert.deepEqual(click.replayFinds, { xpath: true, shadow: null });
});

test('a click inside an open shadow root is recorded with a selector that reaches into it', { skip }, async () => {
    // A cookie banner like Usercentrics': the buttons live in the shadow root
    // of a div that is 0 px high, which is all a document-level listener
    // sees as event.target.
    await open('<main><p>Contenido</p></main><div id="usercentrics-root"></div>');
    await page.evaluate(() => {
        document.getElementById('usercentrics-root').attachShadow({ mode: 'open' }).innerHTML = `
            <div class="banner">
                <button data-testid="uc-deny-all-button">Denegar</button>
                <button data-testid="uc-accept-all-button">Aceptar todo</button>
            </div>`;
    });
    const click = await record('button[data-testid="uc-accept-all-button"]');

    assert.equal(click.tagName, 'button');
    assert.equal(click.shadowSelector, 'button[data-testid="uc-accept-all-button"]');
    assert.equal(click.xpath, null);
    assert.deepEqual(click.replayFinds, { xpath: null, shadow: true });
});

test('a click on shadow content with nothing stable of its own is anchored to the nearest ancestor that has', { skip }, async () => {
    // The text of such a cookie banner: a <p> and its <span>s, with no
    // attributes, inside a container that has a test id.
    await open('<div id="usercentrics-root"></div>');
    await page.evaluate(() => {
        document.getElementById('usercentrics-root').attachShadow({ mode: 'open' }).innerHTML = `
            <div data-testid="uc-default-banner">
                <div data-testid="uc-message-container">
                    <div style="padding: 10px"><p>La Universidad informa que <span>usa cookies</span></p></div>
                </div>
                <button data-testid="uc-accept-all-button">Aceptar todo</button>
            </div>`;
    });

    const span = await record('[data-testid="uc-message-container"] span');
    assert.equal(span.shadowSelector, 'div[data-testid="uc-message-container"] > div:nth-child(1) > p:nth-child(1) > span:nth-child(1)');
    assert.equal(span.replayFinds.shadow, true);

    const paragraph = await record('[data-testid="uc-message-container"] p');
    assert.equal(paragraph.shadowSelector, 'div[data-testid="uc-message-container"] > div:nth-child(1) > p:nth-child(1)');
    assert.equal(paragraph.replayFinds.shadow, true);

    // The anchor's direct child, not just any first-child div below it: the
    // wrapper and the banner's outer div are both a div:nth-child(1).
    const wrapper = await record('[data-testid="uc-message-container"] > div', { position: { x: 3, y: 3 } });
    assert.equal(wrapper.shadowSelector, 'div[data-testid="uc-message-container"] > div:nth-child(1)');
    assert.equal(wrapper.replayFinds.shadow, true);
});

test('shadow content with no stable ancestor inside its shadow root is anchored to the host', { skip }, async () => {
    await open('<div id="widget-host"></div>');
    await page.evaluate(() => {
        document.getElementById('widget-host').attachShadow({ mode: 'open' }).innerHTML =
            '<style>button { margin: 4px }</style><div><button>A</button><button>B</button></div>';
    });
    const click = await record('#widget-host button:nth-child(2)');

    assert.equal(click.shadowSelector, 'div[id="widget-host"] > div:nth-child(2) > button:nth-child(2)');
    assert.equal(click.replayFinds.shadow, true);
});

test('a click in a shadow root whose host has nothing stable either falls back to the host', { skip }, async () => {
    await open('<section><div class="widget"></div></section>');
    await page.evaluate(() => {
        document.querySelector('.widget').attachShadow({ mode: 'open' }).innerHTML = '<button>X</button>';
    });
    const click = await record('.widget button');

    assert.equal(click.shadowSelector, null);
    assert.equal(click.tagName, 'div');
    assert.equal(click.xpath, '/html[1]/body[1]/section[1]/div[1]');
    assert.equal(click.replayFinds.xpath, true);
});

test('an icon inside a button is a click on the button; an SVG outside one gets an xpath that finds it', { skip }, async () => {
    await open(`
        <button aria-label="Cerrar"><svg width="16" height="16"><path d="M0 0L16 16"/></svg></button>
        <div id="chart"><svg width="40" height="40"><circle cx="20" cy="20" r="20"/></svg></div>`);

    const button = await record('button svg');
    assert.equal(button.tagName, 'button');
    assert.equal(button.xpath, '//button[@aria-label="Cerrar"]');
    assert.equal(button.replayFinds.xpath, true);

    const circle = await record('circle');
    assert.equal(circle.xpath, '//*[@id="chart"]/*[local-name()="svg"][1]/*[local-name()="circle"][1]');
    assert.equal(circle.replayFinds.xpath, true);
});

test('fields typed into get the same stable locators', { skip }, async () => {
    await open(`<form><input name="q" type="search"><input placeholder="Correo" type="email">
        <textarea aria-label="Comentario"></textarea></form>`);
    const xpaths = await page.evaluate(() => [...document.querySelectorAll('input, textarea')].map(getXPath));

    assert.deepEqual(xpaths, ['//input[@name="q"]', '//input[@placeholder="Correo"]', '//textarea[@aria-label="Comentario"]']);
});

test('each element is described as a person would call it: its role and its name', { skip }, async () => {
    await open(`
        <a href="/admisiones">  Admisiones
            y  matrículas </a>
        <button><svg></svg> Guardar</button>
        <input type="submit" value="Enviar">
        <label for="correo">Correo electrónico</label><input id="correo" type="email" value="ana@example.com">
        <input type="password" aria-label="Contraseña" value="hunter2">
        <input type="search" placeholder="Buscar un programa">
        <label><input type="checkbox" id="news"> Quiero noticias</label>
        <span id="pais-label">País</span><select aria-labelledby="pais-label"><option>Colombia</option></select>
        <img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" alt="Logo de la universidad" width="10" height="10">
        <div role="button" aria-label="Cerrar aviso"></div>
        <div id="editor" contenteditable="true" title="Comentario">Texto que escribí</div>
        <section id="banner">Todo el texto de la portada, que no es un nombre</section>
        <a href="/largo">${'Un enlace con un texto muy largo '.repeat(4)}</a>`);
    const described = await page.evaluate(() => [
        'a[href="/admisiones"]', 'button', 'input[type=submit]', '#correo', 'input[type=password]', 'input[type=search]',
        '#news', 'select', 'img', '[role=button]', '#editor', '#banner', 'a[href="/largo"]',
    ].map(selector => describeElement(document.querySelector(selector))));

    assert.deepEqual(described, [
        { role: 'link', name: 'Admisiones y matrículas' },
        { role: 'button', name: 'Guardar' },
        { role: 'button', name: 'Enviar' },                             // the text an <input> button shows
        { role: 'field', name: 'Correo electrónico' },                  // its label, never what was typed
        { role: 'field', name: 'Contraseña' },
        { role: 'field', name: 'Buscar un programa' },
        { role: 'checkbox', name: 'Quiero noticias' },
        { role: 'dropdown', name: 'País' },
        { role: 'image', name: 'Logo de la universidad' },
        { role: 'button', name: 'Cerrar aviso' },
        { role: 'field', name: 'Comentario' },                          // its title, not its text
        { role: 'element', name: '' },                                  // a section's text is no name
        { role: 'link', name: `${'Un enlace con un texto muy largo '.repeat(2).trim().slice(0, 59)}…` },
    ]);
    assert.equal(JSON.stringify(described).includes('hunter2'), false);
    assert.equal(JSON.stringify(described).includes('ana@example.com'), false);
});

test('a click carries the description of what it was on', { skip }, async () => {
    await open('<nav><a href="/es/admisiones"><span>Admisiones</span></a></nav>');
    const click = await record('text=Admisiones');
    assert.deepEqual([click.role, click.name], ['link', 'Admisiones']);
});

test('a label around its control names it by its own words, not by the text of the control inside', { skip }, async () => {
    await open(`
        <label>Country <select id="country"><option>Argentina</option><option>Colombia</option></select></label>
        <label id="notes-label">Notes <textarea id="notes">text the page put there</textarea></label>`);
    const described = await page.evaluate(() => ['#country', '#notes', '#notes-label']
        .map(selector => describeElement(document.querySelector(selector))));
    assert.deepEqual(described, [
        { role: 'dropdown', name: 'Country' },
        { role: 'field', name: 'Notes' },
        { role: 'label', name: 'Notes' },
    ]);
});

test('a link is named by what it shows before its title, and one that only shows an image by its alt', { skip }, async () => {
    await open(`
        <a id="home" href="/" title="Go to the home page">Home</a>
        <a id="logo" href="/"><img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" alt="University logo" width="10" height="10"></a>
        <a id="icon" href="/x" title="Close"><svg width="10" height="10"></svg></a>`);
    const described = await page.evaluate(() => ['#home', '#logo', '#icon']
        .map(selector => describeElement(document.querySelector(selector))));
    assert.deepEqual(described, [
        { role: 'link', name: 'Home' },
        { role: 'link', name: 'University logo' },
        { role: 'link', name: 'Close' },
    ]);
});
