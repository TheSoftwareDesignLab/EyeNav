/**
 * The tasks the control panel runs one at a time - replaying recordings, the
 * tests, the linters, the bench, installing what the setup check found
 * missing - as the commands the README gives for each, and what their output
 * says when they end.
 */
const path = require('node:path');
const { FrontError, recordingFile, latestBench } = require('./project');
const { INSTALLS, installSteps } = require('./install');

const MAX_TIMES = 20;

function times(value) {
    const n = Number(value ?? 1);
    if (!Number.isInteger(n) || n < 1 || n > MAX_TIMES) throw new FrontError('times-invalid');
    return n;
}

/** Tests run by Python's unittest: "Ran 144 tests" and then "OK" or "FAILED (failures=1, errors=2)". */
function summarizeUnittest(output) {
    const ran = /^Ran (\d+) tests?/m.exec(output);
    const failed = /^FAILED \(([^)]*)\)/m.exec(output);
    const count = (name) => Number((new RegExp(`${name}=(\\d+)`).exec(failed ? failed[1] : '') || [0, 0])[1]);
    const total = ran ? Number(ran[1]) : 0;
    const failures = count('failures') + count('errors');
    return { ok: Boolean(ran) && !failed && /^OK/m.test(output), total, failed: failures, passed: total - failures };
}

/** Tests run by node --test: "ℹ tests 214", "ℹ pass 214", "ℹ fail 0", "ℹ skipped 0". */
function summarizeNodeTests(output) {
    const count = (name) => Number((new RegExp(`^ℹ ${name} (\\d+)`, 'm').exec(output) || [0, 0])[1]);
    const total = count('tests');
    return { ok: total > 0 && count('fail') === 0, total, passed: count('pass'), failed: count('fail'), skipped: count('skipped') };
}

/** ESLint says "✖ 3 problems" when it finds any; Ruff "Found 3 errors." or "All checks passed!". */
function summarizeLint(output, codes) {
    const eslint = /✖ (\d+) problems?/.exec(output);
    const ruff = /Found (\d+) errors?/.exec(output);
    const problems = (eslint ? Number(eslint[1]) : 0) + (ruff ? Number(ruff[1]) : 0);
    return { ok: codes.every(code => code === 0), problems };
}

/** npm run replay: "3 of 4 recordings passed every run", or for one recording whether it exited cleanly. */
function summarizeReplay(output, codes, recordings) {
    const all = /^(\d+) of (\d+) recordings passed every run/m.exec(output);
    const reproduced = all ? Number(all[1]) : (codes[0] === 0 ? recordings : 0);
    return { ok: codes[0] === 0, recordings, reproduced };
}

/** The bench's own report of the run that just ended. */
function summarizeBench(paths, codes) {
    const last = latestBench(paths);
    const scenarios = last ? last.scenarios : [];
    return {
        ok: codes[0] === 0,
        scenarios: scenarios.length,
        reproduced: scenarios.filter(s => !s.error && s.runs > 0 && s.same === s.runs).length,
    };
}

/** Which of the things being installed had a step that failed. */
function summarizeInstall(steps, codes) {
    const failed = [...new Set(steps.filter((step, i) => codes[i] !== 0).map(step => step.for))];
    return { ok: failed.length === 0, failed };
}

/**
 * What a task runs: its steps (command, arguments, folder, and how the
 * output names it when that isn't the command itself), run in order
 * whatever the previous one's result, and how to read what they printed.
 * @param {string} kind - replay, backend-tests, node-tests, lint, bench, install
 * @param {Object} options - from the page
 * @param {ReturnType<typeof import('./project').projectPaths>} paths
 * @param {string[]} [benchNames] - the bench's scenario names, to check `only` against
 */
function defineJob(kind, options, paths, benchNames = []) {
    const node = process.execPath;
    const python = paths.python;
    switch (kind) {
        case 'replay': {
            const names = Array.isArray(options.names) ? options.names : [];
            if (!names.length) throw new FrontError('nothing-selected');
            const files = names.map(name => recordingFile(paths, name));
            return {
                steps: [{ command: node, args: [path.join(paths.repo, 'testing', 'replay.js'), ...files, '--times', String(times(options.times))], cwd: paths.repo }],
                summarize: (output, codes) => summarizeReplay(output, codes, files.length),
                names,
            };
        }
        case 'backend-tests': {
            const tests = options.only === 'hardening' ? ['tests.test_hardening'] : ['discover', '-s', 'tests', '-t', '.'];
            return {
                steps: [{ command: python, args: ['-m', 'unittest', ...tests], cwd: paths.backend }],
                summarize: summarizeUnittest,
            };
        }
        case 'node-tests':
            // Node expands the pattern itself, so this needs no shell, on Windows either.
            return {
                steps: [{ command: node, args: ['--test', 'testing/unit/*.test.js'], cwd: paths.repo }],
                summarize: summarizeNodeTests,
            };
        case 'lint':
            return {
                steps: [
                    { command: node, args: [path.join(paths.repo, 'node_modules', 'eslint', 'bin', 'eslint.js'), '.'], cwd: paths.repo },
                    { command: python, args: ['-m', 'ruff', 'check', '.'], cwd: paths.backend },
                ],
                summarize: summarizeLint,
            };
        case 'bench': {
            const only = Array.isArray(options.only) ? options.only : [];
            if (only.some(name => !benchNames.includes(name))) throw new FrontError('unknown-scenario');
            if (options.only && !only.length) throw new FrontError('nothing-selected');
            const args = [path.join(paths.repo, 'testing', 'evaluation', 'bench', 'run.js'), '--times', String(times(options.times))];
            if (only.length && only.length < benchNames.length) args.push('--only', only.join(','));
            return {
                steps: [{ command: node, args, cwd: paths.repo }],
                summarize: (output, codes) => summarizeBench(paths, codes),
            };
        }
        case 'install': {
            // Ids of the setup check's checks (diagnostics.js), as install.js names them.
            const ids = Array.isArray(options.ids) ? options.ids : [];
            if (!ids.length) throw new FrontError('nothing-selected');
            if (ids.some(id => !Object.hasOwn(INSTALLS, id))) throw new FrontError('unknown-install');
            const steps = installSteps(ids, paths);
            return {
                steps,
                summarize: (output, codes) => summarizeInstall(steps, codes),
                names: ids,
            };
        }
        default:
            throw new FrontError('unknown-job', { status: 404 });
    }
}

module.exports = { defineJob, summarizeUnittest, summarizeNodeTests, summarizeLint, summarizeReplay, summarizeInstall };
