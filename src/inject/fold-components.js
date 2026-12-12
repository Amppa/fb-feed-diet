/**
 * React fold components: FoldUnit, SideAdHidden, RightRailUnitWrapper.
 * Reads fold-verdict.js / fold-observer.js at call time; FBDietContext stays here for nesting guard.
 */
window.FBDietFoldComponents = (() => {
  'use strict';
  const hydrationStats = {
    count: 0,
    byModule: {}
  };

  const CLASS_FEED_UNIT_FOLDED = 'fb-diet-feed-unit-folded';

  function findFeedWrapper(node) {
    let cur = node;
    while (cur && cur.parentElement) {
      const parent = cur.parentElement;
      if (typeof parent.getAttribute === 'function' && parent.getAttribute('role') === 'feed') {
        return cur;
      }
      cur = parent;
    }
    return null;
  }

  /**
   * Once initial SSR units have committed and the page has scrolled, newly mounted
   * feed units come from client-side pagination and can fold on their first render.
   */
  function isPostLoadScroll() {
    if (hydrationStats.count <= 0) return false;
    if (typeof window === 'undefined') return false;
    return typeof window.scrollY === 'number' && window.scrollY > 0;
  }

  const eventSubscribers = {
    'fb-diet:settings-changed': new Set(),
    'fb-diet:relay-ready': new Set()
  };
  const boundWindowHandlers = {};

  function subscribeWindowEvent(eventName, handler) {
    const subs = eventSubscribers[eventName];
    if (!subs || typeof handler !== 'function') return () => {};
    if (!boundWindowHandlers[eventName] && typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      const dispatch = () => {
        subs.forEach((fn) => {
          try { fn(); } catch (e) {}
        });
      };
      boundWindowHandlers[eventName] = dispatch;
      window.addEventListener(eventName, dispatch);
    }
    subs.add(handler);
    return () => {
      subs.delete(handler);
      if (subs.size === 0 && boundWindowHandlers[eventName] && typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener(eventName, boundWindowHandlers[eventName]);
        delete boundWindowHandlers[eventName];
      }
    };
  }

  const enrichmentCache = new Map();
  const ENRICHMENT_CACHE_MAX = 300;
  const enrichmentStats = { hits: 0, misses: 0 };

  function collectEnrichment(store, props, unitId) {
    if (!store || !window.FBDietRelayMetadata) return null;
    if (unitId && enrichmentCache.has(unitId)) {
      enrichmentStats.hits += 1;
      return enrichmentCache.get(unitId);
    }
    enrichmentStats.misses += 1;
    const res = window.FBDietRelayMetadata.collect(store, props);
    if (res && unitId) {
      if (enrichmentCache.size >= ENRICHMENT_CACHE_MAX) {
        const firstKey = enrichmentCache.keys().next().value;
        enrichmentCache.delete(firstKey);
      }
      enrichmentCache.set(unitId, res);
    }
    return res;
  }

  /** Pre-capture DOM title metadata into titleBarCache before phantom stubbing unmounts children. */
  function captureDomTitleCache(el, unitId, isStaticCategory) {
    if (!el || !unitId || isStaticCategory) return;
    const ui = getUI();
    const cache = ui && ui.titleBarCache;
    if (!cache) return;
    const existing = cache.get(unitId);
    if (existing && existing.actorName && existing.snippetText) return;
    const domMeta = window.FBDietDOMMetadata;
    if (!domMeta || typeof domMeta.collect !== 'function') return;
    try {
      const meta = domMeta.collect(el, false);
      if (!meta) return;
      const actorName = (existing && existing.actorName) || meta.actor || '';
      const snippetText = (existing && existing.snippetText) || meta.snippet || meta.media || '';
      const groupName = (existing && existing.groupName) || meta.group || '';
      const adUrl = (existing && existing.adUrl) || meta.adUrl || '';
      if (!actorName && !snippetText && !groupName && !adUrl) return;
      cache.set(unitId, { actorName, snippetText, groupName, adUrl });
      while (cache.size > 300) {
        const oldest = cache.keys().next();
        if (oldest.done) break;
        cache.delete(oldest.value);
      }
    } catch (e) {}
  }

  let FBDietContext = null;
  function getFoldContext(React) {
    if (!FBDietContext && React && typeof React.createContext === 'function') {
      try {
        FBDietContext = React.createContext(false);
      } catch (e) {
        FBDietContext = null;
      }
    }
    return FBDietContext;
  }

  function getUI() {
    return window.FBDietUI || {};
  }

  function getProbe() {
    return window.FBDietProbe || {};
  }

  /** Verdict delegation to fold-verdict.js; missing module degrades to do-nothing. */
  function getVerdict() {
    return window.FBDietFoldVerdict || {};
  }

  function shouldShowTitle(settings, expanded) {
    const verdict = getVerdict();
    if (typeof verdict.shouldShowTitle !== 'function') return !expanded;
    return verdict.shouldShowTitle(settings, expanded);
  }

  function resolveDetectionMode(settings) {
    const verdict = getVerdict();
    if (typeof verdict.resolveDetectionMode !== 'function') return undefined;
    return verdict.resolveDetectionMode(settings);
  }

  function isFoldScopeBlocked(settings) {
    const verdict = getVerdict();
    if (typeof verdict.isFoldScopeBlocked !== 'function') return false;
    return verdict.isFoldScopeBlocked(settings);
  }

  function resolveVerdict(props, domSuggested, domSponsored, opts) {
    const verdict = getVerdict();
    if (typeof verdict.resolveVerdict !== 'function') return null;
    return verdict.resolveVerdict(props, domSuggested, domSponsored, opts);
  }

  function buildVerdictReport(props, verdict) {
    const module = getVerdict();
    if (typeof module.buildVerdictReport !== 'function') return null;
    return module.buildVerdictReport(props, verdict);
  }

  function createEl(type, props, children) {
    const ui = getUI();
    if (ui.createEl) return ui.createEl(type, props, children);
    const React = window.FBDietComet ? window.FBDietComet.getReact() : null;
    const comet = window.FBDietComet;
    if (!React || !type) return null;
    return comet.createElement(React, type, props, children);
  }

  function mountProbe(element, props, verdict, relayReads) {
    const probe = getProbe();
    const mount = probe.mountProbe;
    if (typeof mount === 'function') {
      return mount.call(probe, element, props, verdict, relayReads);
    }
    return element;
  }

  /** Observer delegation to fold-observer.js; missing answers undefined (nothing scheduled). */
  function getObserver() {
    return window.FBDietFoldObserver || {};
  }

  /** Fail-closed: no authoritative settings yet means render untouched. */
  function isSettingsReady() {
    try {
      const bridge = window.FBDietBridge;
      if (!bridge) return false;
      if (typeof bridge.isSettingsConfirmed === 'function') return bridge.isSettingsConfirmed();
      return true;
    } catch (e) {
      return false;
    }
  }

  function setupDomObserver(containerRef, options) {
    const observer = getObserver();
    if (typeof observer.setupDomObserver !== 'function') return undefined;
    return observer.setupDomObserver(containerRef, options);
  }

  /** Wraps fold content in the nesting context so a nested unit never folds twice. */
  function wrapWithFoldContext(React, FoldContext, content) {
    if (FoldContext && FoldContext.Provider) {
      return createEl(FoldContext.Provider, { value: true }, content);
    }
    const Fragment = React.Fragment || null;
    return Fragment ? createEl(Fragment, null, content) : content;
  }

  /** Expanded unit: re-fold bar plus the always mounted original tree. */
  function renderExpandedView(React, FoldContext, bar, rendered, containerRef) {
    const expandedBody = createEl('div', { ref: containerRef, className: 'fb-diet-expand-body' }, [rendered]);
    return wrapWithFoldContext(React, FoldContext, [bar, expandedBody]);
  }

  /** Folded: bar + 1x1 squashed tree (never unmounted) so IntersectionObserver stays visible. // per docs/architecture.md */
  /** __fbDietHideMode='none' swaps in display:none for memory comparison. */
  /** __fbDietStubMode=true unmounts the squashed subtree until expanded for phantom stub benchmark. */
  function renderFoldedView(React, FoldContext, bar, rendered, containerRef, options) {
    const hideClass = (typeof window !== 'undefined' && window.__fbDietHideMode === 'none')
      ? 'fb-diet-fold-hidden'
      : 'fb-diet-fold-hidden fb-diet-foldsquash';
    const bridge = typeof window !== 'undefined' ? window.FBDietBridge : null;
    const settings = bridge && typeof bridge.getSettings === 'function' ? bridge.getSettings() : null;
    const allowStub = !options || options.allowStub !== false;
    const isStubMode = allowStub && (typeof window !== 'undefined' && (
      window.__fbDietStubMode === true ||
      window.__fbDietStubMode === 'true' ||
      Boolean(settings && settings.perfMode !== false && settings.perfStubMode !== false)
    ));
    const hiddenChildren = isStubMode ? [] : [rendered];
    const hidden = createEl(
      'div',
      {
        ref: containerRef,
        className: hideClass,
        'aria-hidden': 'true',
        'data-phantom-stub': isStubMode ? '1' : undefined
      },
      hiddenChildren
    );
    if (!bar || !hidden) return null;
    return wrapWithFoldContext(React, FoldContext, [bar, hidden]);
  }

  /** Replaces a matched feed unit. */
  function FoldUnit(props) {
    const rendered = props.lastCmp;
    const React = window.FBDietComet ? window.FBDietComet.getReact() : null;
    if (!React || !rendered) return rendered;

    // Fixed order: all hooks unconditionally executed
    const FoldContext = getFoldContext(React);
    const isNested = FoldContext && typeof React.useContext === 'function' ? React.useContext(FoldContext) : false;

    const initialHydrated = isPostLoadScroll();
    const [tick, setTick] = typeof React.useState === 'function' ? React.useState(0) : [0, function noop() {}];
    const [isHydrated, setIsHydrated] = typeof React.useState === 'function' ? React.useState(initialHydrated) : [true, function noop() {}];
    // Three DOM slots converge in one state; per-detector evidence kept for render/probe.
    const [domScan, setDomScan] = typeof React.useState === 'function' ? React.useState({ suggested: null, sponsored: null, surface: null }) : [{ suggested: null, sponsored: null, surface: null }, function noop() {}];
    const containerRef = (React && typeof React.useRef === 'function') ? React.useRef(null) : { current: null };
    // Pending store-not-ready flag: boolean ref cleared by relay-ready broadcast.
    const pendingStoreRef = (React && typeof React.useRef === 'function') ? React.useRef(false) : { current: false };
    const unitIdRef = (React && typeof React.useRef === 'function') ? React.useRef(null) : { current: null };

    if (typeof React.useEffect === 'function') {
      React.useEffect(() => {
        const refresh = () => setTick((value) => value + 1);
        return subscribeWindowEvent('fb-diet:settings-changed', refresh);
      }, []);
    }

    if (typeof React.useEffect === 'function') {
      React.useEffect(() => {
        const onRelayReady = () => {
          if (pendingStoreRef.current) {
            setTick((value) => value + 1);
          }
        };
        return subscribeWindowEvent('fb-diet:relay-ready', onRelayReady);
      }, []);
    }

    const useSafeLayoutEffect = React.useLayoutEffect || React.useEffect;
    if (typeof useSafeLayoutEffect === 'function') {
      useSafeLayoutEffect(() => {
        if (!initialHydrated) {
          setIsHydrated(true);
        }
        const mod = props.moduleName || 'unit';
        hydrationStats.count += 1;
        hydrationStats.byModule[mod] = (hydrationStats.byModule[mod] || 0) + 1;
        const bridge = window.FBDietBridge;
        if (bridge && bridge.isDebugEnabled && bridge.isDebugEnabled()) {
          console.info('[FB Diet][Hydration] #' + hydrationStats.count + ' committed:', mod);
        }
      }, []);
    }

    // Merge one detector result; object-spread for test-harness setState shape.
    const mergeScan = (slot, detected) => {
      setDomScan(Object.assign({}, domScan, { [slot]: detected }));
    };

    const settingsReady = isSettingsReady();
    const effectBridge = window.FBDietBridge;
    const effectSettings = settingsReady && effectBridge && typeof effectBridge.getSettings === 'function'
      ? effectBridge.getSettings()
      : null;
    const effectEnabled = Boolean(effectSettings && effectSettings.enabled !== false);
    const effectMode = effectEnabled ? resolveDetectionMode(effectSettings) : null;

    if (typeof React.useEffect === 'function') {
      React.useEffect(() => {
        // Run after hydration commit (ref mounted); nested units never schedule work.
        if (!isHydrated || isNested || !settingsReady || !effectEnabled || effectMode !== 'dom') return;
        // Stage-1 short-circuit: props-decided ad never needs an observer.
        if (!props.entryCategory && props.payload) {
          const classify = window.FBDietRelayClassify;
          if (classify && typeof classify.adVerdictFromProps === 'function') {
            let propsAd = null;
            try {
              propsAd = classify.adVerdictFromProps(props.payload);
            } catch (e) {
              propsAd = null;
            }
            if (propsAd) return;
          }
        }
        // A decided sponsorship is likewise unbeatable from this side.
        if (domScan.sponsored && domScan.sponsored.isSponsored) return;
        // Declared category is structural; arm sponsored slot alone. // per STRATEGY.md §1.1
        const entryDeclared = Boolean(props.entryCategory);
        const skip = {
          suggested: entryDeclared || Boolean(domScan.suggested && domScan.suggested.isSuggested),
          sponsored: Boolean(domScan.sponsored && domScan.sponsored.isSponsored),
          surface: entryDeclared || Boolean(domScan.surface && domScan.surface.isSurface)
        };
        if (skip.suggested && skip.sponsored && skip.surface) return;
        return setupDomObserver(containerRef, {
          skip,
          // Decided surface / declared category already proves veto without a walk.
          vetoYes: entryDeclared || Boolean(domScan.surface && domScan.surface.isSurface),
          onResult: (slot, detected) => {
            if (slot !== 'surface') {
              captureDomTitleCache(containerRef.current, unitIdRef.current, false);
            }
            mergeScan(slot, detected);
          }
        });
      }, [isHydrated, isNested, settingsReady, effectEnabled, effectMode, domScan]);
    }

    if (typeof useSafeLayoutEffect === 'function') {
      useSafeLayoutEffect(() => {
        if (!isHydrated || isNested) return;
        const el = containerRef.current;
        if (!el) return;
        const wrapper = findFeedWrapper(el);
        if (!wrapper || !wrapper.classList) return;
        const isHidden = Boolean(el.classList && el.classList.contains('fb-diet-fold-hidden'));
        if (wrapper.classList.contains(CLASS_FEED_UNIT_FOLDED) !== isHidden) {
          wrapper.classList.toggle(CLASS_FEED_UNIT_FOLDED, isHidden);
        }
      }, [isHydrated, isNested, tick, domScan]);
    }

    if (typeof React.useEffect === 'function') {
      React.useEffect(() => () => {
        const el = containerRef.current;
        if (!el) return;
        const wrapper = findFeedWrapper(el);
        if (wrapper && wrapper.classList && wrapper.classList.contains(CLASS_FEED_UNIT_FOLDED)) {
          wrapper.classList.remove(CLASS_FEED_UNIT_FOLDED);
        }
      }, []);
    }

    if (isNested || !isHydrated) return rendered;

    try {
      if (!React || !rendered) return rendered;

      const bridge = window.FBDietBridge;
      if (!bridge) return rendered;

      const settings = bridge.getSettings();
      // Pending or off: untouched, no verdict, no report, no probe.
      if (!isSettingsReady()) return rendered;
      if (!settings.enabled) return rendered;

      // Fold scope: outside allowlist skip everything; probe stays with null. // per docs/architecture.md
      if (isFoldScopeBlocked(settings)) {
        return mountProbe(rendered, props, null, null);
      }

      // Pipeline split: 'dom' skips data engine entirely, no Relay read. // per STRATEGY.md §1
      const mode = resolveDetectionMode(settings);
      const skipDataEngine = mode === 'dom';
      const verdict = resolveVerdict(props, domScan.suggested, domScan.sponsored, { skipDataEngine, domSurface: domScan.surface });
      if (!verdict) return rendered;

      const verdictCategory = verdict.category;
      const unitId = verdict.unitId;
      unitIdRef.current = unitId;
      const store = verdict.store;
      const relayReads = verdict.reads;

      // Only DISPLAYED category substituted; verdict left alone (display-vs-verdict).
      const category = verdict.display.category;

      if (mode === 'relay' && !verdictCategory) {
        // No-unit-id in relay: render untouched, hand verdict to report.
        // Store-not-ready: skip report, mark pending for relay-ready re-render.
        const relay = window.FBDietRelay;
        // No relay module (tests): report regular, pending would leak with no wake-up.
        const relayReady = !relay || typeof relay.isReady !== 'function' || relay.isReady();
        if (!relayReady) {
          pendingStoreRef.current = true;
          return mountProbe(rendered, props, verdict, relayReads);
        }
        pendingStoreRef.current = false;
        if (typeof bridge.reportRegular === 'function') bridge.reportRegular(store || buildVerdictReport(props, verdict));
        return mountProbe(rendered, props, verdict, relayReads);
      }

      // Resolved relay verdict clears pending flag.
      if (mode === 'relay') {
        pendingStoreRef.current = false;
      }

      const defaultMode = bridge.getFoldMode ? bridge.getFoldMode(category) : (bridge.isEnabled(category) ? 'mini' : 'off');
      const visual = bridge.getUnitVisualState
        ? bridge.getUnitVisualState(unitId, defaultMode)
        : { isFolded: defaultMode !== 'off' };

      const isFolded = visual.isFolded;

      // Report counters: any folded unit counts toward blocked/filtered
      if (isFolded) {
        bridge.reportBlocked(buildVerdictReport(props, verdict));
      } else if (category === 'regular') {
        if (typeof bridge.reportRegular === 'function') {
          bridge.reportRegular(store || buildVerdictReport(props, verdict));
        }
      } else {
        if (typeof bridge.reportAllowed === 'function') {
          bridge.reportAllowed(buildVerdictReport(props, verdict));
        }
      }

      const onToggle = () => {
        try {
          bridge.toggle(unitId);
          setTick(tick + 1);
        } catch (e) {
        }
      };

      const keepBar = settings.alwaysShowFoldBar !== false;
      if (!isFolded && !keepBar) {
        if (mode === 'dom' && !domScan.sponsored) {
          const wrapped = createEl('div', { ref: containerRef, className: 'fb-diet-full-container', style: { display: 'contents' } }, [rendered]);
          return mountProbe(wrapped || rendered, props, verdict, relayReads);
        }
        return mountProbe(rendered, props, verdict, relayReads);
      }

      const ui = getUI();
      const isMini = Boolean(settings.minimizedFoldMode);
      const showTitle = shouldShowTitle(settings, !isFolded);
      // Tooltip mode normalized here for TitleBar.
      const defaults = window.FB_DIET_DEFAULTS;
      const tooltipMode = defaults && typeof defaults.normalizeTooltipMode === 'function'
        ? defaults.normalizeTooltipMode(settings.tooltipMode)
        : (settings.tooltipMode === 'off' || settings.tooltipMode === 'normal' || settings.tooltipMode === 'large' ? settings.tooltipMode : 'large');
      // Relay keeps no-DOM-scan invariant; 'dom' allows title scan. // per docs/architecture.md
      const allowDomScan = mode === 'dom';

      // Enrichment feeds the title, the tooltip preview, and the probe alike. It is a
      // Relay store read (record ids, no DOM), so it is always collected whenever the
      // store is available; gating it on one consumer starves the others. 'dom' mode
      // reads DOM instead.
      const enrichment = collectEnrichment(store, props, unitId);

      const TitleBarComponent = ui.TitleBar;
      const bar = createEl(
        TitleBarComponent,
        {
          category,
          unitId,
          isExpanded: !isFolded,
          isMini,
          showTitle,
          tooltipMode,
          allowDomScan,
          enrichment,
          onToggle,
          onSuggestedDetected: !domScan.suggested ? (detected) => mergeScan('suggested', detected) : null
        },
        []
      );

      if (!isFolded) {
        return mountProbe(
          renderExpandedView(React, FoldContext, bar, rendered, containerRef),
          props,
          verdict,
          relayReads
        );
      }

      // Folded bar + squashed tree, else untouched render.
      const isStaticCategory = defaults && typeof defaults.isStaticCategory === 'function'
        ? defaults.isStaticCategory(category)
        : (category === 'reels' || category === 'stories' || category === 'suggestedGroup');
      const cachedTitle = unitId && ui && ui.titleBarCache ? ui.titleBarCache.get(unitId) : null;
      const hasCachedTitle = Boolean(cachedTitle && (cachedTitle.actorName || cachedTitle.snippetText));
      const needsDomTitle = mode === 'dom' && !isStaticCategory && (showTitle || tooltipMode !== 'off') && !hasCachedTitle;
      const folded = renderFoldedView(React, FoldContext, bar, rendered, containerRef, { allowStub: !needsDomTitle });
      if (!folded) return rendered;
      return mountProbe(folded, props, verdict, relayReads);
    } catch (e) {
      return rendered;
    }
  }

  function SideAdHidden(props) {
    const rendered = props.lastCmp;
    const React = window.FBDietComet ? window.FBDietComet.getReact() : null;
    if (!React || !rendered) return rendered;

    const [isHydrated, setIsHydrated] = typeof React.useState === 'function' ? React.useState(false) : [true, function noop() {}];
    const useSafeLayoutEffect = React.useLayoutEffect || React.useEffect;
    if (typeof useSafeLayoutEffect === 'function') {
      useSafeLayoutEffect(() => {
        setIsHydrated(true);
        hydrationStats.count += 1;
        hydrationStats.byModule['SideAdHidden'] = (hydrationStats.byModule['SideAdHidden'] || 0) + 1;
        if (window.FBDietFold && typeof window.FBDietFold.narrowRightRailStyle === 'function') {
          window.FBDietFold.narrowRightRailStyle();
        }
      }, []);
    }

    if (!isHydrated) return rendered;

    const bridge = window.FBDietBridge;
    if (!bridge) return rendered;

    const settings = bridge.getSettings();
    if (!isSettingsReady()) return rendered;
    if (!settings.enabled || settings.foldAds === false) return rendered;

    // Pure visual hide, never counted/logged. // per docs/architecture.md
    return createEl('div', { className: 'adhidden fb-diet-side-ad-hidden', style: { display: 'none' } }, []);
  }

  function RightRailUnitWrapper(props) {
    const rendered = props.lastCmp;
    const React = window.FBDietComet ? window.FBDietComet.getReact() : null;
    if (!React || !rendered) return rendered;

    const [isHydrated, setIsHydrated] = typeof React.useState === 'function' ? React.useState(false) : [true, function noop() {}];
    const useSafeLayoutEffect = React.useLayoutEffect || React.useEffect;
    if (typeof useSafeLayoutEffect === 'function') {
      useSafeLayoutEffect(() => {
        setIsHydrated(true);
        hydrationStats.count += 1;
        hydrationStats.byModule['RightRailUnitWrapper'] = (hydrationStats.byModule['RightRailUnitWrapper'] || 0) + 1;
        if (window.FBDietFold && typeof window.FBDietFold.narrowRightRailStyle === 'function') {
          window.FBDietFold.narrowRightRailStyle();
        }
      }, []);
    }

    if (!isHydrated) return rendered;

    return createEl('div', { className: 'CometHomeRightRailUnit' }, [rendered]);
  }
  return {
    FoldUnit,
    SideAdHidden,
    RightRailUnitWrapper,
    collectEnrichment,
    getEnrichmentStats: () => ({ ...enrichmentStats }),
    // Live object: hydration reports committed counts so far.
    get hydration() {
      return hydrationStats;
    }
  };
})();
