import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { buildPortableCSS } from '../build-css.js';

const scss = `:root {
  --fixture-color: red;
}

.fixture-rule {
  color: var(--fixture-color);
}
`;

/**
 * Build a portable CSS bundle plus map in a fresh temporary directory.
 *
 * @param {string} name
 * @param {string} contents
 */
async function buildVersion(name, contents) {
  const root = await mkdtemp(join(tmpdir(), `client-cache-${name}-`));
  await mkdir(join(root, 'src/styles'), { recursive: true });
  await writeFile(join(root, 'src/styles/fixture.scss'), contents);
  await buildPortableCSS([join(root, 'src/styles/fixture.scss')], {
    rootDir: root,
  });
  return root;
}

/**
 * Start an HTTP server that serves files from `servedRoot`, optionally
 * overriding the bytes returned for a specific URL path.
 *
 * @param {string} servedRoot
 * @param {{ poisonedPath?: string, poisonedBytes?: Buffer }} [stub]
 */
async function startServer(servedRoot, stub = {}) {
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (stub.poisonedPath && url.pathname + url.search === stub.poisonedPath) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(stub.poisonedBytes);
      return;
    }

    // Query strings are cache-busting hashes; resolve to the underlying file.
    const filePath = join(servedRoot, 'build', url.pathname);
    readFile(filePath)
      .then(bytes => {
        res.writeHead(200);
        res.end(bytes);
      })
      .catch(() => {
        res.writeHead(404);
        res.end();
      });
  });

  await new Promise(resolve => server.listen(0, resolve));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  return {
    baseUrl,
    stop: () => new Promise(resolve => server.close(resolve)),
  };
}

test('each CSS version references its own map over HTTP, even under a shared URL prefix', async () => {
  const v1 = await buildVersion('v1', scss);
  const v2 = await buildVersion('v2', `\n${scss}`);
  try {
    // The two versions are published under the same static-site prefix; only
    // the content-hashed query strings differ.
    const v1Server = await startServer(v1);
    const v2Server = await startServer(v2);
    try {
      for (const [label, server, root] of [
        ['v1', v1Server, v1],
        ['v2', v2Server, v2],
      ]) {
        const css = await (
          await fetch(`${server.baseUrl}/styles/fixture.css`)
        ).text();
        const match = css.match(/sourceMappingURL=([^*]+?)\s*\*\/$/);
        assert.ok(match, `${label}: CSS has no sourceMappingURL`);
        const mapUrl = match[1];

        // Following the reference from the CSS must return exactly that
        // version's map bytes.
        const fetched = Buffer.from(
          await (await fetch(`${server.baseUrl}/styles/${mapUrl}`)).arrayBuffer(),
        );
        const onDisk = await readFile(
          join(root, 'build/styles/fixture.css.map'),
        );
        assert.ok(
          fetched.equals(onDisk),
          `${label}: map served over HTTP does not match the map on disk`,
        );

        // The hash embedded in the reference is the map's content hash.
        const expectedHash = createHash('sha1')
          .update(onDisk)
          .digest('hex')
          .slice(0, 6);
        assert.equal(
          new URL(mapUrl, 'http://localhost').search,
          `?${expectedHash}`,
        );
      }

      // The two versions must not share a map URL, so a cache keyed on the
      // full URL can never serve v1's map for a v2 request.
      const v1Css = await (
        await fetch(`${v1Server.baseUrl}/styles/fixture.css`)
      ).text();
      const v2Css = await (
        await fetch(`${v2Server.baseUrl}/styles/fixture.css`)
      ).text();
      const v1MapUrl = v1Css.match(/sourceMappingURL=([^*]+?)\s*\*\/$/)[1];
      const v2MapUrl = v2Css.match(/sourceMappingURL=([^*]+?)\s*\*\/$/)[1];
      assert.notEqual(v1MapUrl, v2MapUrl);
    } finally {
      await v1Server.stop();
      await v2Server.stop();
    }
  } finally {
    await rm(v1, { recursive: true, force: true });
    await rm(v2, { recursive: true, force: true });
  }
});

test('a stale cache returning the previous map for a hashed URL is detectable by its content hash', async () => {
  const v1 = await buildVersion('stale-v1', scss);
  const v2 = await buildVersion('stale-v2', `\n${scss}`);
  try {
    const v2Css = await readFile(join(v2, 'build/styles/fixture.css'), 'utf8');
    const v2MapUrl = v2Css.match(/sourceMappingURL=([^*]+?)\s*\*\/$/)[1];
    const v1MapBytes = await readFile(
      join(v1, 'build/styles/fixture.css.map'),
    );

    // A poisoned cache answers v2's hashed map URL with v1's bytes.
    const server = await startServer(v2, {
      poisonedPath: `/styles/${v2MapUrl}`,
      poisonedBytes: v1MapBytes,
    });
    try {
      const fetched = Buffer.from(
        await (
          await fetch(`${server.baseUrl}/styles/${v2MapUrl}`)
        ).arrayBuffer(),
      );
      const servedHash = createHash('sha1')
        .update(fetched)
        .digest('hex')
        .slice(0, 6);
      const expectedHash = v2MapUrl.split('?')[1];
      assert.notEqual(
        servedHash,
        expectedHash,
        'stale v1 bytes must not match the v2 content-hash URL',
      );

      // And the correct, unpoisoned map does match.
      const goodMap = await readFile(
        join(v2, 'build/styles/fixture.css.map'),
      );
      assert.equal(
        createHash('sha1').update(goodMap).digest('hex').slice(0, 6),
        expectedHash,
      );
    } finally {
      await server.stop();
    }
  } finally {
    await rm(v1, { recursive: true, force: true });
    await rm(v2, { recursive: true, force: true });
  }
});
