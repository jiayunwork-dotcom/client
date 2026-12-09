import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { SourceMapConsumer } from 'source-map-js';

import { listPackageFiles } from '../../../../scripts/deploy-to-s3.js';
import {
  PLAYGROUND_ASSET_PATHS,
  isPlaygroundAsset,
  withoutPlaygroundAssets,
} from '../../../../scripts/playground-assets.js';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../../../');

/**
 * Read the repository's `.npmignore` rules. The same file drives both
 * `npm pack` and the `npm-packlist` based file selection in
 * `scripts/deploy-to-s3.js`.
 */
const npmignoreContents = await readFile(join(repoRoot, '.npmignore'), 'utf8');

test('the manifest filter removes exactly the Playground entries', () => {
  const manifest = {
    'scripts/annotator.bundle.js': 'scripts/annotator.bundle.js?fa7d9f',
    'scripts/annotator.bundle.js.map': 'scripts/annotator.bundle.js.map?9a793e',
    'scripts/sidebar.bundle.js': 'scripts/sidebar.bundle.js?2ce046',
    'scripts/sidebar.bundle.js.map': 'scripts/sidebar.bundle.js.map?63435f',
    'scripts/ui-playground.bundle.js':
      'scripts/ui-playground.bundle.js?3adb2d',
    'scripts/ui-playground.bundle.js.map':
      'scripts/ui-playground.bundle.js.map?77b22c',
    'styles/annotator.css': 'styles/annotator.css?2911a6',
    'styles/annotator.css.map': 'styles/annotator.css.map?0fa42e',
    'styles/sidebar.css': 'styles/sidebar.css?68af13',
    'styles/sidebar.css.map': 'styles/sidebar.css.map?380177',
    'styles/ui-playground.css': 'styles/ui-playground.css?def10f',
    'styles/ui-playground.css.map': 'styles/ui-playground.css.map?8f7bce',
  };

  const filtered = withoutPlaygroundAssets(manifest);

  assert.deepEqual(
    Object.keys(filtered).sort(),
    [
      'scripts/annotator.bundle.js',
      'scripts/annotator.bundle.js.map',
      'scripts/sidebar.bundle.js',
      'scripts/sidebar.bundle.js.map',
      'styles/annotator.css',
      'styles/annotator.css.map',
      'styles/sidebar.css',
      'styles/sidebar.css.map',
    ].sort(),
  );

  // The input manifest is not mutated.
  assert.equal(Object.keys(manifest).length, 12);

  for (const path of PLAYGROUND_ASSET_PATHS) {
    assert.ok(isPlaygroundAsset(path), `${path} should be classified as Playground`);
  }
  assert.ok(!isPlaygroundAsset('scripts/annotator.bundle.js'));
  assert.ok(!isPlaygroundAsset('styles/sidebar.css.map'));
});

test('the .npmignore excludes each Playground artifact as a build/-rooted rule', () => {
  for (const path of PLAYGROUND_ASSET_PATHS) {
    const packageRelative = `build/${path}`;
    const escaped = packageRelative.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    assert.match(
      npmignoreContents,
      new RegExp(`^${escaped}$`, 'm'),
      `.npmignore must exclude ${packageRelative}`,
    );
  }
});

/**
 * Build a minimal package tree in a temporary directory, copying the real
 * `.npmignore`, and run the exact `npm-packlist` selection that
 * `scripts/deploy-to-s3.js` uses for the S3 version prefix.
 */
test('npm-packlist (used by deploy-to-s3) excludes Playground files from a fixture package', async () => {
  const root = await mkdtemp(join(tmpdir(), 'client-playground-pack-'));
  try {
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({ name: 'playground-pack-fixture', version: '1.0.0' }),
    );
    await writeFile(join(root, '.npmignore'), npmignoreContents);

    const filesToCreate = [
      'build/boot.js',
      'build/manifest.json',
      'build/scripts/annotator.bundle.js',
      'build/scripts/annotator.bundle.js.map',
      'build/scripts/sidebar.bundle.js',
      'build/scripts/sidebar.bundle.js.map',
      'build/scripts/ui-playground.bundle.js',
      'build/scripts/ui-playground.bundle.js.map',
      'build/styles/annotator.css',
      'build/styles/annotator.css.map',
      'build/styles/sidebar.css',
      'build/styles/sidebar.css.map',
      'build/styles/ui-playground.css',
      'build/styles/ui-playground.css.map',
    ];

    for (const file of filesToCreate) {
      const fullPath = join(root, file);
      await mkdir(dirname(fullPath), { recursive: true });
      if (file.endsWith('.map')) {
        // The Playground map carries the local dev entry source in
        // sourcesContent; the fixture marker stands in for an uncommitted
        // edit to that entry.
        const isPlaygroundMap = file.includes('ui-playground');
        await writeFile(
          fullPath,
          JSON.stringify({
            version: 3,
            sources: [
              isPlaygroundMap
                ? 'app:///dev-server/ui-playground/index.js'
                : `../../${file.replace(/\.map$/, '')}`,
            ],
            sourcesContent: isPlaygroundMap
              ? ["// SECRET-FIXTURE-PLAYGROUND-ENTRY\nstartApp({ baseURL: '/ui-playground' });"]
              : ['/* fixture source */'],
            names: [],
            mappings: 'AAAA',
          }),
        );
      } else {
        await writeFile(fullPath, `/* fixture ${file} */\n`);
      }
    }

    const files = await listPackageFiles(root);

    for (const playgroundPath of PLAYGROUND_ASSET_PATHS) {
      assert.ok(
        !files.includes(`build/${playgroundPath}`),
        `S3/npm file list must not contain build/${playgroundPath}`,
      );
    }

    // The production client assets remain distributed.
    for (const expected of [
      'build/boot.js',
      'build/manifest.json',
      'build/scripts/annotator.bundle.js',
      'build/scripts/annotator.bundle.js.map',
      'build/scripts/sidebar.bundle.js',
      'build/scripts/sidebar.bundle.js.map',
      'build/styles/annotator.css',
      'build/styles/annotator.css.map',
      'build/styles/sidebar.css',
      'build/styles/sidebar.css.map',
    ]) {
      assert.ok(files.includes(expected), `expected distributed file ${expected}`);
    }

    // Nothing in the selected package may contain the Playground entry
    // source body, including maps for other bundles.
    for (const file of files) {
      const bytes = await readFile(join(root, file), 'utf8');
      assert.ok(
        !bytes.includes('SECRET-FIXTURE-PLAYGROUND-ENTRY'),
        `distributed file ${file} contains Playground entry source`,
      );
      assert.ok(
        !bytes.includes('dev-server/ui-playground'),
        `distributed file ${file} references the Playground dev entry`,
      );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('the real repository file selection for S3 and npm excludes the built Playground artifacts', async () => {
  const files = await listPackageFiles(repoRoot);

  for (const playgroundPath of PLAYGROUND_ASSET_PATHS) {
    assert.ok(
      !files.includes(`build/${playgroundPath}`),
      `build/${playgroundPath} must not be selected for npm/S3 distribution`,
    );
  }

  // Public bundles and their maps keep their place in the distribution when
  // a build tree is present.
  if (existsSync(join(repoRoot, 'build', 'scripts', 'annotator.bundle.js'))) {
    for (const expected of [
      'build/boot.js',
      'build/manifest.json',
      'build/scripts/annotator.bundle.js',
      'build/scripts/annotator.bundle.js.map',
      'build/scripts/sidebar.bundle.js',
      'build/scripts/sidebar.bundle.js.map',
      'build/styles/annotator.css',
      'build/styles/annotator.css.map',
      'build/styles/sidebar.css',
      'build/styles/sidebar.css.map',
      'build/styles/highlights.css',
      'build/styles/highlights.css.map',
    ]) {
      assert.ok(files.includes(expected), `expected ${expected} to remain distributed`);
    }
  }
});

test('`npm pack --dry-run` lists no Playground files', () => {
  const stdout = execFileSync(
    'npm',
    ['pack', '--dry-run', '--json', '--ignore-scripts'],
    { cwd: repoRoot, encoding: 'utf8', timeout: 120_000 },
  );
  const packResult = JSON.parse(stdout)[0];
  const packedPaths = packResult.files.map(file => file.path);

  for (const playgroundPath of PLAYGROUND_ASSET_PATHS) {
    assert.ok(
      !packedPaths.includes(`build/${playgroundPath}`),
      `npm pack must not include build/${playgroundPath}`,
    );
  }

  if (existsSync(join(repoRoot, 'build', 'boot.js'))) {
    assert.ok(packedPaths.includes('build/boot.js'));
    assert.ok(packedPaths.includes('build/manifest.json'));
    assert.ok(packedPaths.includes('build/scripts/sidebar.bundle.js.map'));
  }
});

const buildManifestPath = join(repoRoot, 'build', 'manifest.json');
const hasBuildManifest = existsSync(buildManifestPath);

(hasBuildManifest ? test : test.skip)(
  'the generated manifest and embedded boot script reference only shipped assets',
  async () => {
    const manifest = JSON.parse(await readFile(buildManifestPath, 'utf8'));
    const keys = Object.keys(manifest);

    assert.ok(keys.length > 0, 'manifest should contain asset entries');
    for (const key of keys) {
      assert.ok(!isPlaygroundAsset(key), `manifest must not list Playground asset ${key}`);

      const hashedUrl = manifest[key];
      const relativeFile = hashedUrl.split('?')[0];
      const assetPath = join(repoRoot, 'build', relativeFile);
      assert.ok(existsSync(assetPath), `manifest asset ${key} (${relativeFile}) is missing`);
    }

    const boot = await readFile(join(repoRoot, 'build', 'boot.js'), 'utf8');
    assert.ok(!boot.includes('ui-playground'), 'boot.js must not reference the Playground');
    for (const key of keys) {
      assert.ok(boot.includes(key), `boot.js does not embed manifest entry ${key}`);
    }
  },
);

const playgroundJsMapPath = join(
  repoRoot,
  'build',
  'scripts',
  'ui-playground.bundle.js.map',
);
const playgroundCssPath = join(repoRoot, 'build', 'styles', 'ui-playground.css');
const hasPlaygroundBuild = existsSync(playgroundJsMapPath) && existsSync(playgroundCssPath);

(hasPlaygroundBuild ? test : test.skip)(
  'the dev-only Playground maps still resolve the local entry and CSS map',
  async () => {
    // The JS map keeps the development entry as a source and its mappings
    // resolve back to the entry's own lines/columns, so the Gulp dev servers
    // can still debug `/ui-playground` (including after a local edit).
    const jsMap = JSON.parse(await readFile(playgroundJsMapPath, 'utf8'));
    const entrySource = jsMap.sources.find(source =>
      source.endsWith('/dev-server/ui-playground/index.js'),
    );
    assert.ok(entrySource, 'Playground JS map must list the dev entry source');
    assert.ok(
      Array.isArray(jsMap.sourcesContent) &&
        jsMap.sourcesContent.some(content =>
          content?.includes("startApp({ baseURL: '/ui-playground' })"),
        ),
      'Playground JS map must embed the entry source body for the dev server',
    );

    const consumer = await new SourceMapConsumer(jsMap);
    const entryContent = jsMap.sourcesContent[jsMap.sources.indexOf(entrySource)];
    const entryLine = entryContent
      .split('\n')
      .findIndex(line => line.includes('startApp(')) + 1;
    assert.ok(entryLine > 0, 'could not find the startApp call in the entry source');

    const generated = consumer.allGeneratedPositionsFor({
      source: entrySource,
      line: entryLine,
      column: 0,
    });
    assert.ok(
      generated.length > 0,
      `Playground map has no generated positions for entry line ${entryLine}`,
    );
    const original = consumer.originalPositionFor({
      line: generated[0].line,
      column: generated[0].column,
    });
    assert.equal(original.source, entrySource);
    assert.equal(original.line, entryLine);

    // The Playground CSS bundle references a co-located, valid source map.
    const css = await readFile(playgroundCssPath, 'utf8');
    const reference = css.match(/\/\*# sourceMappingURL=([^*]+)\*\/\s*$/);
    assert.ok(reference, 'Playground CSS must have a sourceMappingURL comment');
    const mapUrl = reference[1].trim().split('?')[0];
    const cssMapPath = join(dirname(playgroundCssPath), mapUrl);
    const cssMap = JSON.parse(await readFile(cssMapPath, 'utf8'));
    assert.equal(cssMap.version, 3);
    assert.ok(typeof cssMap.mappings === 'string' && cssMap.mappings.length > 0);
    assert.ok(Array.isArray(cssMap.sources) && cssMap.sources.length > 0);

    // Constructing the consumer validates the mappings; querying a position
    // must not throw.
    const cssConsumer = await new SourceMapConsumer(cssMap);
    const cssPositions = cssConsumer.allGeneratedPositionsFor({
      source: cssMap.sources[0],
      line: 1,
      column: 0,
    });
    assert.ok(Array.isArray(cssPositions));
  },
);

const builtMaps = [
  'build/scripts/annotator.bundle.js.map',
  'build/scripts/sidebar.bundle.js.map',
  'build/styles/annotator.css.map',
  'build/styles/sidebar.css.map',
  'build/styles/highlights.css.map',
];

(hasBuildManifest ? test : test.skip)(
  'no map selected for distribution contains the Playground dev entry body',
  async () => {
    const files = new Set(await listPackageFiles(repoRoot));
    for (const mapRelativePath of builtMaps) {
      if (!existsSync(join(repoRoot, mapRelativePath))) {
        continue;
      }
      assert.ok(
        files.has(mapRelativePath),
        `${mapRelativePath} should still be distributed`,
      );
      const raw = await readFile(join(repoRoot, mapRelativePath), 'utf8');
      assert.ok(
        !raw.includes('dev-server/ui-playground'),
        `${mapRelativePath} contains the Playground dev entry path`,
      );
      const map = JSON.parse(raw);
      for (const content of map.sourcesContent ?? []) {
        assert.ok(
          !String(content).includes("startApp({ baseURL: '/ui-playground' })"),
          `${mapRelativePath} sourcesContent contains the Playground entry body`,
        );
      }
    }
  },
);
