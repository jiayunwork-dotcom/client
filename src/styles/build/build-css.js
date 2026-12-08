import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, relative, resolve } from 'path';

import postcss from 'postcss';

import { normalizeSourceMapSources } from './source-maps.js';

/**
 * Build CSS bundles from SASS or CSS inputs.
 *
 * This mirrors the `buildCSS` helper in `@hypothesis/frontend-build`, but
 * normalizes the source maps produced by the Sass compiler to use source
 * paths relative to the output directory. The upstream helper leaves Sass's
 * absolute `file:` URLs untouched, which would leak the checkout directory
 * into published packages and make builds non-reproducible.
 *
 * Output files are written to `<rootDir>/build/styles/[name].css` (plus a
 * `.map` file). The `sourceMappingURL` comment references the map with the
 * same content-hash query string used in `build/manifest.json`, so two
 * releases published under the same URL prefix always reference their own
 * version of the map even when a cache serves an older copy by URL.
 *
 * @param {string[]} inputs - CSS or SCSS entry points
 * @param {{ rootDir?: string }} [options]
 * @return {Promise<void>}
 */
export async function buildPortableCSS(inputs, { rootDir = '.' } = {}) {
  const outDir = `${rootDir}/build/styles`;
  const minify = process.env.NODE_ENV === 'production';
  await mkdir(outDir, { recursive: true });

  await Promise.all(
    inputs.map(async input => {
      const output = `${outDir}/${basename(input, extname(input))}.css`;
      const sourceMapPath = `${output}.map`;

      let css;
      let sourceMap;

      if (input.endsWith('.scss')) {
        const sass = await import('sass');
        const sassResult = sass.compile(input, {
          loadPaths: [dirname(input), 'node_modules'],
          style: minify ? 'compressed' : 'expanded',
          sourceMap: true,
        });
        css = sassResult.css;
        // Rewrite absolute `file:` source paths before PostCSS merges the
        // Sass source map into its own output map.
        sourceMap = normalizeSourceMapSources(
          sassResult.sourceMap,
          resolve(dirname(sourceMapPath)),
        );
      } else {
        css = await readFile(input, { encoding: 'utf-8' });
      }

      const postcssResult = await postcss([]).process(css, {
        from: input,
        to: output,
        map: {
          inline: false,
          prev: sourceMap ? JSON.stringify(sourceMap) : undefined,
        },
      });

      const sourceMappingURL =
        sourceMap && relative(dirname(output), sourceMapPath);

      // Write the source map first so that its content hash can be embedded
      // in the `sourceMappingURL` comment of the CSS. The hash uses the same
      // algorithm and length as the entries in `build/manifest.json`.
      const mapBytes = Buffer.from(postcssResult.map.toString(), 'utf8');
      await writeFile(sourceMapPath, mapBytes);

      // We have to manually add the sourceMappingURL comment, because
      // `sass.compile(...)` does not do it by itself.
      // https://sass-lang.com/documentation/js-api/interfaces/Options#sourceMap
      const content = sourceMappingURL
        ? `${postcssResult.css}\n/*# sourceMappingURL=${sourceMappingURL}?${createHash(
            'sha1',
          )
            .update(mapBytes)
            .digest('hex')
            .slice(0, 6)} */`
        : postcssResult.css;

      await writeFile(output, content);
    }),
  );
}
