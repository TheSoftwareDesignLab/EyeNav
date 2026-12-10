// The control panel's page: draws what the panel's server (../server.js)
// says, and asks it to act. The server pushes every change over
// /api/events, so nothing here polls. Text from recordings and from the
// processes is only ever set as textContent.
import { STRINGS, LANGUAGE_KEY, chooseLanguage } from './strings.js';

const RECENT_KEY = 'eyenav-front-recent-urls';
const MAX_RECENT = 6;
const MAX_LINES = 2000;

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

let language = chooseLanguage();

function t(key, values = {}) {
    const text = STRINGS[language][key] ?? STRINGS.en[key] ?? key;
    return text.replace(/\{(\w+)\}/g, (_, name) => String(values[name] ?? ''));
}

function el(tag, props = {}, children = []) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
        if (value === null || value === undefined || value === false) continue;
        if (key === 'className') node.className = value;
        else if (key === 'text') node.textContent = value;
        else if (key === 'dataset') Object.assign(node.dataset, value);
        else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
        else node.setAttribute(key, value === true ? '' : value);
    }
    for (const child of [].concat(children)) {
        if (child !== null && child !== undefined && child !== false) node.append(child);
    }
    return node;
}

const formatDate = (value) => new Intl.DateTimeFormat(language, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value));
const formatTime = (value) => new Intl.DateTimeFormat(language, { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(new Date(value));

// ---------------------------------------------------------------- state

const app = {
    state: {
        backend: { state: 'off', owner: null, session: { active: false, mode: null, errors: [] } },
        browser: { state: 'closed', url: null },
        job: null,
        results: {},
    },
    connected: false,
    pending: new Set(),
    errors: {},
    view: 'record',     // The section shown: record, tests, bench or settings.
    dockOpen: false,    // Whether the output under every section is open.
    recordings: [],
    recordingsLoaded: false,
    readingReports: false,
    search: '',         // What the recordings list is searched for.
    show: 'all',        // Which recordings it shows: all, failed or never (replayed).
    menu: null,         // The recording whose ⋯ menu is open.
    trashing: null,     // The recording whose deletion is being confirmed.
    notice: null,       // What the last deletion did, until the next action.
    selected: new Set(),
    expanded: new Set(),
    features: new Map(),
    bench: null,
    benchSelected: null,
    environment: null,
    diagnostics: null,
    diagnosing: false,
    logs: [],
    clearedAt: 0,
    filter: 'all',
    replayKey: null,
};

// ------------------------------------------------------------------ API

class ApiError extends Error {
    constructor(code, detail = null) {
        super(code);
        this.code = code;
        this.detail = detail;
    }
}

async function api(method, url, body) {
    const options = { method };
    if (method !== 'GET') {
        options.headers = { 'Content-Type': 'application/json' };
        options.body = JSON.stringify(body ?? {});
    }
    let response;
    try {
        response = await fetch(url, options);
    } catch {
        throw new ApiError('network');
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new ApiError(data.error || 'other', data.detail || null);
    return data;
}

/** An error in the page's words, with what the process said when that helps. */
function errorText(error) {
    const key = `error.${error.code}`;
    if (!STRINGS.en[key]) return `${t('error.other')}${error.detail ? `\n${error.detail}` : ` (${error.code})`}`;
    const showDetail = ['environment-invalid', 'python-missing', 'trash-failed'].includes(error.code) && error.detail;
    return showDetail ? `${t(key)}\n${error.detail}` : t(key);
}

/** Sets a message paragraph: `text` null hides it; `kind` is ok, error or warning. */
function setMessage(node, text, kind = null) {
    node.textContent = text || '';
    node.hidden = !text;
    node.classList.remove('message-ok', 'message-error', 'message-warning');
    if (kind && node.classList.contains('message')) node.classList.add(`message-${kind}`);
}

// ----------------------------------------------------------- navigation

// The sections in the side menu. The address says which one is shown
// (#tests…), so reloading the page or going back keeps it.
const VIEWS = ['record', 'tests', 'bench', 'settings'];

function showView({ focus = false } = {}) {
    const asked = location.hash.slice(1);
    app.view = VIEWS.includes(asked) ? asked : VIEWS[0];
    for (const view of $$('.view')) view.hidden = view.dataset.view !== app.view;
    for (const link of $$('.nav-link')) {
        if (link.dataset.view === app.view) link.setAttribute('aria-current', 'page');
        else link.removeAttribute('aria-current');
    }
    if (focus) {
        $('#content').scrollTop = 0;
        $('.view:not([hidden]) h2').focus({ preventScroll: true });
    }
}

window.addEventListener('hashchange', () => showView({ focus: true }));

/** Marks in the side menu the section a task is running in, and Settings when something isn't installed. */
function renderNav() {
    const { job } = app.state;
    const running = job ? ({ replay: 'record', bench: 'bench', install: 'settings' }[job.kind] || 'tests') : null;
    const problems = (app.diagnostics || []).filter(check => check.status !== 'ok').length;
    for (const link of $$('.nav-link')) {
        const { view } = link.dataset;
        let [kind, text] = ['', ''];
        if (view === running) [kind, text] = ['running', t('nav.running')];
        else if (view === 'settings' && problems) [kind, text] = ['problem', problemsText(problems)];
        const status = $('.nav-status', link);
        status.className = `nav-status ${kind}`;
        status.replaceChildren(...(text ? [el('span', { className: 'sr-only', text })] : []));
    }
}

const problemsText = count => (count === 1 ? t('diag.chipProblem') : t('diag.chipProblems', { count }));

// --------------------------------------------------------------- header

function renderHeader() {
    const { backend, browser, job } = app.state;
    const busy = backend.state === 'starting' || backend.state === 'stopping';
    const elsewhere = backend.state === 'on' && backend.owner !== 'front';

    const chip = $('#chip-backend');
    chip.className = `chip ${busy ? 'busy' : backend.state === 'on' ? 'on' : ''}`;
    $('.chip-text', chip).textContent = t(elsewhere ? `backend.${backend.owner}` : `backend.${backend.state}`);

    const session = $('#chip-session');
    session.hidden = backend.state !== 'on';
    session.className = `chip ${backend.session.active ? 'recording' : ''}`;
    $('.chip-text', session).textContent = !backend.session.active
        ? t('session.none')
        : backend.session.mode ? t('session.recording', { mode: t(`mode.${backend.session.mode}`) }) : t('session.recordingNoMode');

    const browserChip = $('#chip-browser');
    browserChip.hidden = browser.state === 'closed';
    browserChip.className = `chip ${browser.state === 'open' ? 'on' : 'busy'}`;

    const toggle = $('#backend-switch');
    toggle.setAttribute('aria-checked', String(backend.state === 'on' || backend.state === 'starting'));
    toggle.classList.toggle('busy', busy);
    toggle.disabled = !app.connected || busy || backend.owner === 'bench' || (job && job.kind === 'bench');
    toggle.title = elsewhere && backend.owner === 'other' ? t('backend.otherHint') : '';
    if (!(backend.state === 'on' && backend.owner === 'other')) $('#backend-confirm').hidden = true;

    const errors = backend.session.errors || [];
    const latest = errors[errors.length - 1];
    setMessage($('#session-errors'), latest
        ? (errors.length > 1 ? t('session.errorsMore', { errors: latest, more: errors.length - 1 }) : t('session.errors', { errors: latest }))
        : null);
    setMessage($('#backend-error'), app.errors.backend ? errorText(app.errors.backend) : null);
}

async function switchBackend(path, body) {
    app.errors.backend = null;
    renderHeader();
    try {
        await api('POST', path, body);
    } catch (error) {
        app.errors.backend = error;
        renderHeader();
    }
}

$('#backend-switch').addEventListener('click', () => {
    const { backend } = app.state;
    if (backend.state === 'off') {
        switchBackend('/api/backend/start');
    } else if (backend.owner === 'other') {
        // Not this panel's: a backend an earlier panel left on, or one started in a terminal.
        $('#backend-confirm').hidden = false;
        $('#backend-confirm-yes').focus();
    } else {
        switchBackend('/api/backend/stop');
    }
});

$('#backend-confirm-yes').addEventListener('click', () => {
    $('#backend-confirm').hidden = true;
    switchBackend('/api/backend/stop', { includeOthers: true });
});
$('#backend-confirm-no').addEventListener('click', () => {
    $('#backend-confirm').hidden = true;
    $('#backend-switch').focus();
});

// --------------------------------------------------------------- record

function recentUrls() {
    try {
        const list = JSON.parse(localStorage.getItem(RECENT_KEY));
        return Array.isArray(list) ? list.filter(url => typeof url === 'string').slice(0, MAX_RECENT) : [];
    } catch {
        return [];
    }
}

function rememberUrl(url) {
    localStorage.setItem(RECENT_KEY, JSON.stringify([url, ...recentUrls().filter(other => other !== url)].slice(0, MAX_RECENT)));
    renderRecent();
}

function renderRecent() {
    const list = recentUrls();
    $('#recent-urls').hidden = list.length === 0;
    $('#recent-list').replaceChildren(...list.map(url => el('button', {
        type: 'button',
        className: 'recent-url',
        title: url,
        text: url.replace(/^https?:\/\//, '').replace(/\/$/, ''),
        onclick: () => {
            $('#url-input').value = url;
            $('#url-input').focus();
        },
    })));
}

function renderRecord() {
    const { backend, browser, job } = app.state;
    const open = browser.state !== 'closed';
    const opening = app.pending.has('browser');
    const backendOff = backend.state === 'off';

    $('#open-browser').hidden = open;
    $('#close-browser').hidden = !open;
    $('#close-browser').disabled = browser.state === 'closing';
    $('#open-browser-text').textContent = t(backendOff ? 'record.startAndOpen' : 'record.open');
    $('#open-browser').disabled = !app.connected || opening || backend.state === 'starting' || backend.state === 'stopping'
        || backend.session.active || (job && job.kind === 'bench');
    $('#url-input').disabled = open || opening;
    $('#record-note').hidden = !backendOff || open || opening;

    let message = null;
    let kind = null;
    if (opening) message = t(backendOff || backend.state === 'starting' ? 'record.startingBackend' : 'record.opening');
    else if (browser.state === 'closing') message = t('record.closing');
    else if (open) [message, kind] = [t('record.opened', { url: browser.url }), 'ok'];
    else if (app.errors.browser) [message, kind] = [errorText(app.errors.browser), 'error'];
    setMessage($('#record-message'), message, kind);
}

$('#record-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    app.errors.browser = null;
    app.pending.add('browser');
    renderRecord();
    try {
        const { url } = await api('POST', '/api/browser/open', {
            url: $('#url-input').value,
            startBackend: app.state.backend.state === 'off',
        });
        $('#url-input').value = url;
        rememberUrl(url);
    } catch (error) {
        app.errors.browser = error;
    } finally {
        app.pending.delete('browser');
        renderRecord();
    }
});

$('#close-browser').addEventListener('click', async () => {
    app.errors.browser = null;
    try {
        await api('POST', '/api/browser/close');
    } catch (error) {
        app.errors.browser = error;
        renderRecord();
    }
});

// ---------------------------------------------------------- environment

async function loadEnvironment() {
    try {
        app.environment = await api('GET', '/api/environment');
        app.errors.environmentLoad = null;
        fillEnvironmentForm();
    } catch (error) {
        app.errors.environmentLoad = error;
    }
    renderEnvironment();
}

function renderEnvironment() {
    const config = app.environment;
    $('#environment-summary').textContent = config
        ? t('environment.summary', {
            width: config.window.width,
            height: config.window.height,
            locale: config.locale,
            timezone: config.timezone,
            scheme: t(`environment.${config.colorScheme}`),
        })
        : app.errors.environmentLoad ? errorText(app.errors.environmentLoad) : '';
    setMessage($('#environment-message'), app.errors.environment ? errorText(app.errors.environment) : null, 'error');
}

/** Puts the saved settings in the form in Settings. */
function fillEnvironmentForm() {
    const config = app.environment;
    if (!config) return;
    const { elements } = $('#environment-form');
    elements.width.value = config.window.width;
    elements.height.value = config.window.height;
    elements.locale.value = config.locale;
    elements.timezone.value = config.timezone;
    elements.colorScheme.value = config.colorScheme;
}

$('#environment-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const fields = event.target.elements;
    try {
        app.environment = await api('POST', '/api/environment', {
            window: { width: Number(fields.width.value), height: Number(fields.height.value) },
            locale: fields.locale.value.trim(),
            timezone: fields.timezone.value.trim(),
            colorScheme: fields.colorScheme.value,
        });
        app.errors.environment = null;
        fillEnvironmentForm();
        const saved = $('#environment-saved');
        saved.hidden = false;
        setTimeout(() => { saved.hidden = true; }, 3000);
    } catch (error) {
        app.errors.environment = error;
    }
    renderEnvironment();
});

// --------------------------------------------------------------- replay

let recordingsTimer = null;

/** Reloads the list soon: several changes in a row (a replay's reports, a recording being written) load it once. */
function scheduleRecordings() {
    clearTimeout(recordingsTimer);
    recordingsTimer = setTimeout(loadRecordings, 250);
}

async function loadRecordings() {
    try {
        ({ recordings: app.recordings, readingReports: app.readingReports } = await api('GET', '/api/recordings'));
        app.recordingsLoaded = true;
        app.errors.recordings = null;
    } catch (error) {
        app.errors.recordings = error;
    }
    const names = new Set(app.recordings.map(recording => recording.name));
    for (const name of app.selected) if (!names.has(name)) app.selected.delete(name);
    for (const name of app.expanded) if (!names.has(name)) app.expanded.delete(name);
    renderRecordings();
}

const recordingTitle = (recording) => recording.page || recording.url || recording.name;

// What the list can show, as the buttons above it name it.
const FILTERS = {
    all: () => true,
    failed: recording => Boolean(recording.runs[0] && !recording.runs[0].passed),
    never: recording => recording.runs.length === 0,
};

/** Text as the search compares it: without case or accents, so "practica" finds "Práctica". */
const plain = text => text.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

/** The recordings the list shows: those of the filter picked whose page, address or file has every word searched. */
function shownRecordings() {
    const words = plain(app.search).split(/\s+/).filter(Boolean);
    return app.recordings.filter((recording) => {
        const text = plain([recording.page, recording.url, recording.name].filter(Boolean).join(' '));
        return FILTERS[app.show](recording) && words.every(word => text.includes(word));
    });
}

function renderFilters() {
    $('#replay-filters').replaceChildren(...Object.keys(FILTERS).map(name => el('button', {
        type: 'button',
        className: 'filter',
        'aria-pressed': String(app.show === name),
        dataset: { key: `filter:${name}` },
        onclick: () => {
            app.show = name;
            renderRecordings();
        },
    }, [t(`replay.show.${name}`), ' ', el('span', { className: 'count', text: String(app.recordings.filter(FILTERS[name]).length) })])));
}

function lastRunBadge(recording) {
    const { job } = app.state;
    if (job && job.kind === 'replay' && job.current === recording.name) {
        return el('span', { className: 'badge running', text: t('replay.runningShort') });
    }
    const last = recording.runs[0];
    if (!last) return el('span', { className: 'badge', text: t(app.readingReports ? 'replay.readingReports' : 'replay.never') });
    const step = /failed at step (\d+)/.exec(last.text);
    return el('span', {
        className: `badge ${last.passed ? 'ok' : 'failed'}`,
        title: t('replay.lastRun', { date: formatDate(last.at) }),
        text: last.passed ? t('replay.passed') : step ? t('replay.failedAt', { step: step[1] }) : t('replay.failed'),
    });
}

function recordingRow(recording) {
    const { name } = recording;
    const { job } = app.state;
    const last = recording.runs[0];
    const current = Boolean(job && job.kind === 'replay' && job.current === name);
    const expanded = app.expanded.has(name);
    const checkboxId = `recording-${name}`;

    const checkbox = el('input', {
        type: 'checkbox',
        id: checkboxId,
        dataset: { key: `select:${name}` },
        onchange: (event) => {
            if (event.target.checked) app.selected.add(name);
            else app.selected.delete(name);
            event.target.closest('.recording').classList.toggle('selected', event.target.checked);
            renderReplayBar();
        },
    });
    checkbox.checked = app.selected.has(name);

    const meta = [recording.page && recording.url, t('replay.steps', { count: recording.steps }), formatDate(recording.recordedAt)].filter(Boolean).join(' · ');

    // Oldest on the left, so the newest run is the last dot.
    const history = recording.runs.length > 1
        ? el('div', { className: 'history', 'aria-hidden': 'true' }, [...recording.runs].reverse().map(run => el('span', {
            className: run.passed ? '' : 'failed',
            title: `${formatDate(run.at)} · ${run.text}`,
        })))
        : null;

    let saved = null;
    if (recording.saved === 'same') saved = el('span', { className: 'saved', text: `✓ ${t('replay.saved')}` });
    else if (recording.saved === 'different') saved = el('span', { className: 'saved different', text: t('replay.savedDifferent') });

    // What is done less often waits in the ⋯ menu.
    const menuItem = (key, text, onclick, props = {}) => el('button', {
        type: 'button',
        className: 'menu-item',
        dataset: { key: `${key}:${name}` },
        text,
        onclick: () => {
            closeMenu(true);
            onclick();
        },
        ...props,
    });
    const menuOpen = app.menu === name;
    const menu = el('div', { className: 'menu' }, [
        el('button', {
            type: 'button',
            className: 'menu-button',
            'aria-label': t('replay.more'),
            'aria-expanded': String(menuOpen),
            'aria-controls': `menu:${name}`,
            dataset: { key: `menu:${name}` },
            text: '⋯',
            onclick: () => toggleMenu(name),
        }),
        menuOpen ? el('div', { className: 'menu-list', id: `menu:${name}` }, [
            recording.saved ? null : menuItem('save', t('replay.save'), () => recordingAction(name, 'save')),
            menuItem('reveal', t('replay.reveal'), () => recordingAction(name, 'reveal')),
            menuItem('trash', t('replay.trash'), () => {
                app.trashing = name;
                renderRecordings();
                focusKey(`trash-yes:${name}`);
            }, { className: 'menu-item danger', disabled: replayingIt(name) || app.pending.has(`trash:${name}`) }),
        ]) : null,
    ]);

    const actions = el('div', { className: 'recording-actions' }, [
        el('button', {
            type: 'button',
            className: 'link-button',
            'aria-expanded': String(expanded),
            dataset: { key: `view:${name}` },
            text: t(expanded ? 'replay.hide' : 'replay.view'),
            onclick: () => toggleFeature(name),
        }),
        last && last.report ? el('a', { className: 'link-button', href: `/reports/${last.report}`, target: '_blank', rel: 'noopener', text: t('replay.report') }) : null,
        saved,
        menu,
    ]);

    const confirmTrash = app.trashing === name
        ? el('div', {
            className: 'confirm',
            role: 'alertdialog',
            'aria-labelledby': `trash-text:${name}`,
            onkeydown: (event) => { if (event.key === 'Escape') cancelTrash(name); },
        }, [
            el('p', { id: `trash-text:${name}`, text: [t('replay.trashConfirm'), recording.saved ? t('replay.trashKeepsCopy') : ''].filter(Boolean).join(' ') }),
            el('div', { className: 'actions' }, [
                el('button', {
                    type: 'button',
                    className: 'button button-primary',
                    dataset: { key: `trash-yes:${name}` },
                    text: t('replay.trash'),
                    onclick: () => trash(recording),
                }),
                el('button', {
                    type: 'button',
                    className: 'button',
                    dataset: { key: `trash-no:${name}` },
                    text: t('tests.cancel'),
                    onclick: () => cancelTrash(name),
                }),
            ]),
        ])
        : null;

    const feature = expanded
        ? el('pre', { className: 'feature', tabindex: '0', text: app.features.get(name) ?? '…' })
        : null;

    return el('li', { className: `recording${app.selected.has(name) ? ' selected' : ''}${current ? ' current' : ''}` }, [
        el('div', { className: 'recording-main' }, [
            checkbox,
            el('label', { className: 'recording-title', for: checkboxId, text: recordingTitle(recording) }),
            lastRunBadge(recording),
            el('span', { className: 'recording-meta', text: meta }),
            el('span', { className: 'recording-file', text: name }),
            history,
            last && !last.passed ? el('p', { className: 'failure', text: last.text }) : null,
            app.errors[`recording:${name}`] ? el('p', { className: 'failure', role: 'alert', text: errorText(app.errors[`recording:${name}`]) }) : null,
            actions,
            confirmTrash,
        ]),
        feature,
    ]);
}

function renderRecordings() {
    const focused = document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.key : null;
    const shown = shownRecordings();
    const listed = app.recordingsLoaded && !app.errors.recordings;
    $('#replay-loading').hidden = app.recordingsLoaded || Boolean(app.errors.recordings);
    $('#replay-empty').hidden = !listed || app.recordings.length > 0;
    $('#replay-no-match').hidden = !listed || app.recordings.length === 0 || shown.length > 0;
    $('#list-tools').hidden = app.recordings.length === 0;
    renderFilters();
    $('#recording-list').replaceChildren(...shown.map(recordingRow));
    if (focused) focusKey(focused);
    const { job } = app.state;
    app.replayKey = `${job && job.kind === 'replay' ? job.current : ''}|${app.connected}`;
    renderReplayBar();
}

/** Where a replay is: which recording, of how many. */
function replayProgress(job) {
    const recording = app.recordings.find(r => r.name === job.current);
    const current = recording ? recordingTitle(recording) : job.current;
    const names = job.names || [];
    if (job.stopping) return t('tests.stopping');
    if (!job.current) return t('replay.starting');
    if (names.length > 1) return t('replay.runningOf', { current, index: names.indexOf(job.current) + 1, total: names.length });
    return t('replay.running', { current });
}

function renderReplayBar() {
    // "All" is every recording shown: with a filter or a search, those it leaves.
    const shown = shownRecordings();
    const shownSelected = shown.filter(recording => app.selected.has(recording.name)).length;
    const count = app.selected.size;
    const all = $('#replay-all');
    all.checked = shown.length > 0 && shownSelected === shown.length;
    all.indeterminate = shownSelected > 0 && shownSelected < shown.length;
    all.disabled = shown.length === 0;
    $('#replay-all-text').textContent = shown.length === app.recordings.length ? t('replay.all') : t('replay.allShown', { count: shown.length });
    $('#replay-count').textContent = count === 1 ? t('replay.selectedOne') : t('replay.selected', { count });

    const { job } = app.state;
    const replaying = Boolean(job && job.kind === 'replay');
    $('#replay-run').hidden = replaying;
    $('#replay-stop').hidden = !replaying;
    $('#replay-stop').disabled = Boolean(job && job.stopping);
    $('#replay-run').disabled = !app.connected || count === 0 || Boolean(job) || app.pending.has('replay');
    setMessage($('#replay-progress'), replaying ? replayProgress(job) : null);

    const result = app.state.results.replay;
    let message = null;
    let kind = null;
    if (app.errors.replay) [message, kind] = [errorText(app.errors.replay), 'error'];
    else if (app.errors.recordings) [message, kind] = [errorText(app.errors.recordings), 'error'];
    else if (app.notice) [message, kind] = [app.notice, 'ok'];
    else if (!replaying && result) {
        if (result.stopped) message = t('result.stopped');
        else if (result.error) [message, kind] = [t('result.error'), 'error'];
        else [message, kind] = [t('replay.result', result), result.ok ? 'ok' : 'error'];
    }
    setMessage($('#replay-message'), message, kind);
}

async function toggleFeature(name) {
    if (app.expanded.has(name)) {
        app.expanded.delete(name);
    } else {
        app.expanded.add(name);
        if (!app.features.has(name)) {
            renderRecordings();
            try {
                app.features.set(name, (await api('GET', `/api/recordings/${encodeURIComponent(name)}`)).text);
            } catch (error) {
                app.expanded.delete(name);
                app.errors[`recording:${name}`] = error;
            }
        }
    }
    renderRecordings();
}

/** Whether `name` is in the replay running now. */
function replayingIt(name) {
    const { job } = app.state;
    return Boolean(job && job.kind === 'replay' && (job.names || []).includes(name));
}

/** Focuses the control drawn with data-key `key`, once the list is drawn again. */
function focusKey(key) {
    const node = $$('[data-key]').find(candidate => candidate.dataset.key === key);
    if (node) node.focus();
}

function toggleMenu(name) {
    app.menu = app.menu === name ? null : name;
    renderRecordings();
    if (app.menu) $(`[id="menu:${CSS.escape(name)}"] .menu-item:not(:disabled)`)?.focus();
}

/** Closes the ⋯ menu open, back on its button when `refocus`. */
function closeMenu(refocus) {
    const name = app.menu;
    app.menu = null;
    renderRecordings();
    if (refocus) focusKey(`menu:${name}`);
}

document.addEventListener('click', (event) => {
    if (app.menu && !event.target.closest('.menu')) closeMenu(false);
});
document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && app.menu) closeMenu(true);
});

function cancelTrash(name) {
    app.trashing = null;
    renderRecordings();
    focusKey(`menu:${name}`);
}

/** Moves a recording to the system's trash, once the user confirmed it in its row. */
async function trash(recording) {
    const { name } = recording;
    app.trashing = null;
    app.notice = null;
    app.errors[`recording:${name}`] = null;
    app.pending.add(`trash:${name}`);
    renderRecordings();
    try {
        await api('POST', `/api/recordings/${encodeURIComponent(name)}/trash`);
        app.notice = t('replay.trashed', { name: recordingTitle(recording) });
        app.selected.delete(name);
        await loadRecordings();
    } catch (error) {
        app.errors[`recording:${name}`] = error;
    } finally {
        app.pending.delete(`trash:${name}`);
        renderRecordings();
    }
    if (app.notice) $('#replay-message').focus();
    else focusKey(`menu:${name}`);
}

async function recordingAction(name, action) {
    app.errors[`recording:${name}`] = null;
    try {
        await api('POST', `/api/recordings/${encodeURIComponent(name)}/${action}`);
        if (action === 'save') await loadRecordings();
    } catch (error) {
        app.errors[`recording:${name}`] = error;
        renderRecordings();
    }
}

$('#replay-all').addEventListener('change', (event) => {
    for (const { name } of shownRecordings()) {
        if (event.target.checked) app.selected.add(name);
        else app.selected.delete(name);
    }
    renderRecordings();
});

$('#replay-search').addEventListener('input', (event) => {
    app.search = event.target.value;
    renderRecordings();
});

$('#replay-run').addEventListener('click', async () => {
    app.errors.replay = null;
    app.notice = null;
    app.pending.add('replay');
    renderReplayBar();
    try {
        // Oldest first, as npm run replay -- --all does: the list shows them newest first.
        const names = app.recordings.filter(recording => app.selected.has(recording.name)).map(recording => recording.name).reverse();
        await api('POST', '/api/jobs/replay', { names, times: Number($('#replay-times').value) });
    } catch (error) {
        app.errors.replay = error;
    } finally {
        app.pending.delete('replay');
        renderReplayBar();
    }
});

$('#replay-stop').addEventListener('click', stopJob);

async function stopJob() {
    app.errors.stop = null;
    try {
        await api('POST', '/api/jobs/stop');
    } catch (error) {
        app.errors.stop = error;
        renderDock();
    }
}

// ---------------------------------------------------------------- tests

function resultText(kind, result) {
    if (!result) return [t('tests.notRun'), ''];
    if (result.stopped) return [t('result.stopped'), ''];
    if (result.error) return [t('result.error'), 'failed'];
    if (kind === 'install') {
        if (result.ok) return [t('result.installOk'), 'ok'];
        return [t('result.installFailed', { names: (result.failed || []).map(id => t(`diag.${id}`)).join(', ') }), 'failed'];
    }
    if (kind === 'lint') {
        if (result.ok) return [t('result.lintOk'), 'ok'];
        return [result.problems ? t('result.lintFailed', result) : t('result.lintFailedUnknown'), 'failed'];
    }
    if (kind === 'bench') {
        if (!result.scenarios) return [t('result.error'), 'failed'];
        return [t('result.bench', result), result.ok && result.reproduced === result.scenarios ? 'ok' : 'failed'];
    }
    if (result.ok) return [t('result.testsOk', result), 'ok'];
    return [result.total ? t('result.testsFailed', result) : t('result.error'), 'failed'];
}

// A task's place, in Tests or in Bench: data-job names the task, with its .run button and .result.
const taskRows = () => $$('[data-job]');

function renderTests() {
    const { job, results } = app.state;
    for (const row of taskRows()) {
        const kind = row.dataset.job;
        const running = Boolean(job && job.kind === kind);
        row.classList.toggle('running', running);

        const button = $('.run', row);
        button.textContent = running ? t(job.stopping ? 'tests.stopping' : 'tests.stop') : t('tests.run');
        button.classList.toggle('button-primary', !running);
        button.disabled = running
            ? Boolean(job.stopping)
            : !app.connected || Boolean(job) || app.pending.has(kind) || (kind === 'bench' && !(app.benchSelected && app.benchSelected.size));

        const [text, className] = running ? [t('tests.running'), 'running'] : resultText(kind, results[kind]);
        const result = $('.result', row);
        result.textContent = text;
        result.className = `result ${className}`;
        result.title = !running && results[kind] ? formatDate(results[kind].finishedAt) : '';
    }
    setMessage($('#tests-message'), app.errors.tests ? errorText(app.errors.tests) : null, 'error');
    setMessage($('#bench-message'), app.errors.bench ? errorText(app.errors.bench) : null, 'error');
}

async function startTask(kind, options) {
    const where = kind === 'bench' ? 'bench' : 'tests';
    app.errors[where] = null;
    app.pending.add(kind);
    renderTests();
    try {
        await api('POST', `/api/jobs/${kind}`, options);
    } catch (error) {
        app.errors[where] = error;
    } finally {
        app.pending.delete(kind);
        renderTests();
    }
}

function benchOptions() {
    return { only: [...app.benchSelected], times: Number($('#bench-times').value) };
}

for (const row of taskRows()) {
    $('.run', row).addEventListener('click', () => {
        const kind = row.dataset.job;
        if (app.state.job && app.state.job.kind === kind) {
            stopJob();
            return;
        }
        if (kind === 'backend-tests') {
            startTask(kind, { only: $('input[name="backend-only"]:checked').value });
        } else if (kind === 'bench') {
            // The bench starts its own backend on port 5001: the one running is stopped first, if the user agrees.
            const { backend } = app.state;
            if (backend.state !== 'off' && backend.owner !== 'bench') {
                $('#bench-confirm').hidden = false;
                $('#bench-confirm-yes').focus();
                return;
            }
            startTask(kind, benchOptions());
        } else {
            startTask(kind, {});
        }
    });
}

$('#bench-confirm-yes').addEventListener('click', () => {
    $('#bench-confirm').hidden = true;
    startTask('bench', { ...benchOptions(), stopBackend: true });
});
$('#bench-confirm-no').addEventListener('click', () => {
    $('#bench-confirm').hidden = true;
    $('[data-job="bench"] .run').focus();
});

// ---------------------------------------------------------------- bench

async function loadBench() {
    try {
        app.bench = await api('GET', '/api/bench');
    } catch {
        app.bench = null;
    }
    if (app.bench && !app.benchSelected) app.benchSelected = new Set(app.bench.scenarios.map(scenario => scenario.name));
    renderBench();
}

function renderBenchAll() {
    const total = app.bench ? app.bench.scenarios.length : 0;
    const count = app.benchSelected ? app.benchSelected.size : 0;
    $('#bench-all').checked = total > 0 && count === total;
    $('#bench-all').indeterminate = count > 0 && count < total;
}

function renderBench() {
    const scenarios = app.bench ? app.bench.scenarios : [];
    $('#bench-scenarios').replaceChildren(...scenarios.map(({ name, covers }) => {
        const checkbox = el('input', {
            type: 'checkbox',
            dataset: { key: `scenario:${name}` },
            onchange: (event) => {
                if (event.target.checked) app.benchSelected.add(name);
                else app.benchSelected.delete(name);
                renderBenchAll();
                renderTests();
            },
        });
        checkbox.checked = app.benchSelected.has(name);
        return el('label', { className: 'scenario', title: covers }, [checkbox, el('span', { text: name })]);
    }));
    renderBenchAll();

    const last = app.bench && app.bench.last;
    $('#bench-last').hidden = !last;
    if (last) {
        $('#bench-last-date').textContent = t('tests.lastBench', { date: formatDate(last.date) });
        $('#bench-last-rows').replaceChildren(...last.scenarios.map(scenario => el('tr', {}, scenario.error
            ? [el('td', { text: scenario.name }), el('td', { className: 'bad', colspan: '2', title: scenario.error, text: scenario.error.split('\n')[0].slice(0, 120) })]
            : [
                el('td', { text: scenario.name }),
                el('td', { className: `num${scenario.passed < scenario.runs ? ' bad' : ''}`, text: `${scenario.passed}/${scenario.runs}` }),
                el('td', { className: `num${scenario.same < scenario.runs ? ' bad' : ''}`, text: `${scenario.same}/${scenario.runs}` }),
            ])));
    }
    renderTests();
}

$('#bench-all').addEventListener('change', (event) => {
    app.benchSelected = new Set(event.target.checked && app.bench ? app.bench.scenarios.map(scenario => scenario.name) : []);
    for (const checkbox of $$('#bench-scenarios input')) checkbox.checked = event.target.checked;
    renderBenchAll();
    renderTests();
});

// ---------------------------------------------------------- diagnostics

async function runDiagnostics() {
    app.diagnosing = true;
    renderDiagnostics();
    try {
        app.diagnostics = await api('GET', '/api/diagnostics');
        app.errors.diagnostics = null;
    } catch (error) {
        app.errors.diagnostics = error;
    }
    app.diagnosing = false;
    renderDiagnostics();
}

function diagnosticDetail(check) {
    if (check.id === 'ports' && check.status === 'error') return t('diag.portsBusy', { ports: check.detail });
    if (check.id === 'python' && check.fix && check.fix.download) return t('diag.pythonMissing');
    if (check.id === 'java' && check.status !== 'ok') return t('diag.javaMissing');
    return check.detail;
}

function copyButton(text) {
    const button = el('button', { type: 'button', className: 'button button-small', text: t('diag.copy') });
    button.addEventListener('click', async () => {
        try {
            await navigator.clipboard.writeText(text);
            button.textContent = t('diag.copied');
            setTimeout(() => { button.textContent = t('diag.copy'); }, 2000);
        } catch {
            // Without the clipboard, the command is still there to select.
        }
    });
    return button;
}

/** The header's word on the setup check, which leads to it in Settings. */
function renderDiagnosticsChip() {
    const problems = (app.diagnostics || []).filter(check => check.status !== 'ok');
    let [kind, text] = ['on', t('diag.chipOk')];
    if (app.diagnosing) [kind, text] = ['busy', t('diag.checking')];
    else if (app.errors.diagnostics) [kind, text] = ['error', t('diag.title')];
    else if (problems.length) [kind, text] = [problems.some(check => check.status === 'error') ? 'error' : 'warn', problemsText(problems.length)];
    const chip = $('#chip-diag');
    chip.hidden = !app.diagnostics && !app.diagnosing && !app.errors.diagnostics;
    chip.className = `chip chip-link ${kind}`;
    $('.chip-text', chip).textContent = text;
}

/** What the list's buttons depend on besides the checks: the task running and the connection. */
const diagnosticsKey = () => `${app.state.job ? app.state.job.kind : ''}|${app.connected}`;

// Whether an install may start now. The install buttons say when it can't
// with aria-disabled rather than disabled, so the one just pressed keeps
// the keyboard's focus while it reads "Installing…".
const installAllowed = () => app.connected && !app.state.job && !app.pending.has('install') && !app.diagnosing;

/** Installs, in one task, what checks `ids` found missing (install.js); the setup check runs again when it ends. */
async function install(ids) {
    if (!installAllowed()) return;
    app.errors.install = null;
    app.pending.add('install');
    renderDiagnostics();
    try {
        await api('POST', '/api/jobs/install', { ids });
    } catch (error) {
        app.errors.install = error;
    }
    app.pending.delete('install');
    renderDiagnostics();
}

function renderDiagnostics() {
    renderDiagnosticsChip();
    renderNav();
    app.diagnosticsKey = diagnosticsKey();
    const { job } = app.state;
    const installing = job && job.kind === 'install' ? job.names || [] : [];
    const blocked = installAllowed() ? null : 'true';
    const missing = (app.diagnostics || []).filter(check => check.fix && check.fix.install && check.status !== 'ok');
    const list = $('#diag-list');
    const all = $('#diag-install');
    const before = document.activeElement;
    const focused = before && list.contains(before) ? before.dataset.key : null;
    const wasHere = Boolean(before && (list.contains(before) || before === all));

    $('#diag-run').disabled = app.diagnosing || !app.connected || installing.length > 0;
    $('#diag-run').textContent = t(app.diagnosing ? 'diag.checking' : 'diag.check');
    all.hidden = missing.length < 2 || Boolean(app.errors.diagnostics);
    if (blocked) all.setAttribute('aria-disabled', blocked);
    else all.removeAttribute('aria-disabled');
    all.textContent = installing.length > 1 ? t('diag.installing') : t('diag.installAll', { count: missing.length });
    all.onclick = () => install(missing.map(check => check.id));
    setMessage($('#diag-message'), app.errors.install ? errorText(app.errors.install) : null, 'error');

    if (app.errors.diagnostics) {
        list.replaceChildren(el('li', { className: 'message message-error', text: errorText(app.errors.diagnostics) }));
        return;
    }
    list.replaceChildren(...(app.diagnostics || []).map((check) => {
        let fix = null;
        if (check.fix && check.fix.install) {
            fix = el('div', { className: 'diag-fix' }, [
                el('button', {
                    type: 'button',
                    className: 'button button-small button-primary',
                    dataset: { key: `install:${check.id}` },
                    'aria-disabled': blocked,
                    text: t(installing.includes(check.id) ? 'diag.installing' : 'diag.install'),
                    onclick: () => install([check.id]),
                }),
                el('span', { text: t('diag.orRun') }),
                el('div', { className: 'command-line' }, [el('code', { text: check.fix.command }), copyButton(check.fix.command)]),
            ]);
        } else if (check.fix && check.fix.download) {
            fix = el('div', { className: 'diag-fix' }, [
                el('span', { text: t('diag.systemInstall') }),
                el('a', {
                    className: 'button button-small',
                    href: check.fix.download,
                    target: '_blank',
                    rel: 'noopener noreferrer',
                    text: t('diag.download', { site: new URL(check.fix.download).host.replace(/^www\./, '') }),
                }),
            ]);
        } else if (check.fix && check.fix.action === 'copy-commands') {
            fix = el('div', { className: 'diag-fix' }, [el('button', {
                type: 'button',
                className: 'button button-small',
                text: t('diag.copyCommands'),
                onclick: async () => {
                    try {
                        await api('POST', '/api/diagnostics/copy-commands');
                    } catch (error) {
                        app.errors.diagnostics = error;
                    }
                    runDiagnostics();
                },
            })]);
        }
        return el('li', { className: `diag ${check.status}` }, [
            el('span', { className: 'diag-icon', 'aria-hidden': 'true', text: { ok: '✓', warn: '!', error: '✕' }[check.status] }),
            el('span', { className: 'diag-name', text: t(`diag.${check.id}`) }),
            el('span', { className: 'diag-detail', text: diagnosticDetail(check) }),
            fix,
        ]);
    }));
    if (focused) focusKey(focused);
    // A button gone (what it installed is there now) leaves the focus on the check's title.
    const now = document.activeElement;
    if (wasHere && (!now || now === document.body || !now.isConnected || now.closest('[hidden]'))) $('#diag-title').focus();
}

$('#diag-run').addEventListener('click', runDiagnostics);

// --------------------------------------------------------------- output

const output = $('#output');

function lineNode(entry) {
    let kind = '';
    if (/\b(error|errors|failed|failure|traceback|exception)\b|✖/i.test(entry.text) && !/\b0 (errors|failed)\b|ℹ fail 0/.test(entry.text)) kind = 'error';
    else if (/^(OK\b|All checks passed!)|: passed \d+\/\d+ steps|passed every run/.test(entry.text)) kind = 'ok';
    return el('div', { className: `line ${kind}` }, [
        el('span', { className: 'time', text: formatTime(entry.at) }),
        el('span', { className: `source ${entry.source}`, text: t(`source.${entry.source}`) }),
        el('span', { className: 'text', text: entry.text }),
    ]);
}

const shown = (entry) => entry.at > app.clearedAt && (app.filter === 'all' || entry.source === app.filter || (app.filter === 'job' && entry.source === 'panel'));

function renderOutput() {
    const lines = app.logs.filter(shown);
    $('#output-empty').hidden = lines.length > 0;
    output.replaceChildren($('#output-empty'), ...lines.map(lineNode));
    output.scrollTop = output.scrollHeight;
    renderDock();
}

function addLine(entry) {
    app.logs.push(entry);
    if (app.logs.length > MAX_LINES) app.logs.shift();
    renderDock();
    if (!shown(entry)) return;
    const atBottom = output.scrollHeight - output.scrollTop - output.clientHeight < 40;
    $('#output-empty').hidden = true;
    output.append(lineNode(entry));
    while (output.childElementCount > MAX_LINES + 1) output.children[1].remove();
    if (atBottom) output.scrollTop = output.scrollHeight;
}

for (const tab of $$('.tab')) {
    tab.addEventListener('click', () => {
        app.filter = tab.dataset.source;
        for (const other of $$('.tab')) other.setAttribute('aria-pressed', String(other === tab));
        renderOutput();
    });
}

$('#output-clear').addEventListener('click', () => {
    app.clearedAt = app.logs.length ? app.logs[app.logs.length - 1].at : Date.now();
    renderOutput();
});

/** How the task that ended last went, in the words of its section, or null before any ended. */
function lastResult() {
    const ended = Object.entries(app.state.results).filter(([, result]) => result && result.finishedAt);
    if (!ended.length) return null;
    const [kind, result] = ended.reduce((latest, other) => (other[1].finishedAt > latest[1].finishedAt ? other : latest));
    let text;
    let className;
    if (kind !== 'replay') [text, className] = resultText(kind, result);
    else if (result.stopped) [text, className] = [t('result.stopped'), ''];
    else if (result.error) [text, className] = [t('result.error'), 'failed'];
    else [text, className] = [t('replay.result', result), result.ok ? 'ok' : 'failed'];
    return [t('output.finished', { task: t(`job.${kind}`), result: text }), className];
}

/**
 * The output's bar, under every section: the task running, with a button to
 * stop it, or else how the last one went. It opens by itself when a task
 * starts.
 */
function renderDock() {
    const { job } = app.state;
    const stop = $('#dock-stop');
    stop.hidden = !job;
    stop.disabled = Boolean(job && job.stopping);
    stop.textContent = t(job && job.stopping ? 'tests.stopping' : 'tests.stop');

    let [text, kind] = [t('output.empty'), ''];
    if (job && app.errors.stop) [text, kind] = [errorText(app.errors.stop), 'failed'];
    else if (job && job.kind === 'replay') [text, kind] = [replayProgress(job), 'running'];
    else if (job) [text, kind] = [t(job.stopping ? 'tests.stopping' : 'output.running', { task: t(`job.${job.kind}`) }), 'running'];
    else if (lastResult()) [text, kind] = lastResult();
    const status = $('#dock-status');
    status.textContent = text;
    status.className = `dock-status ${kind}`;
}

function openDock(open) {
    app.dockOpen = open;
    $('#dock-toggle').setAttribute('aria-expanded', String(open));
    $('#dock-body').hidden = !open;
    if (open) output.scrollTop = output.scrollHeight;
}

$('#dock-toggle').addEventListener('click', () => openDock(!app.dockOpen));
$('#dock-stop').addEventListener('click', stopJob);

// --------------------------------------------------------------- events

function renderState() {
    renderHeader();
    renderNav();
    renderDock();
    renderRecord();
    renderTests();
    if (diagnosticsKey() !== app.diagnosticsKey) renderDiagnostics();
    const { job } = app.state;
    const key = `${job && job.kind === 'replay' ? job.current : ''}|${app.connected}`;
    if (key !== app.replayKey) renderRecordings();
    else renderReplayBar();
}

function connect() {
    const events = new EventSource('/api/events');
    events.addEventListener('open', () => {
        app.connected = true;
        $('#disconnected').hidden = true;
        renderState();
        renderDiagnostics();
        loadRecordings();
        loadBench();
        loadEnvironment();
    });
    events.addEventListener('error', () => {
        app.connected = false;
        $('#disconnected').hidden = false;
        renderState();
        renderDiagnostics();
    });
    events.addEventListener('state', (event) => {
        const before = app.state.job;
        app.state = JSON.parse(event.data);
        if (!app.state.job) app.errors.stop = null;
        else if (!before) openDock(true);
        renderState();
        if (before && !app.state.job && before.kind === 'bench') loadBench();
        if (before && !app.state.job && before.kind === 'install') runDiagnostics();
    });
    events.addEventListener('backlog', (event) => {
        app.logs = JSON.parse(event.data);
        renderOutput();
    });
    events.addEventListener('log', event => addLine(JSON.parse(event.data)));
    events.addEventListener('recordings', scheduleRecordings);
}

// ---------------------------------------------------------------- start

function translatePage() {
    document.documentElement.lang = language;
    for (const node of $$('[data-i18n]')) node.textContent = t(node.dataset.i18n);
    for (const node of $$('[data-i18n-placeholder]')) node.placeholder = t(node.dataset.i18nPlaceholder);
    for (const node of $$('[data-i18n-aria-label]')) node.setAttribute('aria-label', t(node.dataset.i18nAriaLabel));
    for (const button of $$('.lang-button')) button.setAttribute('aria-pressed', String(button.dataset.lang === language));
}

function renderAll() {
    translatePage();
    showView();
    renderRecent();
    renderEnvironment();
    renderBench();
    renderDiagnostics();
    renderOutput();
    renderRecordings();
    renderState();
}

for (const button of $$('.lang-button')) {
    button.addEventListener('click', () => {
        language = button.dataset.lang;
        localStorage.setItem(LANGUAGE_KEY, language);
        renderAll();
    });
}

renderAll();
connect();
runDiagnostics();
