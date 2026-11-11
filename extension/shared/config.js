/**
 * Single source of truth, for the JS side, of values content.js,
 * background.js, panel.js and popup.js all need to agree on - the backend's
 * URL and the message-type string content.js and background.js use to talk
 * to each other. Before this file, both were repeated as literal strings
 * independently in four files: changing the backend's port meant hunting
 * down every occurrence, and a typo'd or renamed message type would break
 * the content.js <-> background.js relay silently, with no signal until it
 * was exercised live.
 *
 * NOT a complete single source of truth, though: manifest.json's
 * host_permissions also hardcodes "http://localhost:5001/*" separately -
 * JSON can't reference a JS constant, so that one has to be kept in sync
 * with EYENAV_BACKEND_URL below by hand if the backend's origin ever changes.
 *
 * Loaded as a plain script, not an ES module: content scripts and the
 * service worker can't share ES modules without a bundler, but they CAN
 * each load this same plain file - content.js via an extra item in
 * manifest.json's content_scripts.js array (which content.js also appears
 * in, so both share one global scope), background.js via importScripts(),
 * and panel.js/popup.js via an extra <script> tag loaded before them in
 * popup.html/sidepanel.html.
 */
const EYENAV_BACKEND_URL = 'http://localhost:5001';
const EYENAV_WEBSOCKET_URL = 'ws://localhost:5002/';
// Set in extension storage by environment/record.js (CLEAN_ENVIRONMENT_FLAG
// in environment/launch.js, same name) when EyeNav runs in the clean
// recording environment, where closing the window is what ends a recording.
const EYENAV_CLEAN_ENVIRONMENT_FLAG = 'eyenavCleanEnvironment';
const EYENAV_MESSAGE_TYPES = {
    REPORT: 'EYENAV_REPORT',
    GET_VIEWPORT: 'EYENAV_GET_VIEWPORT',
    PAGE_MOVED: 'EYENAV_PAGE_MOVED',
    SESSION_STARTED: 'EYENAV_SESSION_STARTED',
    SESSION_STOPPED: 'EYENAV_SESSION_STOPPED',
    // content.js asking background.js whether a session is recording, and
    // background.js telling every page when that changes.
    GET_RECORDING: 'EYENAV_GET_RECORDING',
    RECORDING_CHANGED: 'EYENAV_RECORDING_CHANGED',
    // A popup or side panel telling background.js what /status just said.
    RECORDING_STATE: 'EYENAV_RECORDING_STATE',
};

/**
 * The two surfaces that can drive a session, keyed by the capture mode each
 * STARTS sessions in (what initEyeNavPanel receives):
 *  - modes: the active-session capture modes the surface drives itself
 *    (shows the Stop button for). A running session in any mode not listed
 *    belongs to the OTHER surface, so this one blocks its own Play button
 *    instead of competing with it. 'all' belongs to the side panel since it
 *    includes eye tracking + voice, which is what that panel's live voice
 *    visualization is for.
 *  - runningMessageKey / runningMessage: what the OTHER surface shows while
 *    a session of these modes is running (locale key, plus the English
 *    fallback), naming where to stop it. One table, so who-drives-what and
 *    what-to-tell-the-user can't drift apart.
 */
const EYENAV_SURFACES = {
    eye_voice: {
        modes: ['eye_voice', 'all'],
        runningMessageKey: 'sessionRunningEyeVoice',
        runningMessage: 'An Eye tracking + Voice session is running. Stop it from the side panel before starting another.',
    },
    mouse_keyboard: {
        modes: ['mouse_keyboard'],
        runningMessageKey: 'sessionRunningMouseKeyboard',
        runningMessage: 'A Mouse + Keyboard session is running. Stop it from the extension popup before starting another.',
    },
};
