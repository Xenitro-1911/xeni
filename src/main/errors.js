// What Xeni prints about an error: its name, code and message, with quoted text (Node puts file
// paths there, e.g. "ENOENT: no such file or directory, stat 'C:\...'") and anything else that
// looks like a path masked. Never a stack trace, file name or path.

function describeError(err) {
  if (!(err instanceof Error)) return typeof err;
  const message = String(err.message || '')
    .replace(/'[^']*'|"[^"]*"/g, "'…'")
    .replace(/(?:[A-Za-z]:|\\\\|\/)[^\s,;)]*[\\/][^\s,;)]*/g, '…');
  return [err.name, err.code, message].filter(Boolean).join(': ');
}

module.exports = { describeError };
