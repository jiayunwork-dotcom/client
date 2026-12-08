import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { verifyBuildOutput } from '../../../../scripts/verify-build-output.js';

/**
 * Build a minimal but valid `build/` tree in a temporary directory and
 * return its path. The tree contains a CSS bundle with a cache-busted map
 * reference, a matching source map and a manifest whose hashes match.
 *
 * @param {string} name
 * @return {Promise<string>}
 */
async function createBuildTree(name) {
  const root = await mkdtemp(join(tmpdir(), `client-verify-${name}-`));
  const stylesDir = join(root, 'build', 'styles');
  await mkdir(stylesDir, { recursive: true });

  const sourceMap = {
    version: 3,
    sources: ['../../src/styles/fixture.scss'],
    names: [],
    mappings: 'AAAA',
  };
  const mapPath = join(stylesDir, 'fixture.css.map');
  await writeFile(mapPath, JSON.stringify(sourceMap));

  const mapHash = createHash('sha1')
    .update(await readFile(mapPath))
    .digest('hex')
    .slice(0, 6);

  const css = `.fixture { color: red; }\n/*# sourceMappingURL=fixture.css.map?${mapHash} */`;
  const cssPath = join(stylesDir, 'fixture.css');
  await writeFile(cssPath, css);

  const cssHash = createHash('sha1')
    .update(await readFile(cssPath))
    .digest('hex')
    .slice(0, 6);

  const manifest = {
    'styles/fixture.css': `styles/fixture.css?${cssHash}`,
    'styles/fixture.css.map': `styles/fixture.css.map?${mapHash}`,
  };
  await writeFile(
    join(root, 'build', 'manifest.json'),
    JSON.stringify(manifest, null, 2),
  );

  return root;
}

test('a valid build tree produces no failures', async () => {
  const root = await createBuildTree('valid');
  try {
    assert.deepEqual(verifyBuildOutput(root), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a missing source map is reported', async () => {
  const root = await createBuildTree('missing');
  try {
    await rm(join(root, 'build/styles/fixture.css.map'));
    const failures = verifyBuildOutput(root);
    assert.equal(failures.length, 2);
    assert.ok(
      failures.some(f => f.includes('fixture.css.map') && f.includes('missing')),
      `expected a missing-map failure, got: ${failures.join('; ')}`,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('an unparseable source map is reported', async () => {
  const root = await createBuildTree('garbled');
  try {
    await writeFile(
      join(root, 'build/styles/fixture.css.map'),
      'this is not json {',
    );
    const failures = verifyBuildOutput(root);
    assert.ok(
      failures.some(f => f.includes('cannot be parsed')),
      `expected a parse failure, got: ${failures.join('; ')}`,
    );
    assert.ok(failures.length > 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a source map replaced by another version is reported', async () => {
  const root = await createBuildTree('swapped');
  try {
    const differentMap = {
      version: 3,
      sources: ['../../src/styles/fixture.scss'],
      names: [],
      mappings: 'AAAA;EAAA',
    };
    await writeFile(
      join(root, 'build/styles/fixture.css.map'),
      JSON.stringify(differentMap),
    );

    const failures = verifyBuildOutput(root);
    // Both the sourceMappingURL hash and the manifest hash must fail.
    assert.ok(
      failures.some(f => f.includes('sourceMappingURL hash')),
      `expected a sourceMappingURL hash failure, got: ${failures.join('; ')}`,
    );
    assert.ok(
      failures.some(f => f.includes('does not match the manifest entry')),
      `expected a manifest hash failure, got: ${failures.join('; ')}`,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('absolute paths, file: URLs and checkout names in source maps are reported', async () => {
  const root = await createBuildTree('leaky');
  const dirName = root.split('/').filter(Boolean).pop();
  try {
    const cases = [
      {
        sources: ['file:///build-machine-9c2f/home/ci/fixture.scss'],
        expected: 'file: URL',
      },
      {
        sources: ['/build-machine-9c2f/home/ci/fixture.scss'],
        expected: 'absolute filesystem path',
      },
      {
        sources: [`../../${dirName}/src/fixture.scss`],
        expected: 'checkout directory name',
      },
      {
        sources: [
          `../../${encodeURIComponent(dirName)}/src/fixture.scss`,
        ],
        expected: 'checkout directory name',
      },
    ];

    for (const { sources, expected } of cases) {
      const map = {
        version: 3,
        sources,
        names: [],
        mappings: 'AAAA',
      };
      await writeFile(
        join(root, 'build/styles/fixture.css.map'),
        JSON.stringify(map),
      );
      const failures = verifyBuildOutput(root);
      assert.ok(
        failures.some(f => f.includes(expected)),
        `expected a failure mentioning "${expected}", got: ${failures.join('; ')}`,
      );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('an absolute sourceMappingURL reference is reported', async () => {
  const root = await createBuildTree('absolute-url');
  try {
    const cssPath = join(root, 'build/styles/fixture.css');
    const css = await readFile(cssPath, 'utf8');
    await writeFile(
      cssPath,
      css.replace(
        /sourceMappingURL=\S+ \*\/$/,
        'sourceMappingURL=https://cdn.example.test/fixture.css.map */',
      ),
    );

    const failures = verifyBuildOutput(root);
    assert.ok(
      failures.some(f => f.includes('not a relative reference')),
      `expected a relative-reference failure, got: ${failures.join('; ')}`,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a missing build directory is reported', async () => {
  const root = await mkdtemp(join(tmpdir(), 'client-verify-empty-'));
  try {
    const failures = verifyBuildOutput(root);
    assert.ok(
      failures.some(f => f.includes('no CSS bundles found')),
      `expected a no-build failure, got: ${failures.join('; ')}`,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
