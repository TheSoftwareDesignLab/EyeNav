// Shared constants (backend URL, the EYENAV_REPORT message-type string)
// this file and content.js both need to agree on - see shared/config.js.
importScripts('shared/config.js');

// chrome.sidePanel.setPanelBehavior persists per extension independently of
// this code: a browser where openPanelOnActionClick was ever set to true keeps
// it until something sets it back. This explicitly sets it to false so the
// toolbar icon opens the popup (see manifest.json's
// action.default_popup), and the side panel only opens when popup.js calls
// chrome.sidePanel.open() after the user picks eye tracking + voice mode.
chrome.sidePanel
  .setPanelBehavior({ openPanelOnActionClick: false })
  .catch((error) => console.error(error));

// Relays content.js's calls to the EyeNav backend. content.js runs in the
// context of whatever page it's injected into, and Chrome's Private Network
// Access policy blocks a page-context fetch() to a loopback address like
// localhost:5001 - even with host_permissions for it - with "Permission was
// denied for this request to access the `loopback` address space". The
// background service worker runs in the extension's own context instead
// (not tied to any page's origin), which isn't subject to that restriction,
// so it makes the actual request on content.js's behalf.

// The only endpoints content.js reports to. Anything else is refused here, so
// a relayed message can't reach /start or /stop, or - via an endpoint like
// "@other.host/" - turn the URL below into a request to a different host.
const REPORT_ENDPOINTS = new Set([
  '/tag-info', '/input-info', '/key-info', '/history-info', '/viewport-info', '/select-info', '/scroll-info', '/drag-info',
]);

// Whether a session is recording, which decides whether anything is sent to
// the backend at all. Play and Stop in the popup or side panel say so
// (SESSION_STARTED, SESSION_STOPPED), and every page's content.js is told, so
// it does nothing while nothing records. Kept in chrome.storage.session, which
// outlives this worker being stopped between events, but not the browser or
// the extension restarting: the state is then unknown, and the first thing
// that needs it asks the backend, once - an extension reloaded in the middle
// of a session goes on recording.
const RECORDING_KEY = 'eyenav-recording';

/** True or false once this worker knows; undefined until then. */
let recording;

/** The one lookup of an unknown state, shared by whatever needs it meanwhile. */
let findingOutRecording = null;

function isRecording() {
  if (recording !== undefined) return Promise.resolve(recording);
  if (!findingOutRecording) findingOutRecording = findOutRecording();
  return findingOutRecording;
}

async function findOutRecording() {
  const stored = (await chrome.storage.session.get(RECORDING_KEY))[RECORDING_KEY];
  // A Play or Stop that came meanwhile is newer than anything looked up here.
  if (recording === undefined && typeof stored === 'boolean') recording = stored;
  if (recording !== undefined) return recording;

  // A backend that doesn't answer has no session recording.
  const active = await fetch(`${EYENAV_BACKEND_URL}/status`)
    .then((response) => (response.ok ? response.json() : null))
    .then((status) => Boolean(status && status.sessionActive))
    .catch(() => false);
  if (recording === undefined) {
    recording = active;
    chrome.storage.session.set({ [RECORDING_KEY]: active });
  }
  return recording;
}

// How long after a Play the backend may still be starting its session (the
// first start loads the voice and eye tracking modules). Until then a /status
// answer that nothing records is not believed: it may have been asked before
// the session existed, and believing it would stop the recording just begun.
const PLAY_GRACE_MS = 15000;
let playedAt = 0;

/**
 * What a popup or side panel just read from /status, as it does every 2 s:
 * turns recording on or off when it says otherwise, without touching the
 * session's tabs, which only a Play starts following.
 */
function followStatus(active) {
  if (active === recording) return;
  if (!active && Date.now() - playedAt < PLAY_GRACE_MS) return;
  setRecording(active);
}

/** Play or Stop: remembered, and told to every page. */
function setRecording(value) {
  recording = value;
  chrome.storage.session.set({ [RECORDING_KEY]: value });
  if (!value) forgetTabHistories();
  chrome.tabs.query({}).then((tabs) => tabs.forEach((tab) => {
    // A tab where content.js doesn't run (chrome://, the Web Store) can't answer.
    chrome.tabs.sendMessage(tab.id, { type: EYENAV_MESSAGE_TYPES.RECORDING_CHANGED, recording: value })
      .catch(() => {});
  }));
}

// What pages report and what the browser does to them (navigations),
// handled one at a time in the order it arrives here. content.js sends each
// report at once, without waiting for the one before (a click that loads
// another page would end the page first), and handling one waits on things -
// whether a session records, the session's tabs, the backend's answer - that
// can take longer for one than for the next. A click always arrives before
// the page it loads, so in this order the new page's address is written
// after the click; handled each on its own, it got ahead of it.
let inArrivalOrder = Promise.resolve();

/** Runs `task` once everything that arrived before it has been handled. */
function afterWhatArrivedBefore(task) {
  inArrivalOrder = inArrivalOrder.then(task).catch((error) => console.error('EyeNav: could not record:', error));
  return inArrivalOrder;
}

function relayReportToBackend(message, sender, sendResponse) {
  if (!REPORT_ENDPOINTS.has(message.endpoint)) {
    sendResponse({ success: false, error: `Endpoint not allowed: ${message.endpoint}` });
    return;
  }

  afterWhatArrivedBefore(() => isRecording()
    .then((active) => {
      if (!active) {
        // Not an error: the backend would drop it too. Reported as accepted
        // so content.js doesn't log every click outside a session as a failure.
        sendResponse({ success: true, ok: true, data: { status: 'No session is recording' } });
        return;
      }
      // Anything a page reports happened in its tab: if the replay would be
      // in another one by then, the switch is recorded first.
      const tabId = sender && sender.tab ? sender.tab.id : undefined;
      return (tabId === undefined ? Promise.resolve() : actingIn(tabId))
        .then(() => postReport(message, sendResponse));
    })
    .catch((error) => sendResponse({ success: false, error: String(error && error.message || error) })));
}

// Everything sent to the backend - what pages report, and the Back, Forward
// and tab steps worked out here - one request at a time, each after the
// backend answered the one before. The backend handles requests in threads
// of its own, so two sent together could be written to the .feature in
// either order.
let backendRequests = Promise.resolve();

// How long the backend gets to answer one. It answers in milliseconds; one
// that never answers would otherwise hold every step after it, from every
// tab, for the rest of the session.
const BACKEND_TIMEOUT_MS = 5000;

function postToBackend(endpoint, data) {
  const posted = backendRequests.then(() => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), BACKEND_TIMEOUT_MS);
    return fetch(`${EYENAV_BACKEND_URL}${endpoint}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
      signal: controller.signal,
    })
      .then((response) => response.json().then((body) => ({ ok: response.ok, data: body })))
      .catch((error) => {
        if (controller.signal.aborted) throw new Error(`The backend did not answer ${endpoint} in ${BACKEND_TIMEOUT_MS / 1000} s`);
        throw error;
      })
      .finally(() => clearTimeout(timer));
  });
  backendRequests = posted.catch(() => {});
  return posted;
}

function postReport(message, sendResponse) {
  return postToBackend(message.endpoint, message.data)
    .then(({ ok, data }) => sendResponse({ success: true, ok, data }))
    .catch((error) => sendResponse({ success: false, error: String(error && error.message || error) }));
}

// The messages that turn recording on or off, which only the popup and the
// side panel send.
const FROM_EXTENSION_PAGES_ONLY = new Set([
  EYENAV_MESSAGE_TYPES.SESSION_STARTED, EYENAV_MESSAGE_TYPES.SESSION_STOPPED, EYENAV_MESSAGE_TYPES.RECORDING_STATE,
]);

/**
 * Whether a message comes from one of this extension's own pages (popup,
 * side panel). content.js is this extension too, but it runs inside web
 * pages: its sender's url is the page's, so a page that got content.js to
 * send one of these couldn't start or stop a recording.
 * @param {chrome.runtime.MessageSender} sender
 */
function fromExtensionPage(sender) {
  return Boolean(sender && sender.id === chrome.runtime.id &&
    typeof sender.url === 'string' && sender.url.startsWith(chrome.runtime.getURL('')));
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message && FROM_EXTENSION_PAGES_ONLY.has(message.type) && !fromExtensionPage(sender)) return false;

  if (message && message.type === EYENAV_MESSAGE_TYPES.PAGE_MOVED) {
    if (sender.tab) pageMovedAt.set(sender.tab.id, Date.now());
    return false;
  }
  if (message && message.type === EYENAV_MESSAGE_TYPES.SESSION_STARTED) {
    playedAt = Date.now();
    setRecording(true);
    if (typeof message.tabId === 'number') {
      startSessionTabs(message.tabId);
      startTabHistory(message.tabId);
    }
    return false;
  }
  if (message && message.type === EYENAV_MESSAGE_TYPES.SESSION_STOPPED) {
    setRecording(false);
    return false;
  }
  if (message && message.type === EYENAV_MESSAGE_TYPES.RECORDING_STATE) {
    followStatus(message.recording === true);
    return false;
  }
  if (message && message.type === EYENAV_MESSAGE_TYPES.GET_RECORDING) {
    isRecording().then((value) => sendResponse({ recording: value }));
    return true; // answered once the state is known
  }
  if (!message || message.type !== EYENAV_MESSAGE_TYPES.REPORT) return false;

  relayReportToBackend(message, sender, sendResponse);
  return true; // keep the message channel open for the async sendResponse above
});

// ------------------------------------------------ the browser's Back and Forward
//
// A move back or forward through a tab's history is recorded here, where
// every way of asking the browser for it ends up - the toolbar buttons, a
// trackpad swipe, a mouse's side buttons, Cmd+[ / Cmd+], the Back button's
// list - whatever page is being left: a PDF or a page still loading
// included, where content.js can't report anything. Chrome marks such a
// navigation "forward_back" without saying which way it went, so each tab's
// list of visited addresses is kept to tell. content.js says when the page
// made the move itself (history.back() from its own "Back" button), which
// the recorded click that ran it already replays.
//
// The lists are only kept while a session records: they start at Play with
// the address the session starts on, which the replay starts on too, and are
// forgotten at Stop. Nothing about the tabs is kept outside a session.

// chrome.storage.session keeps the lists while Chrome stops and restarts this
// worker between events, as it does after a few idle seconds.
const TAB_HISTORY_KEY = 'eyenav-tab-history-';

// Addresses kept per tab: a Back or Forward further than this many pages in
// one move is not told apart.
const MAX_TAB_HISTORY = 50;

// How long after content.js says the page moved by itself that move is
// expected to reach the browser.
const PAGE_MOVE_GRACE_MS = 3000;

/** tabId -> when its page last moved through its history by itself. */
const pageMovedAt = new Map();

/** tabId -> the promise of its last handled navigation, so they run one at a time. */
const tabQueues = new Map();

function readTabHistory(tabId) {
  const key = TAB_HISTORY_KEY + tabId;
  return chrome.storage.session.get(key).then((stored) => stored[key] || { urls: [], index: -1 });
}

function writeTabHistory(tabId, history) {
  return chrome.storage.session.set({ [TAB_HISTORY_KEY + tabId]: history });
}

/** Runs `task` after the tab's earlier navigations are handled, one at a time. */
function queueTabHistory(tabId, task) {
  const queued = (tabQueues.get(tabId) || Promise.resolve())
    .then(task)
    .catch((error) => console.error('EyeNav: could not follow a navigation:', error));
  tabQueues.set(tabId, queued);
  return queued;
}

/** Play: the tab's list starts at the page the session starts on. */
function startTabHistory(tabId) {
  return queueTabHistory(tabId, async () => {
    const tab = await chrome.tabs.get(tabId);
    await writeTabHistory(tabId, { urls: tab.url ? [tab.url] : [], index: tab.url ? 0 : -1 });
  });
}

/** Stop: every tab's list is forgotten. */
async function forgetTabHistories() {
  try {
    const stored = await chrome.storage.session.get(null);
    const keys = Object.keys(stored).filter((key) => key.startsWith(TAB_HISTORY_KEY));
    if (keys.length) await chrome.storage.session.remove(keys);
  } catch (error) {
    console.error('EyeNav: could not forget the tabs\' addresses:', error);
  }
}

/**
 * How many entries a move back or forward to `url` went: negative back,
 * positive forward, to the nearest entry with that address. One step back
 * if it isn't in the list (visited before the session started).
 */
function historyMove(history, url) {
  for (let distance = 1; distance <= history.urls.length; distance++) {
    if (history.urls[history.index - distance] === url) return -distance;
    if (history.urls[history.index + distance] === url) return distance;
  }
  return -1;
}

function reportToBackend(endpoint, data) {
  return isRecording()
    .then((active) => active && postToBackend(endpoint, data))
    .catch((error) => console.error(`EyeNav: could not report ${endpoint}:`, error));
}

// How Chrome marks (transitionType) a page asked for from the browser itself
// rather than the page: an address or a search typed in the address bar, a
// bookmark.
const ADDRESS_BAR_TRANSITIONS = new Set(['typed', 'generated', 'keyword', 'keyword_generated', 'auto_bookmark']);

/**
 * The step for what the browser did to the page by itself, which nothing on
 * the page can report: its reload button (F5, Cmd+R) - a page reloading
 * itself from a script is a "link" with "client_redirect" instead, which the
 * click that ran it already replays - or an address typed in the address bar
 * or a bookmark. Only web addresses: the replay can't open the browser's own
 * pages (chrome://, about:) the same way.
 * @param {Object} details - a chrome.webNavigation event's details
 * @returns {?{action: string, url?: string}} what /page-info gets, or null
 */
function browserNavigationStep(details) {
  if (details.transitionType === 'reload') return { action: 'reload' };
  if (ADDRESS_BAR_TRANSITIONS.has(details.transitionType) && /^https?:\/\//.test(details.url)) {
    return { action: 'navigate', url: details.url };
  }
  return null;
}

/**
 * Whether the replay has `tabId`: the tab the session started in, or one a
 * link opened from it. A tab opened by hand isn't in the replay, so what is
 * done in it isn't recorded. Before a session has tabs (the extension was
 * reloaded in the middle of one), every tab counts.
 */
async function isSessionTab(tabId) {
  const tabs = (await chrome.storage.session.get(SESSION_TABS_KEY))[SESSION_TABS_KEY];
  return !tabs || tabs.open.includes(tabId);
}

/**
 * What a navigation records while a session does: the browser's own step,
 * if it was one (recordBrowserStep), then the address the page is at, which
 * the replay checks it got to too (recordAddress).
 * @param {Object} details - a chrome.webNavigation event's details
 */
async function recordHistoryNavigation(details) {
  if (!(await isRecording())) return;
  await recordBrowserStep(details);
  await recordAddress(details);
}

// Query and fragment parameters whose value is a secret, or one that only
// holds for one visit: a password a form sent by GET, a sign-in code (OAuth's
// code and state, an access token in the fragment), a reset or session token.
// Their value never leaves the browser: the recording writes * instead, and
// the replay takes any value there (HIDDEN_VALUE in step.js).
const SECRET_PARAMETERS = /^(password|passwd|pass|pwd|otp|code|state|nonce|token|access_token|id_token|refresh_token|auth|session|sessionid|session_id|sid|key|api_key|apikey|secret|signature|sig)$/i;
const HIDDEN_VALUE = '*';

/** `address` with the value of every secret parameter, in its query or its fragment, replaced by HIDDEN_VALUE. */
function withoutSecrets(address) {
  const url = new URL(address);
  const hide = (parameters) => {
    const secret = [...new Set(parameters.keys())].filter((name) => SECRET_PARAMETERS.test(name));
    secret.forEach((name) => parameters.set(name, HIDDEN_VALUE));
    return secret.length > 0;
  };
  const query = new URLSearchParams(url.search);
  if (hide(query)) url.search = query.toString();
  if (url.hash.includes('=')) {
    const fragment = new URLSearchParams(url.hash.slice(1));
    if (hide(fragment)) url.hash = fragment.toString();
  }
  return url.href;
}

/**
 * Records the address a page went to - by a link, a form, Back, Forward,
 * an address typed, a single-page app changing it - in the tab the replay is
 * acting on. A tab loading in the background (a link opened with Cmd+click
 * before the replay is back in it, a tab opened by hand) is not where the
 * replay is, so it isn't checked there. Web addresses only, like the rest,
 * and without the values of secret parameters (withoutSecrets).
 * @param {Object} details - a chrome.webNavigation event's details
 */
async function recordAddress(details) {
  if (!/^https?:\/\//.test(details.url)) return;
  // In order with the updates to the session's tabs, so a tab a link just
  // opened is already the current one.
  const isCurrent = await queueSessionTabs(async () => {
    const tabs = (await chrome.storage.session.get(SESSION_TABS_KEY))[SESSION_TABS_KEY];
    return !tabs || tabs.current === details.tabId;
  });
  if (isCurrent) await reportToBackend('/address-info', { url: withoutSecrets(details.url) });
}

/**
 * Keeps the tab's list of addresses in step with a navigation, and records
 * it if it was the browser's own Back, Forward or reload, or an address
 * typed in the address bar (browserNavigationStep).
 * @param {Object} details - a chrome.webNavigation event's details
 */
async function recordBrowserStep(details) {
  const history = await readTabHistory(details.tabId);
  const qualifiers = details.transitionQualifiers || [];

  if (!qualifiers.includes('forward_back')) {
    if (details.transitionType !== 'reload') {
      history.urls = history.urls.slice(0, history.index + 1).concat(details.url).slice(-MAX_TAB_HISTORY);
      history.index = history.urls.length - 1;
    }
    await writeTabHistory(details.tabId, history);
    const step = browserNavigationStep(details);
    if (step && await isSessionTab(details.tabId)) {
      await actingIn(details.tabId);
      await reportToBackend('/page-info', step);
    }
    return;
  }

  const moved = historyMove(history, details.url);
  const index = history.index + moved;
  if (index >= 0 && index < history.urls.length) {
    history.index = index;
  } else {
    // Moved past what was seen: carry on from here.
    history.urls = [details.url];
    history.index = 0;
  }
  await writeTabHistory(details.tabId, history);

  const pageMovedTime = pageMovedAt.get(details.tabId);
  const movedByPage = pageMovedTime !== undefined && Date.now() - pageMovedTime < PAGE_MOVE_GRACE_MS;
  pageMovedAt.delete(details.tabId);
  if (movedByPage || !(await isSessionTab(details.tabId))) return;

  await actingIn(details.tabId);
  const direction = moved < 0 ? 'back' : 'forward';
  for (let step = 0; step < Math.abs(moved); step++) {
    await reportToBackend('/history-info', { direction });
  }
}

function handleHistoryNavigation(details) {
  if (details.frameId !== 0) return Promise.resolve();
  return afterWhatArrivedBefore(() => queueTabHistory(details.tabId, () => recordHistoryNavigation(details)));
}

// Navigations to another document, and within one (a single-page app's
// pushState, a #fragment) - Back and Forward can go through either.
chrome.webNavigation.onCommitted.addListener(handleHistoryNavigation);
chrome.webNavigation.onHistoryStateUpdated.addListener(handleHistoryNavigation);
chrome.webNavigation.onReferenceFragmentUpdated.addListener(handleHistoryNavigation);

// ------------------------------------------------------------------ tabs
//
// A recording can go through more than one tab: a link that opens one
// (target="_blank", window.open), closing it, going back to an earlier one.
// The replay follows a tab a link opens by itself - it acts on the newest
// tab, as WebdriverIO's DevTools driver does (testing/features/web/support/
// hooks.js) - so only what it can't know is recorded: a tab closing, and a
// switch to another tab whenever what happens next is somewhere the replay
// wouldn't be. Tabs are numbered in the order they opened, among those still
// open, which is also the order the replay's browser lists them in. Only the
// tab the session started in and the tabs opened from those count: the
// replay has no other (one that was already open, one opened by hand).

const SESSION_TABS_KEY = 'eyenav-session-tabs';

/** The session's tab updates, one at a time in the order they happened. */
let sessionTabsQueue = Promise.resolve();

function queueSessionTabs(task) {
  sessionTabsQueue = sessionTabsQueue
    .then(task)
    .catch((error) => console.error('EyeNav: could not follow the tabs:', error));
  return sessionTabsQueue;
}

/** A new session's tabs: the one it started in, which the replay starts in too. */
function startSessionTabs(tabId) {
  return queueSessionTabs(() => chrome.storage.session.set({ [SESSION_TABS_KEY]: { open: [tabId], current: tabId } }));
}

/**
 * Applies `update` to the session's tabs - { open: tab ids in the order they
 * opened, current: the tab the replay would be acting on } - and saves them.
 * Nothing happens before a session has started.
 */
function updateSessionTabs(update) {
  return queueSessionTabs(async () => {
    const stored = await chrome.storage.session.get(SESSION_TABS_KEY);
    const tabs = stored[SESSION_TABS_KEY];
    if (!tabs) return;
    await update(tabs);
    await chrome.storage.session.set({ [SESSION_TABS_KEY]: tabs });
  });
}

/** A tab a session tab opened is one too, and the replay moves to it by itself. */
function tabOpened({ sourceTabId, tabId }) {
  return updateSessionTabs((tabs) => {
    if (!tabs.open.includes(sourceTabId) || tabs.open.includes(tabId)) return;
    tabs.open.push(tabId);
    tabs.current = tabId;
  });
}

/**
 * Records a session tab closing, unless it was the last one: after it there
 * is nothing left to replay. The replay then goes on in the tab it was in,
 * or in the first tab left if it closed that one ("I close tab" in step.js).
 */
function tabClosed(tabId) {
  return updateSessionTabs(async (tabs) => {
    const index = tabs.open.indexOf(tabId);
    if (index < 0) return;
    tabs.open.splice(index, 1);
    if (!tabs.open.length) return;
    await reportToBackend('/tab-info', { action: 'close', tab: index + 1 });
    if (tabs.current === tabId) tabs.current = tabs.open[0];
  });
}

/**
 * Before what happened in `tabId` is recorded: a switch to that tab, if the
 * replay would be acting on another one by then.
 */
function actingIn(tabId) {
  return updateSessionTabs(async (tabs) => {
    if (tabs.current === tabId || !tabs.open.includes(tabId)) return;
    await reportToBackend('/tab-info', { action: 'switch', tab: tabs.open.indexOf(tabId) + 1 });
    tabs.current = tabId;
  });
}

// In the order things arrive, like what pages report (afterWhatArrivedBefore):
// a tab a page's own button closes is closed after that click, not before.
chrome.webNavigation.onCreatedNavigationTarget.addListener((details) => afterWhatArrivedBefore(() => tabOpened(details)));

// Brought to the front, even if nothing is done in it until a voice command.
chrome.tabs.onActivated.addListener(({ tabId }) => afterWhatArrivedBefore(() => actingIn(tabId)));

chrome.tabs.onRemoved.addListener((tabId) => {
  tabQueues.delete(tabId);
  pageMovedAt.delete(tabId);
  chrome.storage.session.remove(TAB_HISTORY_KEY + tabId);
  afterWhatArrivedBefore(() => tabClosed(tabId));
});
