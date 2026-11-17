const test = require('node:test');
const assert = require('node:assert/strict');
const { imageSources, imageSourcesFromHtml, imageUrl, chooseImage } = require('./images');
const { CSP } = require('./localPlayer');
const { createService } = require('./service');

test('CSP is the single exact-host source for backend and player image policy', () => {
  assert.deepEqual(imageSources, ['https://i.scdn.co', 'https://mosaic.scdn.co',
    'https://image-cdn-ak.spotifycdn.com', 'https://image-cdn-fa.spotifycdn.com']);
  assert.equal(CSP.split(';').find(d => d.trim().startsWith('img-src')).trim(), `img-src ${imageSources.join(' ')}`);
  for (const origin of imageSources) assert.equal(imageUrl(`${origin}/image/a`), `${origin}/image/a`);
  for (const value of ['http://i.scdn.co/a', 'https://i.scdn.co:444/a', 'https://i.scdn.co.evil.test/a',
    'https://i.scdn.co@evil.test/a', 'https://user:password@mosaic.scdn.co/a', 'https://sdk.scdn.co/a',
    'https://unverified.spotifycdn.com/a', 'https://image-cdn-unknown.spotifycdn.com/a', 'data:image/png;base64,a',
    'blob:https://i.scdn.co/id', null]) {
    assert.equal(imageUrl(value), null, String(value));
  }
  assert.deepEqual(imageSourcesFromHtml('<meta http-equiv="Content-Security-Policy" content="img-src data: https://*.spotifycdn.com https://i.scdn.co/path https://i.scdn.co">'), ['https://i.scdn.co']);
  assert.deepEqual(imageSourcesFromHtml(''), []);
});

test('cover selection chooses the smallest suitable image, otherwise the first valid URL', () => {
  const image = (size, host = 'mosaic.scdn.co') => ({ url: `https://${host}/${size}/cover`, width: size, height: size });
  assert.equal(chooseImage([image(640), image(300), image(60)]), image(300).url);
  assert.equal(chooseImage([image(256), image(128), image(640)]), image(128).url);
  assert.equal(chooseImage([image(60), image(64)]), image(60).url);
  assert.equal(chooseImage([{ url: 'https://image-cdn-fa.spotifycdn.com/a', width: null, height: null }]), 'https://image-cdn-fa.spotifycdn.com/a');
  assert.equal(chooseImage([null, { url: 'javascript:alert(1)' }, image(300)]), image(300).url);
  for (const images of [[], null, undefined, {}, [null], [{ url: 'https://evil.test/a' }]]) assert.equal(chooseImage(images), null);
});

test('playlist mapping preserves images[].url, both count schemas, null covers and safe TEMP-DIAG lines', async () => {
  const lines = [];
  const original = console.log;
  console.log = (...args) => lines.push(args.join(' '));
  const service = createService({ auth: { login: async () => {}, stop() {} }, visible: () => false, emit() {},
    api: async endpoint => {
      if (endpoint === '/me') return { display_name: 'Listener' };
      if (endpoint === '/me/tracks') return { total: 9 };
      assert.equal(endpoint, '/me/playlists');
      return { items: [
        { id: 'a', name: 'Mosaic\nline', images: [{ url: 'https://mosaic.scdn.co/300/cover', width: 300, height: 300 }], items: { total: 7 } },
        { id: 'b', name: 'Custom', images: [{ url: 'https://image-cdn-ak.spotifycdn.com/image/cover' }], tracks: { total: 3 } },
        { id: 'c', name: 'Empty', images: [] },
      ] };
    } });
  try {
    await service.login();
    const { items } = await service.getPlaylists();
    assert.equal(items[0].isLikedSongs, true);
    assert.equal(items[0].artUrl, null);
    assert.equal(items[1].artUrl, 'https://mosaic.scdn.co/300/cover');
    assert.equal(items[1].trackCount, 7);
    assert.equal(items[2].artUrl, 'https://image-cdn-ak.spotifycdn.com/image/cover');
    assert.equal(items[2].trackCount, 3);
    assert.equal(items[3].artUrl, null);
    assert.equal(lines.length, 3);
    assert(lines.every(line => line.startsWith('TEMP-DIAG ') && !line.includes('\n')));
    const entries = lines.map(line => JSON.parse(line.slice(line.indexOf('{'))));
    assert.deepEqual(entries[0], { name: 'Mosaic\nline', images: 1, artHost: 'mosaic.scdn.co' });
    assert.deepEqual(entries[2], { name: 'Empty', images: 0, artHost: null });
    assert(lines.every(line => !line.includes('/300/cover') && !line.includes('/image/cover')), 'Log hosts only, not complete image URLs');
  } finally { console.log = original; service.stop(); }
});
