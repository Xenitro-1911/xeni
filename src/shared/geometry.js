// Shared geometry for Xeni, in design units (CSS px at scale 1). Loaded by the main process
// (require) and by the renderer (<script>, as window.XENI_GEOMETRY); app.js turns it into CSS
// custom properties, so the stylesheet holds no geometry numbers of its own.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.XENI_GEOMETRY = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  return Object.freeze({
    // Expanded panel (horizontal; the side docks use it transposed).
    panelWidth: 572,
    panelHeight: 176,
    // Corner radius everywhere, which is also the radius of the 44px small circle.
    radius: 22,
    // Collapsed notch pill, centred on the panel's top edge.
    pillWidth: 396,
    pillHeight: 44,
    // Mascot: drawn at its expanded size and scaled down when collapsed.
    mascotSize: 72,
    mascotScale: 0.385,
    mascotInset: 20, // expanded: from the panel's leading edge (top when vertical)
    mascotPillInset: 12, // collapsed: from the pill's left edge
    // Islands beside (or below) the expanded mascot.
    islandPadding: 12,
    islandGapAfterMascot: 16,
    islandGap: 10,
    islandRadius: 18,
    // The single island inside the collapsed pill.
    pillIslandGap: 8, // after the collapsed mascot
    pillIslandEndInset: 6, // before the pill's right end
    pillIslandHeight: 32,
    // Eating (shelf drops): the mascot grows up to this much, keeping this margin (window px)
    // inside the window. Collapsed (notch or docked), main enlarges the window for it meanwhile.
    eatMaxScale: 7.5,
    eatMargin: 4,
  });
});
