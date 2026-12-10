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
    recordings: [],
    recordingsLoaded: false,
    readingReports: false,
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
    $('#environment-edit').hidden = !config;
    setMessage($('#environment-message'), app.errors.environment ? errorText(app.errors.environment) : null, 'error');
}

function showEnvironmentForm(show) {
    const form = $('#environment-form');
    form.hidden = !show;
    $('#environment-edit').setAttribute('aria-expanded', String(show));
    if (!show) return;
    const config = app.environment;
    form.elements.width.value = config.window.width;
    form.elements.height.value = config.window.height;
    form.elements.locale.value = config.locale;
    form.elements.timezone.value = config.timezone;
    form.elements.colorScheme.value = config.colorScheme;
    app.errors.environment = null;
    renderEnvironment();
    form.elements.width.focus();
}

$('#environment-edit').addEventListener('click', () => showEnvironmentForm($('#environment-form').hidden));
$('#environment-cancel').addEventListener('click', () => {
    showEnvironmentForm(false);
    $('#environment-edit').focus();
});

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
        showEnvironmentForm(false);
        $('#environment-edit').focus();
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

    let saved;
    if (recording.saved === 'same') saved = el('span', { className: 'saved', text: `✓ ${t('replay.saved')}` });
    else if (recording.saved === 'different') saved = el('span', { className: 'saved different', text: t('replay.savedDifferent') });
    else {
        saved = el('button', {
            type: 'button',
            className: 'link-button',
            dataset: { key: `save:${name}` },
            text: t('replay.save'),
            onclick: () => recordingAction(name, 'save'),
        });
    }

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
        el('button', {
            type: 'button',
            className: 'link-button',
            dataset: { key: `reveal:${name}` },
            text: t('replay.reveal'),
            onclick: () => recordingAction(name, 'reveal'),
        }),
        el('button', {
            type: 'button',
            className: 'link-button danger',
            dataset: { key: `trash:${name}` },
            text: t('replay.trash'),
            disabled: replayingIt(name) || app.pending.has(`trash:${name}`),
            onclick: () => {
                app.trashing = name;
                renderRecordings();
                focusKey(`trash-yes:${name}`);
            },
        }),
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
    $('#replay-loading').hidden = app.recordingsLoaded || Boolean(app.errors.recordings);
    $('#replay-empty').hidden = !app.recordingsLoaded || app.recordings.length > 0 || Boolean(app.errors.recordings);
    $('#recording-list').replaceChildren(...app.recordings.map(recordingRow));
    if (focused) {
        const again = $$('[data-key]').find(node => node.dataset.key === focused);
        if (again) again.focus();
    }
    const { job } = app.state;
    app.replayKey = `${job && job.kind === 'replay' ? job.current : ''}|${app.connected}`;
    renderReplayBar();
}

function renderReplayBar() {
    const total = app.recordings.length;
    const count = app.selected.size;
    const all = $('#replay-all');
    all.checked = total > 0 && count === total;
    all.indeterminate = count > 0 && count < total;
    all.disabled = total === 0;
    $('#replay-count').textContent = count === 1 ? t('replay.selectedOne') : t('replay.selected', { count });

    const { job } = app.state;
    const replaying = Boolean(job && job.kind === 'replay');
    $('#replay-run').hidden = replaying;
    $('#replay-stop').hidden = !replaying;
    $('#replay-stop').disabled = Boolean(job && job.stopping);
    $('#replay-run').disabled = !app.connected || count === 0 || Boolean(job) || app.pending.has('replay');

    let progress = null;
    if (replaying) {
        const recording = app.recordings.find(r => r.name === job.current);
        const current = recording ? recordingTitle(recording) : job.current;
        const names = job.names || [];
        if (job.stopping) progress = t('tests.stopping');
        else if (!job.current) progress = t('replay.starting');
        else if (names.length > 1) progress = t('replay.runningOf', { current, index: names.indexOf(job.current) + 1, total: names.length });
        else progress = t('replay.running', { current });
    }
    setMessage($('#replay-progress'), progress);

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

function cancelTrash(name) {
    app.trashing = null;
    renderRecordings();
    focusKey(`trash:${name}`);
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
    else focusKey(`trash:${name}`);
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
    app.selected = new Set(event.target.checked ? app.recordings.map(recording => recording.name) : []);
    for (const row of $$('.recording')) {
        const checkbox = $('input[type="checkbox"]', row);
        checkbox.checked = event.target.checked;
        row.classList.toggle('selected', event.target.checked);
    }
    renderReplayBar();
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
    try {
        await api('POST', '/api/jobs/stop');
    } catch (error) {
        app.errors.tests = error;
        renderTests();
    }
}

// ---------------------------------------------------------------- tests

function resultText(kind, result) {
    if (!result) return [t('tests.notRun'), ''];
    if (result.stopped) return [t('result.stopped'), ''];
    if (result.error) return [t('result.error'), 'failed'];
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

function renderTests() {
    const { job, results } = app.state;
    for (const row of $$('.task')) {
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
}

async function startTask(kind, options) {
    app.errors.tests = null;
    app.pending.add(kind);
    renderTests();
    try {
        await api('POST', `/api/jobs/${kind}`, options);
    } catch (error) {
        app.errors.tests = error;
    } finally {
        app.pending.delete(kind);
        renderTests();
    }
}

function benchOptions() {
    return { only: [...app.benchSelected], times: Number($('#bench-times').value) };
}

for (const row of $$('.task')) {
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
    $('.task[data-job="bench"] .run').focus();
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

function renderDiagnostics() {
    $('#diag-run').disabled = app.diagnosing || !app.connected;
    $('#diag-run').textContent = t(app.diagnosing ? 'diag.checking' : 'diag.check');
    const list = $('#diag-list');
    if (app.errors.diagnostics) {
        list.replaceChildren(el('li', { className: 'message message-error', text: errorText(app.errors.diagnostics) }));
        return;
    }
    list.replaceChildren(...(app.diagnostics || []).map((check) => {
        let fix = null;
        if (check.fix && check.fix.command) {
            fix = el('div', { className: 'diag-fix' }, [
                el('span', { text: t('diag.run') }),
                el('div', { className: 'command-line' }, [el('code', { text: check.fix.command }), copyButton(check.fix.command)]),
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
}

function addLine(entry) {
    app.logs.push(entry);
    if (app.logs.length > MAX_LINES) app.logs.shift();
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

// --------------------------------------------------------------- events

function renderState() {
    renderHeader();
    renderRecord();
    renderTests();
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
        renderState();
        if (before && !app.state.job && before.kind === 'bench') loadBench();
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
