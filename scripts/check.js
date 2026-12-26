'use strict';

// Fast, dependency-free repository checks for local development and CI.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { verifyVersionParity } = require('./package');

const ROOT_DIR = path.resolve(__dirname, '..');
const MANIFEST_PATH = path.join(ROOT_DIR, 'manifest.json');

const REQUIRED_ORDER = {
  main: [
    'src/shared/defaults.js',
    'src/inject/comet-diagnostics.js',
    'src/inject/comet.js',
    'src/inject/relay.js',
    'src/inject/relay-metadata.js',
    'src/inject/relay-classify.js',
    'src/inject/bridge.js',
    'src/inject/dom-surface.js',
    'src/inject/dom-suggested.js',
    'src/inject/dom-sponsored.js',
    'src/inject/dom-metadata.js',
    'src/inject/ui.js',
    'src/inject/probe-popup.js',
    'src/inject/probe.js',
    'src/inject/fold-config.js',
    'src/inject/fold-verdict.js',
    'src/inject/fold-observer.js',
    'src/inject/fold-components.js',
    'src/inject/fold.js',
  ],
  isolated: [
    'src/shared/defaults.js',
    'src/content/content.js',
    'src/perf/perf.js',
  ],
  background: [
    'src/shared/defaults.js',
    'src/background/background.js',
  ],
};

function readManifest(rootDir = ROOT_DIR) {
  const manifestPath = path.join(rootDir, 'manifest.json');
  return JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
}

function flattenedManifestFiles(manifest) {
  const files = [];
  for (const script of manifest.content_scripts || []) {
    files.push(...(script.js || []), ...(script.css || []));
  }
  files.push(manifest.background?.service_worker);
  files.push(...(manifest.background?.scripts || []));
  files.push(manifest.action?.default_popup);
  files.push(manifest.options_ui?.page);
  return files.filter(Boolean);
}

function validateManifest(manifest, rootDir = ROOT_DIR) {
  const errors = [];
  const files = flattenedManifestFiles(manifest);

  for (const file of files) {
    if (!fs.existsSync(path.join(rootDir, file))) {
      errors.push(`manifest references missing file: ${file}`);
    }
  }

  const contentScripts = manifest.content_scripts || [];
  const main = contentScripts.find((entry) => entry.world === 'MAIN');
  const isolated = contentScripts.find((entry) => entry.world !== 'MAIN');
  const background = manifest.background || {};

  const assertOrder = (actual, expected, label) => {
    const positions = new Map((actual || []).map((file, index) => [file, index]));
    for (let i = 0; i < expected.length; i += 1) {
      if (!positions.has(expected[i])) {
        errors.push(`${label} is missing required file: ${expected[i]}`);
      }
      if (i > 0 && positions.has(expected[i - 1]) && positions.has(expected[i]) &&
          positions.get(expected[i - 1]) >= positions.get(expected[i])) {
        errors.push(`${label} load order is invalid: ${expected[i - 1]} must precede ${expected[i]}`);
      }
    }
  };

  assertOrder(main?.js, REQUIRED_ORDER.main, 'MAIN content script');
  assertOrder(isolated?.js, REQUIRED_ORDER.isolated, 'isolated content script');
  assertOrder(background.scripts, REQUIRED_ORDER.background, 'background scripts');

  if (main?.run_at !== 'document_start' || main?.world !== 'MAIN') {
    errors.push('MAIN content script must run at document_start in MAIN world');
  }
  if (isolated?.run_at !== 'document_idle' || isolated?.world === 'MAIN') {
    errors.push('isolated content script must run at document_idle outside MAIN world');
  }

  return errors;
}

function checkJavaScriptSyntax(rootDir = ROOT_DIR) {
  const sourceRoot = path.join(rootDir, 'src');
  const files = [];
  const visit = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(fullPath);
      else if (entry.name.endsWith('.js')) files.push(fullPath);
    }
  };
  visit(sourceRoot);

  const errors = [];
  for (const file of files) {
    const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
    if (result.status !== 0) {
      errors.push(`${path.relative(rootDir, file)}: ${(result.stderr || result.stdout).trim()}`);
    }
  }
  return errors;
}

function runChecks(rootDir = ROOT_DIR) {
  const manifest = readManifest(rootDir);
  const errors = [
    ...validateManifest(manifest, rootDir),
    ...checkJavaScriptSyntax(rootDir),
  ];
  verifyVersionParity(manifest.version, rootDir);
  return errors;
}

function run() {
  try {
    const errors = runChecks();
    if (errors.length) {
      console.error(`CHECK FAILED (${errors.length})`);
      for (const error of errors) console.error(`- ${error}`);
      process.exitCode = 1;
      return;
    }
    console.log('CHECK PASSED: manifest, load order, version parity, and JavaScript syntax');
  } catch (error) {
    console.error(`CHECK FAILED: ${error.message}`);
    process.exitCode = 1;
  }
}

if (require.main === module) run();

module.exports = {
  REQUIRED_ORDER,
  readManifest,
  flattenedManifestFiles,
  validateManifest,
  checkJavaScriptSyntax,
  runChecks,
};
