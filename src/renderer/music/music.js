// Music: a music-note dot in the launcher. Clicking it opens two circles in island 1:
//   GREEN  Spotify       what happens depends on spotify.getStatus():
//                        loggedOut  starts login ("Check your browser" while loggingIn), and the
//                                   pages open by themselves once it is ready
//                        notPremium island 2 says "Spotify Premium is required", nothing else
//                        error      the message and a Retry
//                        ready      the Spotify pages (spotify-pages.js) open in island 2
//   RED    Local media   video, YouTube, Apple Music, anything playing on this PC: the page from
//                        music/local-media-page, loaded the first time it is needed (a plain
//                        "Loading…" shows until it is there)
// Right-click the green circle (or the music dot) once logged in: "Log out of Spotify", in the
// same menu as the mascot's.
//
// The local media page (music/local-media-page.js) is loaded the first time it is needed and
// opened and closed with island 2 (setOpen), so it runs nothing while hidden.
//
// Island 2 is closed (Spotify told it is no longer needed, timers stopped) when the layer is left,
// another feature claims island 2, or the panel collapses or opens again.
// Loaded after app.js and launcher.js (registerFeature, claimIsland2) and spotify-api.js,
// spotify-pages.js.

(function () {
  const ns = window.XeniMusic;
  const sp = ns.spotify;
  const stage = document.getElementById('stage');
  const SCRIPT_URL = document.currentScript ? document.currentScript.src : location.href;

  const NOTE_ICON =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M9 17.5V6l9-2v11.5"/><circle cx="6.5" cy="17.5" r="2.5"/><circle cx="15.5" cy="15.5" r="2.5"/></svg>';
  const SPOTIFY_ICON =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round"><path d="M5.5 9.2c4-1.2 9-.9 13 1.3"/><path d="M6.3 12.9c3.4-.9 7.1-.6 10.4 1.1"/><path d="M7.2 16.4c2.8-.6 5.4-.4 7.9.9"/></svg>';
  const LOCAL_ICON =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="5" width="16" height="11" rx="2.2"/><path d="M10 8.2v4.6l4-2.3z" fill="currentColor"/><path d="M9 20h6"/></svg>';

  const GREEN = '#1db954';
  const RED = '#e5484d';
  const MENU_RESTORE_MS = 150; // after the menu's fade

  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };

  const icon = (markup) => {
    const doc = new DOMParser().parseFromString(markup, 'image/svg+xml');
    return document.importNode(doc.documentElement, true);
  };

  let status = { state: 'loggedOut', message: '' };
  let intent = false; // the user asked for Spotify (a login is under way): open it once ready
  let view = null; // what island 2 shows: null | 'message' | 'spotify' | 'local'

  // --- Island 1: the two circles --------------------------------------------------------------

  const choice = el('div', 'music-choice');

  function makeOption(className, color, markup, label) {
    const option = el('div', `music-option ${className}`);
    const circle = el('div', 'music-circle');
    circle.setAttribute('role', 'button');
    circle.setAttribute('aria-label', label);
    circle.style.setProperty('--circle-color', color);
    circle.append(icon(markup));
    const caption = el('div', 'music-label', label);
    option.append(circle, caption);
    return { option, circle, caption };
  }

  const green = makeOption('music-spotify', GREEN, SPOTIFY_ICON, 'Spotify');
  const red = makeOption('music-local', RED, LOCAL_ICON, 'Local media');
  choice.append(green.option, red.option);

  function renderChoice() {
    green.caption.textContent = status.state === 'loggingIn' ? 'Check your browser' : 'Spotify';
  }

  green.circle.addEventListener('click', onGreen);
  red.circle.addEventListener('click', showLocal);
  green.circle.addEventListener('contextmenu', maybeLogoutMenu);

  // --- Island 2 ----------------------------------------------------------------------------------

  const panel = el('div', 'music-panel');
  panel.hidden = true;
  const message = el('div', 'music-message');
  message.hidden = true;
  const localHost = el('div', 'music-local-host');
  localHost.hidden = true;
  const pages = ns.createSpotifyPages();
  panel.append(message, pages.el, localHost);
  document.querySelector('.island-2 .island-content').append(panel);

  // While something shows in island 2, a collapsing panel closes it (Spotify must not keep
  // polling behind a closed panel). Only watched while a view is open.
  const collapseWatch = new MutationObserver(() => {
    if (!stage.classList.contains('expanded')) closeView();
  });

  function setView(next) {
    if (next === 'local' && view !== 'local') localOpen(true);
    if (next !== 'local' && view === 'local') localOpen(false);
    if (next !== 'spotify') pages.close();
    if (next === null) {
      view = null;
      panel.hidden = true;
      message.hidden = true;
      localHost.hidden = true;
      collapseWatch.disconnect();
      return;
    }
    if (view === null) collapseWatch.observe(stage, { attributes: true, attributeFilter: ['class'] });
    claimIsland2('music');
    view = next;
    panel.hidden = false;
    message.hidden = next !== 'message';
    localHost.hidden = next !== 'local';
    if (next === 'spotify') pages.open();
  }

  function closeView() {
    setView(null);
  }

  // text, and optionally one button: { label, run }.
  function showMessage(text, action) {
    const children = [el('div', 'music-message-text', text)];
    if (action) {
      const button = el('button', 'timer-button', action.label);
      button.type = 'button';
      button.addEventListener('click', action.run);
      children.push(button);
    }
    message.replaceChildren(...children);
    setView('message');
  }

  const RETRY = { label: 'Retry', run: () => onRetry() };
  const LOG_IN = { label: 'Log in', run: () => startLogin() };
  const RECONNECT = { label: 'Reconnect Spotify', run: () => startLogin() };

  // --- Spotify ------------------------------------------------------------------------------------

  function onGreen() {
    switch (status.state) {
      case 'loggedOut':
        // A message (e.g. "Spotify needs a new permission. Log in again.") is shown first, with
        // the normal login button.
        if (status.message) {
          intent = true;
          applyStatusToView();
        } else {
          startLogin();
        }
        break;
      case 'loggingIn':
        intent = true;
        break;
      default:
        intent = true;
        applyStatusToView();
    }
  }

  function startLogin() {
    intent = true;
    setStatus({ state: 'loggingIn', message: '' });
    sp.login();
  }

  // What island 2 should show for the status, for a user who asked for Spotify.
  function applyStatusToView() {
    if (!intent) {
      if (view === 'spotify' && status.state !== 'ready') closeView();
      return;
    }
    switch (status.state) {
      case 'ready':
        if (view !== 'spotify') setView('spotify');
        break;
      case 'notPremium':
        showMessage('Spotify Premium is required');
        break;
      case 'needsReauth':
        showMessage(status.message || 'Spotify needs a new permission', RECONNECT);
        break;
      case 'error':
        showMessage(status.message || "Spotify isn't responding", RETRY);
        break;
      case 'loggingIn':
        showMessage('Check your browser');
        break;
      case 'loggedOut':
        if (status.message) showMessage(status.message, LOG_IN);
        else if (view === 'spotify' || view === 'message') closeView();
        break;
      default:
        if (view === 'spotify' || view === 'message') closeView();
    }
  }

  async function onRetry() {
    const next = await sp.getStatus();
    setStatus(next);
    if (next.state === 'error' || next.state === 'loggedOut' || next.state === 'needsReauth') {
      startLogin();
    }
  }

  function setStatus(next) {
    status = next;
    renderChoice();
    applyStatusToView();
  }

  sp.onStatus(setStatus);
  sp.getStatus().then((next) => {
    // A push that arrived first is newer than this answer.
    if (status.state === 'loggedOut' && next.state !== 'loggedOut') setStatus(next);
  });

  // --- Logging out (the mascot's menu, with only this item) -----------------------------------------

  const loggedIn = () => status.state === 'ready' || status.state === 'notPremium' || status.state === 'needsReauth' || status.state === 'error';

  function maybeLogoutMenu(event) {
    event.preventDefault();
    if (!loggedIn()) return;
    showLogoutMenu(event.clientX, event.clientY);
  }

  function logout() {
    intent = false;
    closeView();
    setStatus({ state: 'loggedOut', message: '' });
    sp.logout();
  }

  // app.js owns the menu (placing it, keeping the panel open, Escape, click-through): its rows are
  // swapped for ours while it is open, and put back once it has closed.
  function showLogoutMenu(x, y) {
    const menu = document.getElementById('menu');
    if (!menu || typeof openMenu !== 'function' || typeof closeMenu !== 'function' || menu.classList.contains('open')) return;
    const others = Array.from(menu.children);
    for (const row of others) row.hidden = true;
    const row = el('div', 'menu-item');
    row.setAttribute('role', 'menuitem');
    row.append(el('span', 'menu-tick', '✓'), el('span', '', 'Log out of Spotify'));
    row.addEventListener('click', () => {
      closeMenu();
      logout();
    });
    menu.prepend(row);
    let opened = false;
    const watch = new MutationObserver(() => {
      if (menu.classList.contains('open')) {
        opened = true;
        return;
      }
      if (!opened) return;
      watch.disconnect();
      setTimeout(() => {
        row.remove();
        for (const other of others) other.hidden = false;
      }, MENU_RESTORE_MS);
    });
    watch.observe(menu, { attributes: true, attributeFilter: ['class'] });
    openMenu(x, y);
  }

    // --- Local media ----------------------------------------------------------------------------------
  // music/local-media-page.js (the media agent's) is a classic script: XeniLocalMediaPage.create()
  // gives { element, setOpen(bool), destroy() }. It is injected the first time the red circle is
  // clicked; until it is there a plain "Loading…" shows (a failed load is tried again next time).

  let localPage = null;
  let localLoading = null;

  function showLocal() {
    intent = false;
    setView('local');
    if (localPage) return;
    localHost.replaceChildren(el('div', 'music-message-text', 'Loading…'));
    loadLocalPage().then(() => {
      if (view === 'local' && localPage) localPage.setOpen(true);
    });
  }

  function localOpen(open) {
    if (!localPage) return;
    try {
      localPage.setOpen(open);
    } catch (err) {
      console.warn('[xeni] music: the local media page failed:', err && err.message);
    }
  }

  function loadLocalPage() {
    if (localLoading) return localLoading;
    localLoading = new Promise((resolve) => {
      const finish = () => {
        try {
          if (window.XeniLocalMediaPage && typeof window.XeniLocalMediaPage.create === 'function') {
            localPage = window.XeniLocalMediaPage.create();
            localHost.replaceChildren(localPage.element);
          }
        } catch (err) {
          console.warn('[xeni] music: the local media page failed to start:', err && err.message);
        }
        resolve();
      };
      if (window.XeniLocalMediaPage) return finish();
      const script = document.createElement('script');
      script.src = new URL('./local-media-page.js', SCRIPT_URL).href;
      script.onload = finish;
      script.onerror = () => {
        script.remove();
        resolve();
      };
      document.head.append(script);
    }).finally(() => {
      localLoading = null;
    });
    return localLoading;
  }

// --- The launcher entry -----------------------------------------------------------------------------

  const entry = {
    id: 'music',
    label: 'Music',
    icon: NOTE_ICON,
    color: '#e8478b',
    detail: () => (status.state === 'ready' ? 'Spotify and local media' : 'Spotify or local media'),
    content: choice,
    onOpen: () => {
      intent = false;
      renderChoice();
    },
    onClose: () => {
      intent = false;
      closeView();
    },
    closeView,
    onPanelShown: closeView,
  };
  registerFeature(entry);
  entry.dot.addEventListener('contextmenu', maybeLogoutMenu);
})();
