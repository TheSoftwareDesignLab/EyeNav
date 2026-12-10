// Only rules that point at certain mistakes: names that aren't defined, and
// variables, functions and imports that are never used. No formatting or style.
const globals = require('globals');

// The extension's files are plain scripts that share one global scope per
// page (manifest.json's content_scripts, the <script> tags of popup.html and
// sidepanel.html, importScripts in background.js): what one of them defines
// for the others to use.
const FROM_CONFIG = [
    'EYENAV_BACKEND_URL', 'EYENAV_WEBSOCKET_URL', 'EYENAV_CLEAN_ENVIRONMENT_FLAG', 'EYENAV_MESSAGE_TYPES', 'EYENAV_SURFACES',
];
const FROM_LOCATOR = ['clickedElement', 'describeClickTarget', 'describeElement', 'getXPath'];
const FROM_PANEL = ['loadEyeNavLocale', 'applyEyeNavTranslations', 'mergeEyeNavStrings', 'initEyeNavPanel'];
// What locator.test.js calls inside its pages, where it loads locator.js and
// the deep selector library the replay uses.
const IN_LOCATOR_TEST_PAGES = [
    ...FROM_LOCATOR, 'absoluteXPath', 'isRendered', 'looksGenerated', 'outermostHost', 'querySelectorShadowDom',
];

const readonly = (names) => Object.fromEntries(names.map(name => [name, 'readonly']));

/** The two rules; `provided` are the names a file defines for the others, which it doesn't use itself. */
function rules(provided = []) {
    // A `catch (error)` that ignores the error, and `const { a, ...rest } = x`
    // to copy x without a, are not mistakes.
    const unused = { caughtErrors: 'none', ignoreRestSiblings: true };
    if (provided.length) unused.varsIgnorePattern = `^(${provided.join('|')})$`;
    return { 'no-undef': 'error', 'no-unused-vars': ['error', unused] };
}

module.exports = [
    { ignores: ['**/node_modules/', '**/venv/', 'testing/reports/', 'backend/'] },
    {
        files: ['**/*.js'],
        languageOptions: { ecmaVersion: 'latest', sourceType: 'commonjs', globals: globals.node },
        rules: rules(),
    },

    // The extension
    {
        files: ['extension/**/*.js'],
        languageOptions: { sourceType: 'script', globals: { ...globals.browser, ...globals.webextensions } },
    },
    { files: ['extension/shared/config.js'], rules: rules(FROM_CONFIG) },
    { files: ['extension/locator.js'], rules: rules(FROM_LOCATOR) },
    {
        files: ['extension/shared/panel.js'],
        languageOptions: { globals: readonly(FROM_CONFIG) },
        rules: rules(FROM_PANEL),
    },
    { files: ['extension/content.js'], languageOptions: { globals: readonly([...FROM_CONFIG, ...FROM_LOCATOR]) } },
    {
        files: ['extension/background.js'],
        languageOptions: { globals: { ...globals.serviceworker, ...readonly(FROM_CONFIG) } },
    },
    { files: ['extension/popup/popup.js'], languageOptions: { globals: readonly([...FROM_CONFIG, ...FROM_PANEL]) } },
    { files: ['extension/sidepanel/sidepanel.js'], languageOptions: { globals: readonly(FROM_PANEL) } },

    // Node scripts with functions that run inside a page (driver.execute, page.evaluate)
    {
        files: ['testing/features/web/step_definitions/step.js', 'testing/evaluation/**/*.js'],
        languageOptions: { globals: { ...globals.node, ...globals.browser } },
    },
    {
        files: ['testing/unit/locator.test.js'],
        languageOptions: { globals: { ...globals.node, ...globals.browser, ...readonly(IN_LOCATOR_TEST_PAGES) } },
    },
    // The control panel's page (interface/front/server.js serves it).
    {
        files: ['interface/front/public/**/*.js'],
        languageOptions: { sourceType: 'module', globals: globals.browser },
    },

    // record.js and the bench run functions in EyeNav's service worker and popup.
    { files: ['environment/record.js', 'testing/evaluation/bench/run.js'], languageOptions: { globals: { ...globals.node, ...globals.browser, chrome: 'readonly' } } },
];
