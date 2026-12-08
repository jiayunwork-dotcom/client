import {
  normalizeSourceMapSources,
  relativeSourcePath,
} from '../source-maps';

describe('relativeSourcePath', () => {
  const mapDir = '/home/ci/client/build/styles';

  it('converts an absolute file: URL to a relative POSIX path', () => {
    assert.equal(
      relativeSourcePath(
        'file:///home/ci/client/src/styles/annotator/highlights.scss',
        mapDir,
      ),
      '../../src/styles/annotator/highlights.scss',
    );
  });

  it('decodes URI-escaped segments in a file: URL', () => {
    assert.equal(
      relativeSourcePath(
        'file:///home/ci/work%20space/src/styles/annotator/highlights.scss',
        '/home/ci/work space/build/styles',
      ),
      '../../src/styles/annotator/highlights.scss',
    );
  });

  it('converts an absolute filesystem path to a relative POSIX path', () => {
    assert.equal(
      relativeSourcePath(
        '/home/ci/client/src/styles/annotator/highlights.scss',
        mapDir,
      ),
      '../../src/styles/annotator/highlights.scss',
    );
  });

  it('converts Windows drive-letter paths to relative POSIX paths', () => {
    assert.equal(
      relativeSourcePath(
        'C:\\ci\\client\\src\\styles\\highlights.scss',
        '/C:/ci/client/build/styles',
      ),
      '../../src/styles/highlights.scss',
    );
  });

  it('returns "." when the source is the base directory itself', () => {
    assert.equal(relativeSourcePath('file:///a/b/c', '/a/b/c'), '.');
  });

  it('passes already-relative paths through unchanged', () => {
    assert.equal(
      relativeSourcePath('../../src/foo.scss', mapDir),
      '../../src/foo.scss',
    );
  });

  it('does not treat non-file URLs as local paths', () => {
    assert.isNull(relativeSourcePath('http://example.com/foo.scss', mapDir));
    assert.isNull(relativeSourcePath('https://example.com/a', mapDir));
    assert.isNull(relativeSourcePath('data:text/css,body{}', mapDir));
  });

  it('never produces a path containing a file: URL or an absolute path', () => {
    const checkoutNames = [
      '/tmp/johns-macbook-pro/workspace-7f3a2c/build/styles',
      '/var/lib/runner/_work/client-pr-42/client/build/styles',
      '/home/user/My Checkout/client/build/styles',
    ];

    for (const dir of checkoutNames) {
      const result = relativeSourcePath(
        `file://${dir.replace('/build/styles', '')}/src/x.scss`,
        dir,
      );
      assert.isFalse(result.startsWith('file:'));
      assert.isFalse(result.startsWith('/'));
      assert.equal(result, '../../src/x.scss');
    }
  });
});

describe('normalizeSourceMapSources', () => {
  const mapDir = '/home/ci/client/build/styles';

  it('rewrites every source in the map to a relative path', () => {
    const sourceMap = {
      version: 3,
      sources: [
        'file:///home/ci/client/src/styles/annotator/highlights.scss',
        'file:///home/ci/client/node_modules/foo/index.css',
      ],
      names: [],
      mappings: 'AAAA',
    };

    const normalized = normalizeSourceMapSources(sourceMap, mapDir);

    assert.deepEqual(normalized.sources, [
      '../../src/styles/annotator/highlights.scss',
      '../../../node_modules/foo/index.css',
    ]);
  });

  it('leaves mappings and other fields untouched', () => {
    const sourceMap = {
      version: 3,
      sources: ['file:///home/ci/client/src/a.scss'],
      names: ['highlight'],
      mappings: 'AAAA;EAAA',
      file: 'a.css',
    };

    const normalized = normalizeSourceMapSources(sourceMap, mapDir);

    assert.equal(normalized.mappings, 'AAAA;EAAA');
    assert.deepEqual(normalized.names, ['highlight']);
    assert.equal(normalized.file, 'a.css');
  });

  it('clears an absolute sourceRoot', () => {
    const sourceMap = {
      version: 3,
      sources: ['file:///home/ci/client/src/a.scss'],
      sourceRoot: '/home/ci/client',
      mappings: '',
    };

    const normalized = normalizeSourceMapSources(sourceMap, mapDir);

    assert.equal(normalized.sourceRoot, '');
  });

  it('does not mutate the original source map', () => {
    const sourceMap = {
      version: 3,
      sources: ['file:///home/ci/client/src/a.scss'],
      mappings: '',
    };

    normalizeSourceMapSources(sourceMap, mapDir);

    assert.deepEqual(sourceMap.sources, [
      'file:///home/ci/client/src/a.scss',
    ]);
  });
});
