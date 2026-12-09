/**
 * The controlled site the bench records and replays on: one page per kind of
 * action EyeNav records, served from this machine, the same on every run.
 * Nothing is cached (every page load reaches the server) and nothing changes
 * between loads except where a page says so on purpose (generated ids).
 *
 * The server keeps every request a page makes - loads, form posts, the
 * requests its buttons send - in order. That list is what the page did: a
 * replay that passes every step but leaves a different list behind did not
 * do what the recording did.
 */
const http = require('node:http');

const page = (title, body) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${title}</title>
<style>body { font: 16px sans-serif; margin: 24px; } button, a, input, select, textarea { font: inherit; margin: 4px 0; }</style>
</head><body>${body}</body></html>`;

/** Sends a request the server keeps, from a page's own script. */
const send = (path) => `fetch('${path}', { method: 'POST' })`;

const PAGES = {
    // Typing, a <select>, a checkbox clicked through its label, a form sent by POST.
    '/form': () => page('Form', `
        <form action="/form/sent" method="post">
            <label>Name <input id="name" name="name"></label><br>
            <label>Country <select id="country" name="country">
                <option>Argentina</option><option>Colombia</option><option>Peru</option>
            </select></label><br>
            <label for="news">Send me news</label> <input type="checkbox" id="news" name="news"><br>
            <textarea id="notes" name="notes" rows="4" cols="40"></textarea><br>
            <button type="submit">Send</button>
        </form>`),
    '/form/sent': () => page('Sent', '<p>Thanks.</p>'),

    // A search box whose suggestions are links without href, the typed part in bold.
    '/search': () => page('Search', `
        <input id="q" autocomplete="off" placeholder="Search a program">
        <ul id="suggestions"></ul>
        <script>
            const programs = ['Systems Engineering', 'Civil Engineering', 'Economics'];
            q.addEventListener('input', () => {
                const typed = q.value.toLowerCase();
                suggestions.innerHTML = typed ? programs.filter(p => p.toLowerCase().startsWith(typed))
                    .map(p => '<li><a><b>' + p.slice(0, typed.length) + '</b>' + p.slice(typed.length) + '</a></li>').join('') : '';
            });
            suggestions.addEventListener('click', (event) => {
                const link = event.target.closest('a');
                if (link) location = '/search/results?q=' + encodeURIComponent(link.textContent);
            });
        </script>`),
    '/search/results': () => page('Results', '<p>Results</p>'),

    // A notice covering the page that only Escape closes; a reload; an address typed.
    '/notice': () => page('Notice', `
        <button id="covered" onclick="${send('/notice/pressed')}">Covered button</button>
        <div id="cover" style="position: fixed; inset: 0; background: rgba(0, 0, 0, .6); color: white; padding: 40px">
            Press Escape to close this notice</div>
        <script>document.addEventListener('keydown', (e) => { if (e.key === 'Escape') document.getElementById('cover')?.remove(); });</script>`),
    '/notice/typed': () => page('Typed', `<button onclick="${send('/notice/typed/pressed')}">Arrived</button>`),

    // Links, then the browser's Back and Forward.
    '/history': () => page('History 1', '<a href="/history/2">Second page</a>'),
    '/history/2': () => page('History 2', '<a href="/history/3">Third page</a>'),
    '/history/3': () => page('History 3', `<button onclick="${send('/history/3/pressed')}">On the third page</button>`),

    // Menus that open when the mouse is over their entry - one through CSS
    // (:hover), one through a script (mouseenter) - and, as many sites have,
    // a phone-only copy of the same links, hidden on a desktop window.
    '/menu': () => page('Menu', `
        <style>
            nav ul { list-style: none; margin: 0; padding: 0; }
            nav > ul > li { display: inline-block; position: relative; padding: 8px 16px; background: #eee; }
            nav li ul { display: none; position: absolute; top: 100%; left: 0; background: #fff; border: 1px solid #ccc; }
            nav li:hover > ul { display: block; }
            nav li ul.open { display: block; }
            nav li ul a { display: block; padding: 6px 12px; white-space: nowrap; }
            .phone-menu { display: none; }
        </style>
        <nav><ul>
            <li>Programs<ul><li><a href="/menu/plan">Study plan</a></li><li><a href="/menu/fees">Fees</a></li></ul></li>
            <li id="people">People<ul><li><a href="/menu/staff">Staff</a></li></ul></li>
        </ul></nav>
        <ul class="phone-menu"><li><a href="/menu/plan">Study plan</a></li><li><a href="/menu/staff">Staff</a></li></ul>
        <p style="margin-top: 120px">Pick a page from the menu.</p>
        <script>
            const people = document.getElementById('people');
            people.addEventListener('mouseenter', () => people.querySelector('ul').classList.add('open'));
            people.addEventListener('mouseleave', () => people.querySelector('ul').classList.remove('open'));
        </script>`),
    '/menu/plan': () => page('Study plan', `<a href="/menu">Back to the menu</a><br><button onclick="${send('/menu/plan/pressed')}">On the study plan</button>`),
    '/menu/fees': () => page('Fees', '<p>Fees</p>'),
    '/menu/staff': () => page('Staff', `<button onclick="${send('/menu/staff/pressed')}">On the staff page</button>`),

    // A link that opens a new tab, which is closed again.
    '/tabs': () => page('Tabs', `
        <a href="/tabs/new" target="_blank">Open in a new tab</a><br>
        <button onclick="${send('/tabs/first/pressed')}">In the first tab</button>`),
    '/tabs/new': () => page('New tab', `<button onclick="${send('/tabs/new/pressed')}">In the new tab</button>`),

    // What a page builds as it runs: content that arrives late, ids made up on every load.
    '/dynamic': () => page('Dynamic', `
        <div id="late"></div>
        <ul>${['Mon', 'Tue', 'Wed'].map(day => `<li><button class="day">${day}</button></li>`).join('')}</ul>
        <script>
            document.querySelectorAll('.day').forEach((button) => {
                button.id = 'day-' + Math.random().toString(16).slice(2, 10);
                button.addEventListener('click', () => fetch('/dynamic/' + button.textContent, { method: 'POST' }));
            });
            setTimeout(() => {
                const button = document.createElement('button');
                button.textContent = 'Loaded late';
                button.addEventListener('click', () => ${send('/dynamic/late')});
                late.append(button);
            }, 1500);
        </script>`),

    // A button inside a shadow root (as in cookie banners), and a link drawn on an image.
    '/components': () => page('Components', `
        <div id="banner-host"></div>
        <img src="/components/image.svg" usemap="#map" width="400" height="100" alt="">
        <map name="map">
            <area shape="rect" coords="0,0,200,100" href="/components/left" title="Left half">
            <area shape="rect" coords="200,0,400,100" href="/components/right" title="Right half">
        </map>
        <script>
            const root = document.getElementById('banner-host').attachShadow({ mode: 'open' });
            root.innerHTML = '<p>We use cookies.</p><button data-testid="accept">Accept</button>';
            root.querySelector('button').onclick = () => ${send('/components/accepted')};
        </script>`),
    '/components/image.svg': () => ({
        type: 'image/svg+xml',
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="100"><rect width="200" height="100" fill="#8ac"/><rect x="200" width="200" height="100" fill="#ca8"/></svg>',
    }),
    '/components/left': () => page('Left', '<p>Left</p>'),
    '/components/right': () => page('Right', '<p>Right</p>'),

    // A long page and a box that scrolls on its own, each with a button far down.
    '/long': () => page('Long', `
        <div id="box" style="height: 150px; width: 300px; overflow: auto; border: 1px solid">
            <div style="height: 600px"></div><button onclick="${send('/long/box')}">Inside the box</button>
        </div>
        <div style="height: 2500px"></div>
        <button onclick="${send('/long/bottom')}">At the bottom</button>`),

    // A page still getting ready: a cover over it while it loads, buttons
    // disabled until what they need has arrived (one through its <fieldset>),
    // a field with its label over it while empty, a button that never stops
    // moving.
    '/busy': () => page('Busy', `
        <style>
            /* Round and round, smoothly: never in the same place twice in a row, never jumping. */
            @keyframes orbit { from { transform: rotate(0deg) translateX(15px) rotate(0deg); } to { transform: rotate(360deg) translateX(15px) rotate(-360deg); } }
            #offer { animation: orbit 2s linear infinite; }
        </style>
        <button id="continue">Continue</button>
        <button id="save" disabled>Save</button>
        <div style="position: relative; width: 260px; margin: 12px 0">
            <input id="email" name="email" style="width: 240px; padding: 6px">
            <label for="email" id="email-label" style="position: absolute; inset: 0; padding: 8px; color: #777">Email</label>
        </div>
        <fieldset id="group" disabled><button id="join">Join</button></fieldset>
        <button id="offer">Offer!</button>
        <div id="cover" style="position: fixed; inset: 0; background: rgba(255, 255, 255, .9); padding: 40px">Loading...</div>
        <script>
            setTimeout(() => document.getElementById('cover').remove(), 1500);
            document.getElementById('continue').addEventListener('click', () => {
                ${send('/busy/continue')};
                setTimeout(() => { document.getElementById('save').disabled = false; }, 1000);
            });
            document.getElementById('save').addEventListener('click', () => ${send('/busy/saved')});
            const email = document.getElementById('email');
            email.addEventListener('input', () => { document.getElementById('email-label').hidden = email.value !== ''; });
            email.addEventListener('change', () => {
                ${send('/busy/email')};
                setTimeout(() => { document.getElementById('group').disabled = false; }, 1000);
            });
            document.getElementById('join').addEventListener('click', () => ${send('/busy/joined')});
            document.getElementById('offer').addEventListener('click', () => ${send('/busy/offer')});
        </script>`),

    // What a double click does: opens a file, presses a button twice (each
    // click counts), selects a word that a button then quotes - and one on a
    // button its first click replaces, whose second click lands on the new one.
    '/double': () => page('Double click', `
        <ul><li id="report" style="cursor: default">Report.pdf</li><li>Notes.txt</li></ul>
        <button id="plus">+</button>
        <p>The bench checks every <span id="word">replay</span> against its recording.</p>
        <button id="quote">Quote</button>
        <span id="slot"><button id="edit" style="width: 80px">Edit</button></span>
        <script>
            document.getElementById('edit').addEventListener('click', () => {
                document.getElementById('slot').innerHTML = '<button id="save" style="width: 80px">Save</button>';
                document.getElementById('save').addEventListener('click', () => ${send('/double/saved')});
            });
            document.getElementById('report').addEventListener('dblclick', () => ${send('/double/open/Report.pdf')});
            document.getElementById('plus').addEventListener('click', () => ${send('/double/plus')});
            // Read on mousedown: the click that follows can move the selection.
            let selected = '';
            document.getElementById('quote').addEventListener('mousedown', () => { selected = getSelection().toString().trim(); });
            document.getElementById('quote').addEventListener('click', () => fetch('/double/quote/' + encodeURIComponent(selected), { method: 'POST' }));
        </script>`),

    // A rich text editor (contenteditable) whose text a button sends.
    '/editor': () => page('Editor', `
        <div id="editor" contenteditable="true" style="border: 1px solid; min-height: 80px; padding: 8px"></div>
        <button onclick="fetch('/editor/saved', { method: 'POST', body: editor.innerText })">Save</button>`),
};

/**
 * Starts the site on a free port of this machine.
 * @returns {Promise<{url: string, requests: Array<string>, close: () => Promise<void>}>}
 *   requests: what the pages asked for so far, as "METHOD /path body"
 */
async function startSite() {
    const requests = [];
    const server = http.createServer((request, response) => {
        let body = '';
        request.on('data', (chunk) => { body += chunk; });
        request.on('end', () => {
            const path = request.url.split('?')[0];
            if (path !== '/favicon.ico') requests.push(`${request.method} ${decodeURIComponent(request.url)}${body ? ` ${decodeURIComponent(body.replace(/\+/g, ' '))}` : ''}`);
            response.setHeader('Cache-Control', 'no-store');
            const make = PAGES[path];
            if (!make) {
                response.statusCode = request.method === 'POST' ? 204 : 404;
                response.end();
                return;
            }
            const made = make();
            response.setHeader('Content-Type', `${typeof made === 'string' ? 'text/html' : made.type}; charset=utf-8`);
            response.end(typeof made === 'string' ? made : made.body);
        });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return {
        url: `http://127.0.0.1:${server.address().port}`,
        requests,
        // A browser that was killed can leave connections open, which close() would wait for.
        close: () => new Promise((resolve) => {
            server.close(resolve);
            server.closeAllConnections();
        }),
    };
}

module.exports = { startSite, PAGES };
