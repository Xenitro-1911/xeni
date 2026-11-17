// Public OAuth application identifier; never put a client secret here.
const CLIENT_ID = '02d290ba23394fc680ead4790d2f8122';
const REDIRECT_URI = 'http://127.0.0.1:53682/callback';
const SCOPES = [
  'user-read-playback-state', 'user-modify-playback-state', 'user-read-currently-playing',
  'user-library-read', 'user-library-modify', 'playlist-read-private',
  'playlist-read-collaborative', 'user-read-private', 'user-read-recently-played', 'streaming', 'user-read-email',
];
module.exports = { CLIENT_ID, REDIRECT_URI, SCOPES };
