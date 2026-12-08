/**
 * Helpers for making the source maps of CSS bundles portable.
 *
 * The Sass compiler records the sources of a source map as absolute
 * `file:` URLs (eg. `file:///home/ci/work/src/styles/.../highlights.scss`).
 * Such paths leak the layout of the machine that produced the build and make
 * the output non-reproducible: the same checkout built in a different
 * directory produces different source map bytes, which in turn changes the
 * content-hashed URLs in `build/manifest.json` and the addresses used by
 * `build/boot.js`.
 *
 * The functions in this module rewrite the source paths to paths that are
 * relative to the directory containing the source map, matching the format
 * that PostCSS already produces for plain CSS inputs.
 */

/**
 * Convert a `file:` URL or an absolute filesystem path into a relative
 * POSIX-style path.
 *
 * Returns `null` if `sourcePath` is not an absolute local path. Relative
 * paths and non-`file` URLs (eg. `http:` URLs) are returned unchanged.
 *
 * @param {string} sourcePath - A value found in a source map's `sources` array
 * @param {string} baseDir - Absolute POSIX-style path of the directory that
 *   the resulting path should be relative to (the directory containing the
 *   source map)
 * @return {string | null}
 */
export function relativeSourcePath(sourcePath, baseDir) {
  let absolutePath;

  if (sourcePath.startsWith('file:')) {
    let fileUrl;
    try {
      fileUrl = new URL(sourcePath);
    } catch {
      return null;
    }
    if (fileUrl.protocol !== 'file:') {
      return null;
    }
    // `URL#pathname` is URI-encoded and uses `/` separators on every platform.
    absolutePath = decodeURIComponent(fileUrl.pathname);
  } else if (sourcePath.startsWith('/')) {
    absolutePath = sourcePath;
  } else if (/^[a-zA-Z]:[\\/]/.test(sourcePath)) {
    // Windows drive-letter absolute path (eg. `C:\work\src\...`).
    absolutePath = sourcePath.replaceAll('\\', '/');
  } else {
    return sourcePath;
  }

  // Strip a leading slash so the path can be resolved against `baseDir` as a
  // set of path segments rather than treated as absolute again.
  const sourceSegments = absolutePath.split('/').filter(segment => segment);
  const baseSegments = baseDir.split('/').filter(segment => segment);

  let commonPrefix = 0;
  while (
    commonPrefix < baseSegments.length &&
    baseSegments[commonPrefix] === sourceSegments[commonPrefix]
  ) {
    commonPrefix += 1;
  }

  const parentSegments = baseSegments
    .slice(commonPrefix)
    .map(() => '..');
  const remainingSegments = sourceSegments.slice(commonPrefix);
  const relativeSegments = [...parentSegments, ...remainingSegments];

  return relativeSegments.join('/') || '.';
}

/**
 * Rewrite the `sources` of a source map so that none of them contain absolute
 * filesystem paths or `file:` URLs.
 *
 * The `mappings` of the source map are left untouched, so the generated
 * positions continue to resolve to the same lines and columns of the
 * original sources. A non-empty `sourceRoot` is cleared because an absolute
 * root would re-introduce machine-specific paths.
 *
 * @param {{ sources?: string[], sourceRoot?: string, [key: string]: unknown }} sourceMap
 * @param {string} mapDir - Absolute POSIX-style path of the directory
 *   containing the source map
 * @return {{ sources?: string[], sourceRoot?: string, [key: string]: unknown }}
 *   A new source map object with portable source paths
 */
export function normalizeSourceMapSources(sourceMap, mapDir) {
  const normalized = { ...sourceMap };

  if (Array.isArray(normalized.sources)) {
    normalized.sources = normalized.sources.map(source => {
      const relative = relativeSourcePath(source, mapDir);
      return relative === null ? source : relative;
    });
  }

  if (normalized.sourceRoot) {
    normalized.sourceRoot = '';
  }

  return normalized;
}
