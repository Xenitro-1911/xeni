const COLLAPSE_DELAY_MS = 300;
// Shrink (200ms) + margin, in case transitionend never fires.
const RELEASE_FALLBACK_MS = 300;

const notch = document.getElementById('notch');
const body = document.getElementById('body');
const surface = document.getElementById('surface');
const hitArea = document.getElementById('hit-area');
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

let collapseTimer = null;
let releaseTimer = null;
let awaitingRelease = false;

function cancelPending() {
  clearTimeout(collapseTimer);
  clearTimeout(releaseTimer);
  collapseTimer = releaseTimer = null;
  awaitingRelease = false;
}

function expand() {
  cancelPending();
  window.xeni.setInteractive(true);
  notch.classList.add('expanded');
}

function collapse() {
  notch.classList.remove('expanded');
  awaitingRelease = true;
  if (reducedMotion.matches) {
    release();
  } else {
    releaseTimer = setTimeout(release, RELEASE_FALLBACK_MS);
  }
}

// Click-through goes back on only once the shape has fully collapsed.
function release() {
  if (!awaitingRelease) return;
  cancelPending();
  window.xeni.setInteractive(false);
}

hitArea.addEventListener('mouseenter', expand);
surface.addEventListener('mouseenter', expand);

surface.addEventListener('mouseleave', () => {
  if (!notch.classList.contains('expanded')) return;
  cancelPending();
  collapseTimer = setTimeout(collapse, COLLAPSE_DELAY_MS);
});

body.addEventListener('transitionend', (event) => {
  if (event.propertyName === 'transform') release();
});
