// Windows system DLLs by their full path in the System32 folder. A DLL loaded by bare name is
// searched for in the app's own folder first, so one planted next to Xeni.exe (or in the working
// folder) would be loaded instead; only Windows' "known DLLs" (kernel32, user32, advapi32, ...)
// are protected from that by Windows itself. Every native module loads through systemDll.
//
// Uses koffi to call exactly one kernel32.dll function (kernel32 is a known DLL, and already loaded
// in every process): GetSystemDirectoryW, the System32 folder's path.

const path = require('path');

const MAX_CHARS = 512;
let systemDir = null;

function systemDirectory() {
  if (systemDir) return systemDir;
  const koffi = require('koffi');
  const kernel32 = koffi.load('kernel32.dll');
  const GetSystemDirectoryW = kernel32.func('__stdcall', 'GetSystemDirectoryW', 'uint32', ['void *', 'uint32']);
  const buffer = Buffer.alloc(MAX_CHARS * 2);
  const chars = GetSystemDirectoryW(buffer, MAX_CHARS);
  if (!chars || chars >= MAX_CHARS) throw new Error('the system folder could not be read');
  const dir = buffer.toString('utf16le', 0, chars * 2);
  if (!path.win32.isAbsolute(dir) || dir.startsWith('\\\\')) throw new Error('the system folder is not a local absolute path');
  systemDir = dir;
  return systemDir;
}

// The full path of a DLL in the System32 folder (name: a plain file name such as 'user32.dll').
function systemDll(name) {
  if (!/^[a-z0-9_]+\.dll$/i.test(name)) throw new Error('not a plain DLL name');
  return path.win32.join(systemDirectory(), name);
}

module.exports = { systemDll };
