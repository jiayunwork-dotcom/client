/**
 * Policy for the UI Playground development harness.
 *
 * The Playground is built into `build/` by the same Gulp/Rollup tasks as the
 * production client because the Gulp dev servers serve it at `/ui-playground`
 * (see `dev-server/templates/ui-playground.mustache`). It is, however,
 * development-only: its JS source map embeds the local development entry
 * source in `sourcesContent`, and the playground styles are only used by the
 * local playground page.
 *
 * The four artifacts below are therefore excluded from both distribution
 * channels:
 *
 * - `npm pack` and `scripts/deploy-to-s3.js` select files with `npm-packlist`,
 *   which honors the `build/<path>` exclusion rules in `.npmignore`.
 * - `build/manifest.json` (which is embedded into `build/boot.js` at build
 *   time) drops the corresponding keys via `withoutPlaygroundAssets`, so the
 *   manifest and boot script only reference assets that are shipped and their
 *   bytes do not change when Playground-only sources are edited.
 *
 * The paths here are relative to the `build/` directory, matching the keys
 * in `build/manifest.json`.
 */
export const PLAYGROUND_ASSET_PATHS = [
  'scripts/ui-playground.bundle.js',
  'scripts/ui-playground.bundle.js.map',
  'styles/ui-playground.css',
  'styles/ui-playground.css.map',
];

const playgroundAssetPaths = new Set(PLAYGROUND_ASSET_PATHS);

/**
 * @param {string} assetPath - A manifest key relative to the `build/` directory.
 * @return {boolean} Whether the asset is a Playground-only build artifact.
 */
export function isPlaygroundAsset(assetPath) {
  return playgroundAssetPaths.has(assetPath);
}

/**
 * Return a copy of a manifest with all Playground-only entries removed.
 *
 * @param {Record<string, string>} manifest - Mapping of `build/`-relative
 *   asset paths to cache-busted URLs.
 * @return {Record<string, string>} The filtered manifest.
 */
export function withoutPlaygroundAssets(manifest) {
  return Object.fromEntries(
    Object.entries(manifest).filter(
      ([assetPath]) => !isPlaygroundAsset(assetPath),
    ),
  );
}
