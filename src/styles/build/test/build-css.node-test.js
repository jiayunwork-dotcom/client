import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { SourceMapConsumer } from 'source-map-js';

import { buildPortableCSS } from '../build-css.js';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../../../');

/**
 * Create a temporary project directory containing a SCSS fixture and return
 * its absolute path. The directory uses a deliberately distinctive name so
 * tests can prove it never leaks into build output.
 *
 * @param {string} name
 * @param {string} scssContents
 * @return {Promise<string>}
 */
async function createProject(name, scssContents) {
  const root = await mkdtemp(join(tmpdir(), `client-${name}-`));
  const inputDir = join(root, 'src', 'styles');
  await mkdir(inputDir, { recursive: true });
  await writeFile(join(inputDir, 'fixture.scss'), scssContents);
  return root;
}

const fixtureScss = `:root {
  --fixture-color: red;
}

.fixture-rule {
  color: var(--fixture-color);
}
`;

test('SCSS source map uses relative source paths with no file: URLs or absolute paths', async () => {
  const root = await createProject('portable-map', fixtureScss);
  try {
    await buildPortableCSS([join(root, 'src/styles/fixture.scss')], {
      rootDir: root,
    });

    const map = JSON.parse(
      await readFile(join(root, 'build/styles/fixture.css.map'), 'utf8'),
    );

    assert.equal(map.sources.length, 1);
    assert.equal(map.sources[0], '../../src/styles/fixture.scss');
    assert.equal(map.sourceRoot ?? '', '');
    for (const source of map.sources) {
      assert.ok(!source.startsWith('file:'), `file: URL in sources: ${source}`);
      assert.ok(!source.startsWith('/'), `absolute path in sources: ${source}`);
      assert.ok(
        !source.includes('portable-map'),
        `checkout directory name leaked: ${source}`,
      );
    }

    const css = await readFile(
      join(root, 'build/styles/fixture.css'),
      'utf8',
    );
    assert.match(css, /\/\*# sourceMappingURL=fixture\.css\.map\?[0-9a-f]{6} \*\/$/);
    assert.ok(!css.includes('file:'));
    assert.ok(!css.includes(root));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('source map mappings still resolve to real SCSS lines and columns', async () => {
  const root = await createProject('mapping-lines', fixtureScss);
  try {
    await buildPortableCSS([join(root, 'src/styles/fixture.scss')], {
      rootDir: root,
    });

    const map = JSON.parse(
      await readFile(join(root, 'build/styles/fixture.css.map'), 'utf8'),
    );
    const consumer = await new SourceMapConsumer(map);

    // The `.fixture-rule` selector is on line 5, column 0 of the fixture.
    const generated = consumer.allGeneratedPositionsFor({
      source: map.sources[0],
      line: 5,
      column: 0,
    });
    assert.ok(generated.length > 0, 'no generated positions for SCSS line 5');

    // Every generated position must resolve back into the fixture source.
    const css = await readFile(
      join(root, 'build/styles/fixture.css'),
      'utf8',
    );
    for (const position of generated) {
      const original = consumer.originalPositionFor({
        line: position.line,
        column: position.column,
      });
      assert.equal(original.source, '../../src/styles/fixture.scss');
      assert.equal(original.line, 5);
      assert.equal(original.column, 0);
    }

    // Sanity check on a declaration: line 2 is `--fixture-color: red;`.
    const declarationPositions = consumer.allGeneratedPositionsFor({
      source: map.sources[0],
      line: 2,
      column: 2,
    });
    assert.ok(declarationPositions.length > 0);
    for (const position of declarationPositions) {
      const original = consumer.originalPositionFor({
        line: position.line,
        column: position.column,
      });
      assert.equal(original.line, 2);
    }

    assert.ok(css.includes('.fixture-rule'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('build works without NODE_ENV and still produces a valid source map', async () => {
  const previousNodeEnv = process.env.NODE_ENV;
  delete process.env.NODE_ENV;
  const root = await createProject('no-node-env', fixtureScss);
  try {
    await buildPortableCSS([join(root, 'src/styles/fixture.scss')], {
      rootDir: root,
    });

    const map = JSON.parse(
      await readFile(join(root, 'build/styles/fixture.css.map'), 'utf8'),
    );
    const consumer = await new SourceMapConsumer(map);
    const generated = consumer.allGeneratedPositionsFor({
      source: map.sources[0],
      line: 5,
      column: 0,
    });
    assert.ok(generated.length > 0);

    const css = await readFile(
      join(root, 'build/styles/fixture.css'),
      'utf8',
    );
    // Expanded (non-minified) output keeps declarations on multiple lines.
    assert.match(css, /\.fixture-rule\s*{/);
  } finally {
    if (previousNodeEnv === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = previousNodeEnv;
    }
    await rm(root, { recursive: true, force: true });
  }
});

test('the same sources built in different directories produce identical output', async () => {
  const first = await createProject('checkout-alpha', fixtureScss);
  const second = await createProject('checkout-beta', fixtureScss);
  try {
    await Promise.all([
      buildPortableCSS([join(first, 'src/styles/fixture.scss')], {
        rootDir: first,
      }),
      buildPortableCSS([join(second, 'src/styles/fixture.scss')], {
        rootDir: second,
      }),
    ]);

    for (const file of ['fixture.css', 'fixture.css.map']) {
      const firstBytes = await readFile(join(first, 'build/styles', file));
      const secondBytes = await readFile(join(second, 'build/styles', file));
      assert.ok(firstBytes.equals(secondBytes), `${file} differs across checkouts`);
    }
  } finally {
    await rm(first, { recursive: true, force: true });
    await rm(second, { recursive: true, force: true });
  }
});

test('adding a blank line changes the map but leaves CSS declarations unchanged', async () => {
  const first = await createProject('blank-line-v1', fixtureScss);
  const second = await createProject('blank-line-v2', `\n${fixtureScss}`);
  try {
    await Promise.all([
      buildPortableCSS([join(first, 'src/styles/fixture.scss')], {
        rootDir: first,
      }),
      buildPortableCSS([join(second, 'src/styles/fixture.scss')], {
        rootDir: second,
      }),
    ]);

    const firstMap = await readFile(
      join(first, 'build/styles/fixture.css.map'),
      'utf8',
    );
    const secondMap = await readFile(
      join(second, 'build/styles/fixture.css.map'),
      'utf8',
    );
    assert.notEqual(firstMap, secondMap, 'source map should change');

    // The second version's map points at the shifted lines: the selector is
    // now on line 6 instead of line 5.
    const map = JSON.parse(secondMap);
    const consumer = await new SourceMapConsumer(map);
    const generated = consumer.allGeneratedPositionsFor({
      source: map.sources[0],
      line: 6,
      column: 0,
    });
    assert.ok(generated.length > 0);

    // Normalize whitespace and strip the source map comment to compare
    // declarations, which must be unchanged. The map hash in the comment is
    // expected to differ because the source map itself changed.
    const normalize = css =>
      css
        .replace(/\/\*# sourceMappingURL=[^*]*\*\//g, '')
        .replace(/\s+/g, ' ')
        .trim();
    const firstCss = normalize(
      await readFile(join(first, 'build/styles/fixture.css'), 'utf8'),
    );
    const secondCss = normalize(
      await readFile(join(second, 'build/styles/fixture.css'), 'utf8'),
    );
    assert.equal(firstCss, secondCss);
  } finally {
    await rm(first, { recursive: true, force: true });
    await rm(second, { recursive: true, force: true });
  }
});

test('the repo highlight stylesheet builds without machine-specific paths', async () => {
  const root = await createProject(
    'real-highlights',
    await readFile(
      join(repoRoot, 'src/styles/annotator/highlights.scss'),
      'utf8',
    ),
  );
  try {
    await buildPortableCSS([join(root, 'src/styles/fixture.scss')], {
      rootDir: root,
    });
    const map = JSON.parse(
      await readFile(join(root, 'build/styles/fixture.css.map'), 'utf8'),
    );
    assert.deepEqual(map.sources, ['../../src/styles/fixture.scss']);
    const consumer = await new SourceMapConsumer(map);
    const original = consumer.originalPositionFor({ line: 1, column: 0 });
    assert.equal(original.source, '../../src/styles/fixture.scss');
    assert.equal(original.line, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
