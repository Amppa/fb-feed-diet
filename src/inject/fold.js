/**
 * FB Diet - React fold wrapper coordinator (MAIN world)
 *
 * Boot and diagnosis only: right-rail stylesheet, Comet registration pass, settings
 * listener, drift watchdog, and the window.FBDietFold surface assembled from its four
 * siblings (fold-config, fold-verdict, fold-observer, fold-components), read at call time.
 * Decides no category, renders no unit, watches no DOM; badges, bars and probe reports
 * live in window.FBDietUI / window.FBDietProbe. Naming: docs/conventions.md
 *
 * Public API: FEED_UNIT_MODULES, HIDE_MODE, FoldUnit, install(), checkModuleDrift(),
 * getStatus()
 */
window.FBDietFold = (() => {
  'use strict';

  const driftState = { warned: false, hookWarned: false };

  /** Constants via fold-config.js at call time; missing module means do nothing. */
  function getConfig() {
    return window.FBDietFoldConfig || {};
  }

  function withDefaultDefinerPath() {
    const config = getConfig();
    if (typeof config.withDefaultDefinerPath !== 'function') return [];
    return config.withDefaultDefinerPath();
  }

  /** Components via fold-components.js at call time; missing module registers nothing. */
  function getComponents() {
    return window.FBDietFoldComponents || {};
  }

  let emptyHydration = null;
  function getHydration() {
    const hydration = getComponents().hydration;
    if (hydration) return hydration;
    if (!emptyHydration) emptyHydration = { count: 0, byModule: {} };
    return emptyHydration;
  }

  /**
   * Session-level drift verdict built from the Comet hook's loader counters, the Relay
   * capture state and the fold scope. `seen === 0` while the loader is streaming
   * means no registered module name matched anymore - unless we retired those modules
   * ourselves, which is our own doing and never a Facebook rename.
   */
  function computeModuleDrift() {
    const comet = window.FBDietComet;
    const health = comet && typeof comet.getModuleHealth === 'function' ? comet.getModuleHealth() : null;
    const relay = window.FBDietRelay;
    const relayReady = Boolean(relay && typeof relay.isReady === 'function' && relay.isReady());

    const pathname = window.location ? window.location.pathname : undefined;
    let defaults = null;
    let scopeAllowed = true;
    try {
      defaults = window.FB_DIET_DEFAULTS;
      if (defaults && typeof defaults.isFoldScopeAllowed === 'function') {
        scopeAllowed = defaults.isFoldScopeAllowed(pathname);
      }
    } catch (e) {}

    // Media overlay routes (/photo, /photo.php, /photos, /media/set, .../photos/...) remain
    // fold-allowed so a feed behind a photo lightbox keeps its state, but a direct visit has
    // no feed module to load. Do not mistake that expected absence for a renamed Comet component.
    let photoPermalink = false;
    try {
      if (defaults && typeof defaults.isMediaOverlayRoute === 'function') {
        photoPermalink = defaults.isMediaOverlayRoute(pathname);
      } else if (typeof pathname === 'string') {
        photoPermalink = /^\/[^/]+\/photos\/[^/]+(?:\/[^/]+)?\/?$/.test(pathname);
      }
    } catch (e) {}

    const report = {
      suspected: false,
      pathname: pathname || null,
      dCalls: health ? health.dCalls : 0,
      hookActive: health ? health.hookActive === true : false,
      registered: health ? health.registered : 0,
      seen: health ? health.seen : 0,
      patched: health ? health.patched : 0,
      fused: health && health.fused ? health.fused : [],
      hydration: getHydration().count,
      relayReady,
      scopeAllowed,
      photoPermalink
    };

    report.suspected = Boolean(
      health &&
      health.dCalls >= getConfig().DRIFT_MIN_DCALLS &&
      health.seen === 0 &&
      report.fused.length === 0 &&
      relayReady &&
      scopeAllowed &&
      !photoPermalink
    );
    return report;
  }

  function isMasterEnabled() {
    try {
      const bridge = window.FBDietBridge;
      if (!bridge || typeof bridge.getSettings !== 'function') return true;
      if (typeof bridge.isSettingsConfirmed === 'function' && !bridge.isSettingsConfirmed()) return false;
      const settings = bridge.getSettings();
      return !settings || settings.enabled !== false;
    } catch (e) {
      return true;
    }
  }

  function formatDriftSummary(report) {
    try {
      return JSON.stringify(report);
    } catch (e) {
      return '';
    }
  }

  /**
   * Without the hook the loader counters never move, so `suspected` can never become true and
   * a hook-less page would look perfectly healthy. This branch is the only verdict that covers
   * it, and it must never be phrased as a module rename: a disabled extension is dormant by
   * design, not stale.
   */
  function checkModuleDrift() {
    const report = computeModuleDrift();

    if (!report.hookActive) {
      if (!driftState.hookWarned && isMasterEnabled()) {
        driftState.hookWarned = true;
        try {
          console.warn(
            '[FB Diet][Drift] The __d hook is not installed on this page load, so folding is ' +
            'inactive (dormant, not stale). Reload the page to arm it. ' +
            formatDriftSummary(report)
          );
        } catch (e) {}
      }
      return report;
    }

    if (report.suspected && !driftState.warned) {
      driftState.warned = true;
      try {
        console.warn(
          '[FB Diet][Drift] No feed unit module matched after ' + report.dCalls +
          ' module definitions (Relay active, scope allowed, pathname=' +
          (report.pathname || '(unknown)') +
          '). FEED_UNIT_MODULES looks stale and folding may be inactive. ' +
          formatDriftSummary(report)
        );
      } catch (e) {}
    }
    return report;
  }

  function scheduleDriftChecks() {
    const schedule = (typeof window !== 'undefined' && typeof window.setTimeout === 'function')
      ? window.setTimeout
      : (typeof setTimeout === 'function' ? setTimeout : null);
    if (!schedule) return;
    const delays = getConfig().DRIFT_CHECK_DELAYS;
    if (!Array.isArray(delays)) return;
    for (const delay of delays) {
      try { schedule(checkModuleDrift, delay); } catch (e) {}
    }
  }

  const RIGHT_RAIL_STYLE_ID = 'fb-diet-right-rail-style';
  const RIGHT_RAIL_PREHIDE_CSS = `
    /* Pre-hydration first-frame right rail ad suppression (SSR markup) */
    :is(div[role="complementary"], aside, [data-pagelet*="RightRail"]) :is(
      a[attributionsrc],
      a[target^="rhcad"],
      a[href*="fbclid="],
      a[href*="/l.php"]
    ),
    :is(div[role="complementary"], aside, [data-pagelet*="RightRail"]) :is(div, li):has(> :is(
      a[attributionsrc],
      a[target^="rhcad"],
      a[href*="fbclid="],
      a[href*="/l.php"]
    )),
    .CometHomeRightRailUnit:has(.adhidden, .fb-diet-side-ad-hidden),
    .adhidden,
    .fb-diet-side-ad-hidden {
      display: none !important;
    }
  `;
  const RIGHT_RAIL_HYDRATED_CSS = `
    /* Post-hydration right rail suppression: drops broad :is(div, li):has() scan */
    :is(div[role="complementary"], aside, [data-pagelet*="RightRail"]) :is(
      a[attributionsrc],
      a[target^="rhcad"],
      a[href*="fbclid="],
      a[href*="/l.php"]
    ),
    .CometHomeRightRailUnit:has(.adhidden, .fb-diet-side-ad-hidden),
    .adhidden,
    .fb-diet-side-ad-hidden {
      display: none !important;
    }
  `;
  let rightRailHydrated = false;

  function activeRightRailCss() {
    return rightRailHydrated ? RIGHT_RAIL_HYDRATED_CSS : RIGHT_RAIL_PREHIDE_CSS;
  }

  function syncRightRailStyle(doc) {
    try {
      const targetDoc = doc || (typeof document !== 'undefined' ? document : null);
      if (!targetDoc || typeof targetDoc.createElement !== 'function') return false;

      const bridge = window.FBDietBridge;
      const settings = bridge && typeof bridge.getSettings === 'function' ? bridge.getSettings() : null;
      // Pending settings: hide nothing; the confirmed settings-changed event re-syncs.
      if (bridge && typeof bridge.isSettingsConfirmed === 'function' && !bridge.isSettingsConfirmed()) {
        let style = targetDoc.getElementById ? targetDoc.getElementById(RIGHT_RAIL_STYLE_ID) : null;
        if (style && style.parentNode) {
          style.parentNode.removeChild(style);
        }
        return false;
      }
      const shouldHide = !settings || (settings.enabled !== false && settings.foldAds !== false);

      let style = targetDoc.getElementById ? targetDoc.getElementById(RIGHT_RAIL_STYLE_ID) : null;
      if (!shouldHide) {
        if (style && style.parentNode) {
          style.parentNode.removeChild(style);
        }
        return false;
      }

      const css = activeRightRailCss();
      if (!style) {
        style = targetDoc.createElement('style');
        style.id = RIGHT_RAIL_STYLE_ID;
        style.textContent = css;
        (targetDoc.head || targetDoc.documentElement).appendChild(style);
      } else if (style.textContent !== css) {
        style.textContent = css;
      }
      return true;
    } catch (e) {
      // Non-fatal
      return false;
    }
  }

  function narrowRightRailStyle(doc) {
    if (rightRailHydrated) return false;
    rightRailHydrated = true;
    return syncRightRailStyle(doc);
  }

  /**
   * The four modules this file assembles. A sibling that never loaded does not break
   * anything loudly: every read degrades to "do nothing", so install() registers zero
   * components and the page simply does not fold. That silence is the reason for the
   * self-check below - see `missingSiblings`.
   */
  const REQUIRED_SIBLINGS = [
    ['FBDietFoldConfig', 'src/inject/fold-config.js'],
    ['FBDietFoldVerdict', 'src/inject/fold-verdict.js'],
    ['FBDietFoldObserver', 'src/inject/fold-observer.js'],
    ['FBDietFoldComponents', 'src/inject/fold-components.js']
  ];

  function missingSiblings() {
    return REQUIRED_SIBLINGS
      .filter((entry) => !window[entry[0]])
      .map((entry) => entry[1]);
  }

  function install(doc) {
    syncRightRailStyle(doc);

    // Self-check, after the stylesheet and before Comet is read. The right-rail pre-hide
    // is pure CSS and must not be blocked by an absent JS module, while everything past
    // this point is folding and has nothing honest to do without its siblings.
    //
    // Without this guard the drift watchdog would call the missing module a Facebook
    // redesign: `dCalls >= 300 && seen === 0 && relayReady && scopeAllowed` is exactly the
    // shape a failed load of ours produces. Announcing "FEED_UNIT_MODULES looks stale"
    // because our own script was absent would poison the diagnosis itself, so install()
    // fails loudly instead and skips the `fold-installed` announcement - content.js has
    // its own `ping`-triggered announceReady and does not wait on this one.
    const missing = missingSiblings();
    if (missing.length) {
      console.error('[FB Diet][Install] fold modules missing, folding is disabled: ' + missing.join(', '));
      return false;
    }

    const comet = window.FBDietComet;
    if (!comet || typeof comet.registerComponent !== 'function') return false;

    let registered = 0;
    const feedUnitModules = getConfig().FEED_UNIT_MODULES;
    const defaultDefinerPath = getConfig().DEFAULT_DEFINER_PATH;
    if (!Array.isArray(feedUnitModules)) return false;
    const components = getComponents();
    for (const item of feedUnitModules) {
      const moduleName = item.name;
      const category = item.category;
      const definerPath = item.definerPath || defaultDefinerPath;

      let componentToRegister;
      if (moduleName === 'CometAdsSideFeedUnitItem.react') {
        componentToRegister = components.SideAdHidden;
      } else if (moduleName === 'CometHomeRightRailUnit.react') {
        componentToRegister = components.RightRailUnitWrapper;
      } else {
        componentToRegister = function SpecificFold(props) {
          return components.FoldUnit(Object.assign({ entryCategory: category, moduleName }, props));
        };
      }

      if (comet.registerComponent(moduleName, { component: componentToRegister, definerPath })) {
        registered += 1;
      }
    }

    if (window.FBDietBridge) window.FBDietBridge.announceReady('fold-installed');
    return registered > 0;
  }

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('fb-diet:settings-changed', () => {
      syncRightRailStyle();
    });
  }

  install();
  // Not `if (install())`: a page with no Comet hook is dormant, not broken, and the drift
  // verdict for it is the one branch that still has something to say. Only a missing
  // sibling makes install() fail here, and that page has no drift story to tell.
  if (!missingSiblings().length) scheduleDriftChecks();

  return {
    FEED_UNIT_MODULES: withDefaultDefinerPath(),
    get HIDE_MODE() { return getConfig().HIDE_MODE; },
    get FoldUnit() { return getComponents().FoldUnit; },
    // Pure: takes the props and both DOM verdicts, returns the reconciled one. Exported so the
    // DOM-override rule can be tested without mounting a feed unit. // per STRATEGY.md §1.1
    // A missing verdict module answers null, the same "classification impossible" answer the
    // function already returns when no classifier module is present.
    resolveVerdict(props, domSuggested, domSponsored, opts) {
      const verdict = window.FBDietFoldVerdict || {};
      if (typeof verdict.resolveVerdict !== 'function') return null;
      return verdict.resolveVerdict(props, domSuggested, domSponsored, opts);
    },
    install,
    syncRightRailStyle,
    narrowRightRailStyle,
    checkModuleDrift,
    getStatus: () => ({
      hideMode: getConfig().HIDE_MODE,
      modules: withDefaultDefinerPath(),
      // The live counters, not a copy: a snapshot would freeze the hydration count at the
      // first read.
      hydration: getHydration(),
      drift: computeModuleDrift(),
      registered: window.FBDietComet ? window.FBDietComet.listRegistered() : null,
      settings: window.FBDietBridge ? window.FBDietBridge.getSettings() : null
    })
  };
})();
