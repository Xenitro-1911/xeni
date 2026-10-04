// The desktop wallpaper (F10): reads which picture and fit Windows uses, and sets them.
//
// Uses koffi to call exactly these functions, and nothing else:
//   user32    SystemParametersInfoW  SPI_GETDESKWALLPAPER: the current wallpaper's path
//                                    SPI_SETDESKWALLPAPER: set it (SPIF_UPDATEINIFILE |
//                                    SPIF_SENDCHANGE), on koffi's worker thread, since the change
//                                    broadcast can take a while: Xeni never waits on it
//   advapi32  RegGetValueW           read  HKCU\Control Panel\Desktop: WallpaperStyle, TileWallpaper
//             RegSetKeyValueW        write the same two values (REG_SZ), before setting the picture
// Only those two registry values under that one key are ever read or written. It never touches
// any window. If koffi, user32 or advapi32 is unavailable, everything here reports failure.

const { describeError } = require('./errors');
const { systemDll } = require('./sysdll');

const SPI_SETDESKWALLPAPER = 0x0014;
const SPI_GETDESKWALLPAPER = 0x0073;
const SPIF_UPDATEINIFILE = 0x01;
const SPIF_SENDCHANGE = 0x02;
const HKEY_CURRENT_USER = -2147483647; // (HKEY)(LONG)0x80000001, sign-extended like the SDK's
const DESKTOP_KEY = 'Control Panel\\Desktop';
const RRF_RT_REG_SZ = 0x2;
const REG_SZ = 1;
const PATH_CHARS = 1024; // the buffer for SPI_GETDESKWALLPAPER (MAX_PATH is 260)
const MAX_SET_PATH_CHARS = 259; // SPI_SETDESKWALLPAPER takes a MAX_PATH path
const STYLE_VALUE = /^\d{1,2}$/; // WallpaperStyle / TileWallpaper are small numbers as text

// Fill: WallpaperStyle 10, TileWallpaper 0.
const FILL = { style: '10', tile: '0' };

let api = null;
let failed = false;
let pendingPath = null; // the path buffer of a set in progress, kept alive until it returns

function load() {
  if (api || failed) return api;
  try {
    if (process.platform !== 'win32') throw new Error('not Windows');
    const koffi = require('koffi');
    const user32 = koffi.load(systemDll('user32.dll'));
    const advapi32 = koffi.load(systemDll('advapi32.dll'));
    api = {
      SystemParametersInfoW: user32.func('__stdcall', 'SystemParametersInfoW', 'int', ['uint', 'uint', 'void *', 'uint']),
      // LSTATUS RegGetValueW(HKEY, LPCWSTR subKey, LPCWSTR value, DWORD flags, LPDWORD type,
      //                      PVOID data, LPDWORD dataBytes)
      RegGetValueW: advapi32.func('__stdcall', 'RegGetValueW', 'long', ['intptr_t', 'str16', 'str16', 'uint32', 'void *', 'void *', koffi.inout(koffi.pointer('uint32'))]),
      // LSTATUS RegSetKeyValueW(HKEY, LPCWSTR subKey, LPCWSTR value, DWORD type, LPCVOID data,
      //                         DWORD dataBytes)
      RegSetKeyValueW: advapi32.func('__stdcall', 'RegSetKeyValueW', 'long', ['intptr_t', 'str16', 'str16', 'uint32', 'void *', 'uint32']),
    };
  } catch (err) {
    failed = true;
    api = null;
    console.warn('[xeni] wallpaper calls unavailable:', describeError(err));
  }
  return api;
}

// The current wallpaper's path ('' when there is no picture), or null if it can't be read.
function currentPath() {
  const lib = load();
  if (!lib) return null;
  try {
    const buffer = Buffer.alloc(PATH_CHARS * 2);
    if (!lib.SystemParametersInfoW(SPI_GETDESKWALLPAPER, PATH_CHARS, buffer, 0)) return null;
    return buffer.toString('utf16le').split('\0')[0];
  } catch {
    return null;
  }
}

function readValue(lib, name) {
  const data = Buffer.alloc(64);
  const size = [data.length];
  const status = lib.RegGetValueW(HKEY_CURRENT_USER, DESKTOP_KEY, name, RRF_RT_REG_SZ, null, data, size);
  if (status !== 0) return null;
  const value = data.toString('utf16le', 0, Math.max(0, size[0] - 2)).split('\0')[0];
  return STYLE_VALUE.test(value) ? value : null;
}

// The current fit: { style, tile } (the registry's text values), or null if they can't be read.
function currentStyle() {
  const lib = load();
  if (!lib) return null;
  try {
    const style = readValue(lib, 'WallpaperStyle');
    const tile = readValue(lib, 'TileWallpaper');
    return style === null || tile === null ? null : { style, tile };
  } catch {
    return null;
  }
}

function writeValue(lib, name, value) {
  const data = Buffer.from(`${value}\0`, 'utf16le');
  return lib.RegSetKeyValueW(HKEY_CURRENT_USER, DESKTOP_KEY, name, REG_SZ, data, data.length) === 0;
}

// Set the wallpaper (all monitors) to filePath with the given fit (default Fill). The fit is
// written first, then the picture is set off the main thread. Resolves to whether it worked.
async function apply(filePath, fit = FILL) {
  const lib = load();
  if (!lib || typeof filePath !== 'string' || !filePath || filePath.length > MAX_SET_PATH_CHARS || filePath.includes('\0')) return false;
  if (!fit || !STYLE_VALUE.test(fit.style) || !STYLE_VALUE.test(fit.tile)) return false;
  try {
    if (!writeValue(lib, 'WallpaperStyle', fit.style) || !writeValue(lib, 'TileWallpaper', fit.tile)) return false;
    const text = Buffer.from(`${filePath}\0`, 'utf16le');
    pendingPath = text;
    const ok = await new Promise((resolve) => {
      lib.SystemParametersInfoW.async(SPI_SETDESKWALLPAPER, 0, text, SPIF_UPDATEINIFILE | SPIF_SENDCHANGE, (err, result) => {
        resolve(!err && result !== 0);
      });
    });
    if (pendingPath === text) pendingPath = null;
    return ok;
  } catch (err) {
    console.warn('[xeni] could not set the wallpaper:', describeError(err));
    return false;
  }
}

module.exports = { FILL, MAX_SET_PATH_CHARS, currentPath, currentStyle, apply };
