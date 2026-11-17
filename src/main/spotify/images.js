const fs = require('node:fs');
const path = require('node:path');

// ONE source of image hosts: renderer/index.html's img-src. Both backend URL
// validation and the SDK session below read it, rather than maintaining copies.
// Verified sources: developer.spotify.com/documentation/web-api/concepts/playlists
// (mosaic.scdn.co), the Web API ImageObject example (i.scdn.co), and Spotify's own
// embed covers (image-cdn-ak.spotifycdn.com and image-cdn-fa.spotifycdn.com).
function imageSourcesFromHtml(html) {
  const csp = html.match(/<meta\b[^>]*http-equiv="Content-Security-Policy"[^>]*content="([^"]*)"/i)?.[1];
  const directive = csp?.split(';').map(s => s.trim()).find(s => /^img-src\s/i.test(s));
  return Object.freeze((directive?.split(/\s+/).slice(1) || []).filter(source => {
    try {
      const u = new URL(source);
      return u.protocol === 'https:' && !u.username && !u.password && !u.port
        && !u.hostname.includes('*') && source === u.origin;
    } catch { return false; }
  }));
}
const imageSources = imageSourcesFromHtml(fs.readFileSync(path.join(__dirname, '../../renderer/index.html'), 'utf8'));
const origins = new Set(imageSources);
function imageUrl(value) {
  if (typeof value !== 'string') return null;
  try {
    const u = new URL(value);
    return u.protocol === 'https:' && !u.username && !u.password && origins.has(u.origin) ? u.href : null;
  } catch { return null; }
}
function chooseImage(images) {
  if (!Array.isArray(images)) return null;
  const valid = images.map(image => ({ url: imageUrl(image?.url),
    size: Math.min(...[image?.width, image?.height].filter(n => typeof n === 'number' && Number.isFinite(n) && n > 0)) }))
    .filter(image => image.url);
  const sized = valid.filter(image => Number.isFinite(image.size) && image.size >= 128);
  return (sized.reduce((best, image) => !best || image.size < best.size ? image : best, null) || valid[0])?.url || null;
}
module.exports = { imageSources, imageSourcesFromHtml, imageUrl, chooseImage };
