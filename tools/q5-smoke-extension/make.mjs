#!/usr/bin/env node
// The harness's copy step (STEPS.md, step 0). No dependencies, no bundling:
// it copies the built SDK and the harness files into one loadable extension
// per variant, under build/, which git ignores.
//
//   bun run build                               # from the repo root
//   node tools/q5-smoke-extension/make.mjs      # every default variant
//   node tools/q5-smoke-extension/make.mjs identity-optional disabled-required
//
// A variant is `<worker>-<required|optional>`: which worker runs, and whether
// the manifest lists `notifications` under `permissions` or under
// `optional_permissions`. Any combination can be asked for by name.
//
// Read from the environment, never from a file:
//   PUSHTO_BROWSER_KEY  the browser key (a key with no permissions). Written
//                       only into build/<variant>/config.js of the variants
//                       that register (identity-*, classic-*).
//   PUSH_API_URL        optional. The push-api host, passed as `apiBaseUrl`.
//                       Without it the SDK uses the host it was built with.
//   PUSHTO_SDK_110      optional. Path to the dist/index.js of a 1.1.0
//                       package. Without it `npm pack` fetches it from npm.
//                       When the package.json of that package is beside
//                       dist/, its version must be 1.1.0.

import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '..', '..');
const dist = join(repo, 'packages', 'chrome-extension', 'dist');
const srcDir = join(repo, 'packages', 'chrome-extension', 'src');
const out = join(here, 'build');
const cache = join(out, '.cache');

// worker: the file copied as background.js. sdk: what goes in vendor/index.js.
// key: whether the browser key is written into the variant. ui: the popup,
// the options page, the side panel and the content script.
const WORKERS = {
  identity: {
    worker: 'background.js',
    sdk: 'branch',
    key: true,
    ui: true,
    about: 'the `identity` option, no app call',
  },
  disabled: {
    worker: 'background.js',
    sdk: 'branch',
    key: false,
    ui: true,
    about: '`enabled: false`',
  },
  'bad-url': {
    worker: 'background.js',
    sdk: 'branch',
    key: false,
    ui: true,
    about: 'an `apiBaseUrl` the SDK refuses',
  },
  'old-worker': {
    worker: 'background-1.1.0.js',
    sdk: '1.1.0',
    key: false,
    ui: true,
    about: 'SDK 1.1.0 in the worker, the branch build in the pages',
  },
  'no-sdk': {
    worker: 'background-no-sdk.js',
    sdk: 'none',
    key: false,
    ui: true,
    about: 'no SDK in the worker, the branch build in the pages',
  },
  classic: {
    worker: 'background-classic.js',
    sdk: 'branch',
    key: true,
    ui: false,
    about:
      'the worker of steps 1 to 13: the app calls registerPushSubscription',
  },
};

// What `make.mjs` builds without arguments, and the steps each is for.
const DEFAULTS = {
  'identity-required': '14, 17, 20, 21',
  'identity-optional': '19',
  'disabled-optional': '16',
  'bad-url-required': '15',
  'old-worker-required': '18',
  'no-sdk-required': '18',
  'classic-required': '1 to 9, 11 to 13',
  'classic-optional': '10',
};

function fail(message) {
  console.error(`make.mjs: ${message}`);
  process.exit(1);
}

function parse(name) {
  const match = /^(.+)-(required|optional)$/.exec(name);
  if (!match || !Object.hasOwn(WORKERS, match[1])) {
    fail(
      `unknown variant "${name}". A variant is <worker>-<required|optional>; the workers are: ${Object.keys(WORKERS).join(', ')}.`,
    );
  }
  return {
    name,
    mode: match[1],
    notifications: match[2],
    ...WORKERS[match[1]],
  };
}

function newestSource(dir) {
  let newest = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '__tests__') {
      continue;
    }
    const path = join(dir, entry.name);
    newest = Math.max(
      newest,
      entry.isDirectory() ? newestSource(path) : statSync(path).mtimeMs,
    );
  }
  return newest;
}

/** The branch build: `bun run build` wrote it. */
function branchSdk() {
  const files = ['index.js', 'index.js.map', 'page.js', 'page.js.map'];
  for (const file of files) {
    if (!existsSync(join(dist, file))) {
      fail(
        `${relative(repo, join(dist, file))} is missing. Run \`bun run build\` from the repo root first.`,
      );
    }
  }
  const built = statSync(join(dist, 'index.js')).mtimeMs;
  if (newestSource(srcDir) > built) {
    console.warn(
      'make.mjs: WARNING: a file under packages/chrome-extension/src is newer than dist/index.js. Run `bun run build` again, or the harness checks an old build.',
    );
  }
  return `branch build (dist/index.js written ${new Date(built).toISOString()})`;
}

/** dist/index.js of the published 1.1.0, or undefined when it cannot be had. */
function sdk110() {
  const given = process.env.PUSHTO_SDK_110;
  if (given) {
    if (!existsSync(given)) {
      fail(`PUSHTO_SDK_110 points to ${given}, which does not exist.`);
    }
    // The package's own package.json, when the file is laid out as in the
    // package: <package>/dist/index.js.
    const packageJson = join(dirname(given), '..', 'package.json');
    if (!existsSync(packageJson)) {
      return {
        path: given,
        label: '1.1.0 (file given in PUSHTO_SDK_110, version not checked)',
      };
    }
    let version;
    try {
      ({ version } = JSON.parse(readFileSync(packageJson, 'utf8')));
    } catch (error) {
      console.warn(
        `make.mjs: could not read the version in ${packageJson} (${String(error?.message).split('\n')[0]}); PUSHTO_SDK_110 is used without that check.`,
      );
      return {
        path: given,
        label:
          '1.1.0 (file given in PUSHTO_SDK_110, version not checked: its package.json could not be read)',
      };
    }
    if (version !== '1.1.0') {
      fail(
        `PUSHTO_SDK_110 points to a file of version ${version} (${packageJson}), not 1.1.0.`,
      );
    }
    return { path: given, label: '1.1.0 (file given in PUSHTO_SDK_110)' };
  }
  const dir = join(cache, 'sdk-1.1.0');
  const path = join(dir, 'package', 'dist', 'index.js');
  if (!existsSync(path)) {
    mkdirSync(dir, { recursive: true });
    try {
      // Only the package name and version go to the registry.
      execFileSync(
        'npm',
        ['pack', '@push-to/chrome-extension@1.1.0', '--pack-destination', dir],
        { cwd: dir, stdio: ['ignore', 'ignore', 'pipe'] },
      );
      execFileSync(
        'tar',
        ['-xzf', join(dir, 'push-to-chrome-extension-1.1.0.tgz'), '-C', dir],
        { stdio: ['ignore', 'ignore', 'pipe'] },
      );
    } catch (error) {
      console.warn(
        `make.mjs: could not fetch @push-to/chrome-extension@1.1.0 from npm (${String(error.message).split('\n')[0]}). Set PUSHTO_SDK_110 to a 1.1.0 dist/index.js.`,
      );
      return undefined;
    }
  }
  const { version } = JSON.parse(
    readFileSync(join(dir, 'package', 'package.json'), 'utf8'),
  );
  if (version !== '1.1.0') {
    fail(`${path} is version ${version}, not 1.1.0.`);
  }
  return { path, label: '1.1.0 (npm pack @push-to/chrome-extension@1.1.0)' };
}

function manifestFor(variant) {
  const manifest = JSON.parse(
    readFileSync(join(here, 'manifest.json'), 'utf8'),
  );
  manifest.name = `PT smoke: ${variant.mode}, notifications ${variant.notifications}`;
  manifest.description = `Throwaway harness, built by tools/q5-smoke-extension/make.mjs. Worker: ${variant.about}. See STEPS.md.`;
  if (variant.notifications === 'optional') {
    manifest.permissions = manifest.permissions.filter(
      (permission) => permission !== 'notifications',
    );
    manifest.optional_permissions = ['notifications'];
  }
  if (!variant.ui) {
    // The manifest steps 1 to 13 were written against: three permissions,
    // an action with no popup, no page but permission.html.
    manifest.permissions = manifest.permissions.filter(
      (permission) => permission !== 'sidePanel',
    );
    manifest.action = {};
    delete manifest.options_page;
    delete manifest.side_panel;
    delete manifest.content_scripts;
    delete manifest.web_accessible_resources;
  }
  return manifest;
}

function build(variant, key, apiBaseUrl, branchLabel) {
  let sdkLabel = 'none';
  let sdkFile;
  if (variant.sdk === 'branch') {
    sdkLabel = branchLabel;
    sdkFile = join(dist, 'index.js');
  } else if (variant.sdk === '1.1.0') {
    const old = sdk110();
    if (!old) {
      // The folder an earlier run built must not stay loadable as if this
      // run had built it. Only ever a folder this script wrote.
      rmSync(join(out, variant.name), { recursive: true, force: true });
      return undefined;
    }
    sdkLabel = old.label;
    sdkFile = old.path;
  }

  const dir = join(out, variant.name);
  // Only ever a folder this script wrote.
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, 'vendor'), { recursive: true });

  const copy = (from, to = from) => cpSync(join(here, from), join(dir, to));
  copy(variant.worker, 'background.js');
  if (sdkFile) {
    // Under their dist names, so that the source maps are found.
    cpSync(sdkFile, join(dir, 'vendor', 'index.js'));
    if (existsSync(`${sdkFile}.map`)) {
      cpSync(`${sdkFile}.map`, join(dir, 'vendor', 'index.js.map'));
    }
  }
  // The pages always run the branch build.
  cpSync(join(dist, 'page.js'), join(dir, 'vendor', 'page.js'));
  cpSync(join(dist, 'page.js.map'), join(dir, 'vendor', 'page.js.map'));

  if (variant.ui) {
    copy('smoke-log.js');
    copy('panel.js');
    copy('content.js');
    // One page, three places.
    for (const page of ['popup.html', 'options.html', 'sidepanel.html']) {
      copy('panel.html', page);
    }
  } else {
    copy('permission.html');
    copy('permission.js');
  }

  const withKey = variant.key && key !== '';
  const config = {
    variant: variant.name,
    mode: variant.mode,
    notifications: variant.notifications,
    apiKey: withKey ? key : '',
    apiBaseUrl: apiBaseUrl || null,
    workerSdk: sdkLabel,
    pageSdk: branchLabel,
    builtAt: new Date().toISOString(),
  };
  writeFileSync(
    join(dir, 'config.js'),
    `// Written by tools/q5-smoke-extension/make.mjs. It can hold the browser key:\n// it exists only under build/, which git ignores. Never copy it elsewhere.\nexport const CONFIG = Object.freeze(${JSON.stringify(config, null, 2)});\n`,
  );
  writeFileSync(
    join(dir, 'manifest.json'),
    `${JSON.stringify(manifestFor(variant), null, 2)}\n`,
  );
  return { dir, withKey };
}

const names = process.argv.slice(2);
if (names.includes('--help') || names.includes('-h')) {
  console.log(
    `usage: node make.mjs [variant ...]\n\nWithout arguments:\n${Object.entries(
      DEFAULTS,
    )
      .map(([name, steps]) => `  ${name.padEnd(22)} steps ${steps}`)
      .join(
        '\n',
      )}\n\nAny <worker>-<required|optional> can be named; the workers are: ${Object.keys(WORKERS).join(', ')}.`,
  );
  process.exit(0);
}

const key = (process.env.PUSHTO_BROWSER_KEY ?? '').trim();
if (key && key === (process.env.PUSHTO_SENDING_KEY ?? '').trim()) {
  fail(
    'PUSHTO_BROWSER_KEY and PUSHTO_SENDING_KEY hold the same key. The extension must get a key with no permissions; the sending key is for curl only.',
  );
}
const apiBaseUrl = (process.env.PUSH_API_URL ?? '').trim();
const variants = (names.length ? names : Object.keys(DEFAULTS)).map(parse);
const branchLabel = branchSdk();

console.log(`SDK: ${branchLabel}`);
console.log(
  `API host: ${apiBaseUrl ? 'PUSH_API_URL, passed as apiBaseUrl' : 'NOT SET: the extension calls the host the SDK was built with (PUSHTO_CORE_URL at build time, often a local one). Export PUSH_API_URL to choose it.'}`,
);
console.log(
  `Browser key: ${key ? `PUSHTO_BROWSER_KEY (${key.length} characters)` : 'NOT SET'}\n`,
);

let missingKey = false;
for (const variant of variants) {
  const built = build(variant, key, apiBaseUrl, branchLabel);
  const steps = DEFAULTS[variant.name] ? `steps ${DEFAULTS[variant.name]}` : '';
  if (!built) {
    console.log(`  SKIPPED  ${variant.name.padEnd(22)} ${steps}`);
    continue;
  }
  const keyNote = !variant.key
    ? 'no key needed'
    : built.withKey
      ? 'key written'
      : 'NO KEY';
  missingKey ||= variant.key && !built.withKey;
  console.log(
    `  ${relative(repo, built.dir).padEnd(52)} ${keyNote.padEnd(14)} ${steps}`,
  );
}
if (missingKey) {
  console.warn(
    '\nmake.mjs: WARNING: PUSHTO_BROWSER_KEY is not set. The variants marked NO KEY cannot register: identity-* report `configuration_error`, classic-* skip their registration. Export the key in your shell and run this again.',
  );
}
console.log(
  '\nLoad a folder with chrome://extensions > Developer mode > Load unpacked.',
);
