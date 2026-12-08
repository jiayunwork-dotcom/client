#!/usr/bin/env node
/**
 * Validate the build output before `npm pack`/`npm publish` archives it.
 *
 * This is wired up as the package's `prepack` script, so it runs
 * automatically before a package is created. It verifies that:
 *
 * 1. Every source map referenced by a built CSS file exists, is valid JSON
 *    and contains a parseable source map.
 * 2. Any content hash embedded in the `sourceMappingURL` reference matches
 *    the bytes of the map on disk, so the CSS always points at its matching
 *    map.
 * 3. No source map contains absolute filesystem paths or `file:` URLs,
 *    which would leak the layout of the build machine.
 * 4. The content hashes recorded in `build/manifest.json` match the files
 *    on disk, so a map or other asset replaced or corrupted after the build
 *    cannot be published under a stale URL.
 *
 * The script exits with a non-zero status and names the offending file if
 * any check fails. Because `prepack` runs before the package archive is
 * written, a failure prevents the package from being created without
 * touching any files that were already deployed elsewhere.
 */
import { globSync } from 'glob';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve, relative } from 'node:path';

/**
 * Validate the build output rooted at `rootDir`.
 *
 * @param {string} [rootDir] - Directory containing the `build/` tree.
 *   Defaults to the current working directory.
 * @return {string[]} A list of validation error messages, empty on success.
 */
export function verifyBuildOutput(rootDir = process.cwd()) {
  const buildDir = resolve(rootDir, 'build');
  const manifestPath = resolve(buildDir, 'manifest.json');
  const stylesPattern = `${buildDir}/styles/*.css`;
  const allMapsPattern = `${buildDir}/**/*.map`;

  /** @type {string[]} */
  const failures = [];

  const reportFailure = (file, message) => {
    failures.push(`${file}: ${message}`);
  };

  /**
   * Parse a source map file and validate its structure.
   *
   * @param {string} mapPath
   * @return {any | null}
   */
  const loadSourceMap = mapPath => {
    let raw;
    try {
      raw = readFileSync(mapPath);
    } catch {
      reportFailure(mapPath, 'source map file is missing');
      return null;
    }

    let map;
    try {
      map = JSON.parse(raw.toString('utf8'));
    } catch {
      reportFailure(
        mapPath,
        'source map is not valid JSON and cannot be parsed',
      );
      return null;
    }

    if (
      !map ||
      typeof map !== 'object' ||
      map.version !== 3 ||
      !Array.isArray(map.sources) ||
      typeof map.mappings !== 'string'
    ) {
      reportFailure(
        mapPath,
        'source map is missing required "version", "sources" or "mappings" fields',
      );
      return null;
    }

    return map;
  };

  /**
   * Fail if a source path embeds an absolute local path or a `file:` URL.
   *
   * @param {string} mapPath
   * @param {any} map
   */
  const checkSourcePaths = (mapPath, map) => {
    const checkoutDirName = rootDir.split('/').filter(Boolean).pop();

    for (const source of map.sources) {
      if (typeof source !== 'string') {
        reportFailure(mapPath, `source map has a non-string source: ${source}`);
        continue;
      }

      if (source.startsWith('file:')) {
        reportFailure(mapPath, `source map contains a file: URL: ${source}`);
        continue;
      }

      if (source.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(source)) {
        reportFailure(
          mapPath,
          `source map contains an absolute filesystem path: ${source}`,
        );
        continue;
      }

      // The unique name of the checkout directory must not appear, even if
      // URI-escaped (eg. "%2Ftmp%2Fworkspace-xyz").
      let decodedSource = source;
      try {
        decodedSource = decodeURIComponent(source);
      } catch {
        // Leave the undecoded source in place and check it below.
      }
      if (checkoutDirName && decodedSource.includes(checkoutDirName)) {
        reportFailure(
          mapPath,
          `source map path contains the checkout directory name "${checkoutDirName}": ${source}`,
        );
      }
    }

    if (typeof map.sourceRoot === 'string' && map.sourceRoot.length > 0) {
      reportFailure(
        mapPath,
        `source map has a non-empty sourceRoot which may leak machine paths: ${map.sourceRoot}`,
      );
    }
  };

  /**
   * Verify that the `sourceMappingURL` comment of a CSS file points at an
   * existing, valid source map whose bytes match the embedded hash.
   *
   * @param {string} cssPath
   */
  const checkCssMapReference = cssPath => {
    let css;
    try {
      css = readFileSync(cssPath, 'utf8');
    } catch {
      reportFailure(cssPath, 'CSS file is missing');
      return;
    }

    const match = css.match(/\/\*# sourceMappingURL=([^*]+)\*\/\s*$/);
    if (!match) {
      // Not every CSS file has a source map (eg. externally authored ones).
      return;
    }

    const referencedUrl = match[1].trim();

    // Only relative `sourceMappingURL` references are acceptable. Absolute
    // URLs (including `file:`) would bypass the co-located map shipped in
    // the package and could leak machine paths.
    if (/^[a-z][a-z\d+.-]*:/i.test(referencedUrl)) {
      reportFailure(
        cssPath,
        `sourceMappingURL is not a relative reference: ${referencedUrl}`,
      );
      return;
    }

    // The reference may carry a `?<hash>` content-hash query, matching the
    // cache-busted URLs in `build/manifest.json`. Strip it to locate the file.
    const queryIndex = referencedUrl.indexOf('?');
    const referencedRelPath =
      queryIndex === -1 ? referencedUrl : referencedUrl.slice(0, queryIndex);
    const referencedHash =
      queryIndex === -1 ? null : referencedUrl.slice(queryIndex + 1);
    const referencedPath = resolve(dirname(cssPath), referencedRelPath);

    const map = loadSourceMap(referencedPath);
    if (!map) {
      return;
    }

    // If the reference is cache-busted, its hash must match the map bytes.
    // This guarantees that a CSS file always points at its matching map,
    // even when an older release is cached under the same URL prefix.
    if (referencedHash !== null) {
      const actualHash = createHash('sha1')
        .update(readFileSync(referencedPath))
        .digest('hex')
        .slice(0, 6);
      if (actualHash !== referencedHash) {
        reportFailure(
          referencedPath,
          `sourceMappingURL hash ${referencedHash} does not match the map content hash ${actualHash}`,
        );
      }
    }

    checkSourcePaths(referencedPath, map);
  };

  /**
   * Verify that the content hashes recorded in the manifest match the bytes
   * of the files on disk.
   *
   * `build/boot.js` resolves asset URLs through this manifest, so a map that
   * was replaced with a different version, edited or corrupted after the
   * build would otherwise be served under a URL whose hash no longer matches
   * its contents.
   */
  const checkManifestHashes = () => {
    let manifest;
    try {
      manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    } catch {
      reportFailure(manifestPath, 'manifest is missing or cannot be parsed');
      return;
    }

    for (const [assetPath, hashedUrl] of Object.entries(manifest)) {
      const match = String(hashedUrl).match(/[?&]([0-9a-f]+)$/);
      if (!match) {
        reportFailure(
          manifestPath,
          `manifest entry for "${assetPath}" has no content hash: ${hashedUrl}`,
        );
        continue;
      }

      const onDiskPath = resolve(buildDir, assetPath);
      let bytes;
      try {
        bytes = readFileSync(onDiskPath);
      } catch {
        reportFailure(onDiskPath, 'file listed in the manifest is missing');
        continue;
      }

      const hash = createHash('sha1').update(bytes).digest('hex').slice(0, 6);
      if (hash !== match[1]) {
        reportFailure(
          onDiskPath,
          `content hash ${hash} does not match the manifest entry ${hashedUrl}; ` +
            'the file was modified or replaced after the build',
        );
      }
    }
  };

  const cssFiles = globSync(stylesPattern);
  if (cssFiles.length === 0) {
    reportFailure(
      buildDir,
      'no CSS bundles found; run "npm run build" before packing',
    );
  }
  for (const cssFile of cssFiles) {
    checkCssMapReference(cssFile);
  }

  // Validate every map shipped in the package, including maps for JS
  // bundles, even if a CSS file does not reference them.
  for (const mapPath of globSync(allMapsPattern)) {
    const map = loadSourceMap(mapPath);
    if (map) {
      checkSourcePaths(mapPath, map);
    }
  }

  checkManifestHashes();

  return failures.map(
    failure =>
      `${relative(rootDir, failure.split(': ')[0])}: ${failure
        .split(': ')
        .slice(1)
        .join(': ')}`,
  );
}

// Run as a CLI when invoked directly.
const invokedPath = process.argv[1] ? resolve(process.argv[1]) : '';
if (invokedPath === new URL(import.meta.url).pathname) {
  const failures = verifyBuildOutput();
  if (failures.length > 0) {
    console.error('Build output validation failed:');
    for (const failure of failures) {
      const [file, ...messageParts] = failure.split(': ');
      console.error(`  - ${file}`);
      console.error(`    ${messageParts.join(': ')}`);
    }
    process.exit(1);
  }

  const mapCount = globSync(
    `${resolve(process.cwd(), 'build')}/**/*.map`,
  ).length;
  const cssCount = globSync(
    `${resolve(process.cwd(), 'build')}/styles/*.css`,
  ).length;
  console.log(
    `Verified ${cssCount} CSS bundle(s) and ${mapCount} source map(s).`,
  );
}
