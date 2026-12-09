import {
  buildCSS,
  buildJS,
  generateManifest,
  run,
  runTests,
  watchJS,
} from '@hypothesis/frontend-build';
import gulp from 'gulp';
import changed from 'gulp-changed';
import { readFile, writeFile } from 'node:fs/promises';

import { serveDev } from './dev-server/serve-dev.js';
import { servePackage } from './dev-server/serve-package.js';
import { withoutPlaygroundAssets } from './scripts/playground-assets.js';
import { renderBootTemplate } from './scripts/render-boot-template.js';
import { buildPortableCSS } from './src/styles/build/build-css.js';

gulp.task('build-js', () => buildJS('./rollup.config.js'));
gulp.task('watch-js', () => watchJS('./rollup.config.js'));

gulp.task('build-annotator-tailwind-css', () =>
  buildCSS(['./src/styles/annotator/annotator.css'], {
    tailwind: true,
  }),
);

gulp.task('build-sidebar-tailwind-css', () =>
  buildCSS(
    [
      './src/styles/sidebar/sidebar.css',
      './src/styles/ui-playground/ui-playground.css',
    ],
    { tailwind: true },
  ),
);

// Style bundles that don't use Tailwind.
//
// These use a local build helper rather than `buildCSS` from
// `@hypothesis/frontend-build` so that the source maps contain paths relative
// to the output directory rather than absolute `file:` URLs of the machine
// running the build. See `src/styles/build/build-css.js`.
gulp.task('build-standalone-css', () =>
  buildPortableCSS([
    './src/styles/annotator/highlights.scss',
    './src/styles/annotator/pdfjs-overrides.css',
    './node_modules/katex/dist/katex.min.css',
  ]),
);

gulp.task(
  'build-css',
  gulp.parallel(
    'build-annotator-tailwind-css',
    'build-sidebar-tailwind-css',
    'build-standalone-css',
  ),
);

gulp.task(
  'watch-css',
  gulp.series('build-css', function watchCSS() {
    gulp.watch(
      [
        'node_modules/katex/dist/katex.min.css',
        'src/styles/**/*.scss',
        'src/styles/**/*.css',
        'src/**/*.tsx',
        'dev-server/ui-playground/**/*.tsx',
      ],
      gulp.task('build-css'),
    );
  }),
);

const fontFiles = ['node_modules/katex/dist/fonts/*.woff2'];

gulp.task('build-fonts', () => {
  // Fonts are located in a subdirectory of `build/styles` so that we can reuse
  // KaTeX's CSS bundle directly without any URL rewriting.
  const fontsDir = 'build/styles/fonts';
  return gulp
    .src(fontFiles, { encoding: false })
    .pipe(changed(fontsDir))
    .pipe(gulp.dest(fontsDir));
});

gulp.task(
  'watch-fonts',
  gulp.series('build-fonts', function watchFonts() {
    gulp.watch(fontFiles, gulp.task('build-fonts'));
  }),
);

// Files to reference in `build/manifest.json`, used by `build/boot.js`.
const manifestSourceFiles = 'build/{scripts,styles}/*.{css,js,map}';

/**
 * Rewrite a manifest file with its entries in a deterministic order.
 *
 * `generateManifest` hashes files concurrently, so the order in which entries
 * are inserted depends on scheduling and can differ between two builds of the
 * same sources. Since `build/boot.js` embeds this manifest, an unstable order
 * would make the boot script non-reproducible. Sorting the keys removes that
 * source of variation.
 *
 * @param {string} manifestPath
 */
async function sortManifestEntries(manifestPath) {
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  const sorted = Object.fromEntries(Object.entries(manifest).sort());
  await writeFile(
    manifestPath,
    Buffer.from(JSON.stringify(sorted, null, 2), 'utf8'),
  );
}

gulp.task('build-boot-script', async () => {
  // Generate the manifest containing cache-busted asset URLs
  await generateManifest({ pattern: manifestSourceFiles });

  // Remove Playground-only entries from the manifest. The Playground bundles
  // remain in `build/` for the local dev servers but are excluded from the
  // npm package and S3 release prefix by `.npmignore`. The manifest is
  // embedded into `build/boot.js` below, so leaving the entries in would
  // reference assets that are not shipped and would make `manifest.json`
  // and `boot.js` change whenever a Playground-only source is edited.
  const manifest = JSON.parse(await readFile('build/manifest.json', 'utf8'));
  await writeFile(
    'build/manifest.json',
    Buffer.from(
      JSON.stringify(withoutPlaygroundAssets(manifest), null, 2),
      'utf8',
    ),
  );

  await sortManifestEntries('build/manifest.json');
  // Generate the boot script template
  await buildJS('./rollup-boot.config.js');
  // Replace variables in the template with real URLs
  renderBootTemplate('build/boot-template.js', 'build/boot.js');
});

gulp.task('watch-boot-script', () => {
  gulp.watch(
    [
      manifestSourceFiles,

      // This relies on the boot script only depending on modules in src/boot.
      //
      // We could alternatively use `watchJS` to rebuild the bundle, but we'd
      // need to make its logging less noisy first.
      'src/boot/**/*.{js,ts,tsx}',
    ],
    { delay: 500 },
    gulp.task('build-boot-script'),
  );
});

gulp.task('serve-package', () => {
  servePackage(3001);
});

gulp.task('serve-test-pages', () => {
  serveDev(3000, { clientUrl: `//{current_host}:3001/hypothesis` });
  // Starts an additional dev web server to test cross-origin functionality
  serveDev(3002, { clientUrl: `//{current_host}:3001/hypothesis` });
});

gulp.task(
  'build',
  gulp.series(
    gulp.parallel('build-js', 'build-css', 'build-fonts'),
    'build-boot-script',
  ),
);

gulp.task(
  'watch',
  gulp.parallel(
    'serve-package',
    'serve-test-pages',
    'watch-boot-script',
    'watch-css',
    'watch-fonts',
    'watch-js',
  ),
);

// Node-based tests that don't need a browser. These cover the build
// tooling: portable CSS source maps and the `npm pack` validation.
gulp.task('test-node', () =>
  run(process.execPath, ['--test', 'src/**/*.node-test.js']),
);

// Unit and integration testing tasks.
//
// Some (eg. a11y) tests rely on CSS bundles. We assume that JS will always take
// longer to build than CSS, so build in parallel.
gulp.task(
  'test',
  gulp.parallel('test-node', 'build-css', () =>
    runTests({
      bootstrapFile: 'src/sidebar/test/bootstrap.js',
      vitestConfig: 'vitest.config.js',
      rollupConfig: 'rollup-tests.config.js',
      testsPattern: 'src/**/*-test.js',
    }),
  ),
);
