/**
 * FB Diet - MAIN world bridge
 *
 * MAIN world scripts cannot use chrome.* APIs, so this module is the only place that owns
 * runtime state inside the page:
 *   - settings pushed from the service worker (window.__fbDietSetSettings) or from the
 *     content script (postMessage)
 *   - per feed unit expand/collapse state plus the "already reported" dedupe sets
 *   - blocked / allowed / regular events posted back to the content script, which keeps
 *     writing the throttled counters to chrome.storage
 *
 * Message protocol
 *   MAIN    -> content : { source: 'fb-diet/main',    type: ready | blocked | allowed | regular | settings-applied | diag }
 *   content -> MAIN    : { source: 'fb-diet/content', type: ping | settings }
 *
 * Loading order (manifest): comet.js -> relay.js -> relay-classify.js -> bridge.js -> fold.js
 */
window.FBDietBridge = (() => {
  'use strict';

  const SOURCE_MAIN = 'fb-diet/main';
  const SOURCE_CONTENT = 'fb-diet/content';
  const VERSION = 1;

  // Folding is enabled out of the box; per-category switches stay available for tuning.
  const defs = (typeof window !== 'undefined' && window.FB_DIET_DEFAULTS) || (typeof globalThis !== 'undefined' && globalThis.FB_DIET_DEFAULTS) || {};
  const DEFAULT_SETTINGS = defs.SETTINGS || {};

  const STORAGE_CACHE_KEY = defs.SETTINGS_CACHE_KEY || 'fb_diet_settings_cache';

  function loadCachedSettings() {
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        const raw = window.localStorage.getItem(STORAGE_CACHE_KEY);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed && typeof parsed === 'object') {
            const cached = Object.assign({}, DEFAULT_SETTINGS);
            for (const key of Object.keys(DEFAULT_SETTINGS)) {
              if (Object.prototype.hasOwnProperty.call(parsed, key)) cached[key] = parsed[key];
            }
            return cached;
          }
        }
      }
    } catch (e) {
      // Storage unavailable or disabled: fall through to defaults
    }
    return Object.assign({}, DEFAULT_SETTINGS);
  }

  const MAX_EXPANDED = 800;
  const MAX_REPORTS = 200;
  const MAX_REGULAR = 150;

  let settings = loadCachedSettings();
  // Fail-closed gate: the cached value is only a guess until the isolated world
  // pushes the authoritative chrome.storage copy (postMessage 'settings' or the
  // service-worker __fbDietSetSettings entry). While unconfirmed the MAIN world
  // renders untouched and reports nothing, so an `off` switch never flashes a bar.
  let settingsConfirmed = false;
  let lastError = null;
  let debugEnabled = typeof defs.isDebugUrl === 'function'
    ? defs.isDebugUrl(window.location.search)
    : /[?&]fb_diet_debug=1(?:&|$)/.test(window.location.search);

  function debugLog(event, payload) {
    if (!debugEnabled) return;
    console.info('[FB Diet][MAIN]', event, payload || '');
  }

  const toggled = [];
  const toggledSet = new Set();
  const reportedBlocked = [];
  const reportedBlockedSet = new Set();
  const reportedRegular = [];
  const reportedRegularSet = new Set();
  const reportedAllowed = [];
  const reportedAllowedSet = new Set();
  const recentReports = [];

  function recordError(error) {
    lastError = error && error.message ? error.message : String(error);
  }

  function post(type, payload) {
    try {
      window.postMessage({ source: SOURCE_MAIN, version: VERSION, type, payload: payload || null }, window.location.origin);
    } catch (e) {
      recordError(e);
    }
  }

  /** Debug channel from comet.js: lifecycle/crash context, persisted by content.js, never counted. */
  function postDiagnostic(payload) {
    post('diag', payload);
    debugLog('diag', payload);
  }

  /** FIFO-bounded set insert. Returns false when the key was already present. */
  function remember(list, set, key, max) {
    if (set.has(key)) return false;
    set.add(key);
    list.push(key);
    while (list.length > max) set.delete(list.shift());
    return true;
  }

  function getFoldMode(category) {
    if (!category) return 'off';
    const classify = window.FBDietRelayClassify;
    if (classify && typeof classify.getCategoryFoldMode === 'function') {
      return classify.getCategoryFoldMode(category, settings);
    }
    return isEnabled(category) ? 'mini' : 'off';
  }

  function getUnitVisualState(unitId, defaultMode) {
    const isToggled = Boolean(unitId) && toggledSet.has(unitId);
    const isDefaultFolded = defaultMode !== 'off';
    const isFolded = isDefaultFolded ? !isToggled : isToggled;
    return { isFolded };
  }

  function isUnitFolded(unitId, defaultFolded) {
    if (!unitId) return Boolean(defaultFolded);
    const defaultMode = defaultFolded ? 'mini' : 'off';
    return getUnitVisualState(unitId, defaultMode).isFolded;
  }

  function isExpanded(unitId, defaultFolded = true) {
    return !isUnitFolded(unitId, defaultFolded);
  }

  function toggle(unitId) {
    if (!unitId) return false;
    if (toggledSet.has(unitId)) {
      toggledSet.delete(unitId);
      const index = toggled.indexOf(unitId);
      if (index !== -1) toggled.splice(index, 1);
      return false;
    }
    return remember(toggled, toggledSet, unitId, MAX_EXPANDED);
  }

  function getSettings() {
    return settings;
  }

  /** True once the authoritative settings arrived (content.js or service worker). */
  function isSettingsConfirmed() {
    return settingsConfirmed;
  }

  /**
   * Applies settings coming from the extension. Only known keys are accepted so a stray
   * message cannot inject arbitrary state.
   */
  function setSettings(next) {
    if (!next || typeof next !== 'object') return settings;

    const merged = Object.assign({}, settings);
    let changed = false;
    for (const key of Object.keys(next)) {
      if (!Object.prototype.hasOwnProperty.call(DEFAULT_SETTINGS, key)) continue;
      if (merged[key] !== next[key]) {
        merged[key] = next[key];
        changed = true;
      }
    }

    settings = merged;
    const firstConfirmation = !settingsConfirmed;
    settingsConfirmed = true;
    if (changed || firstConfirmation) {
      try {
        if (typeof window !== 'undefined' && window.localStorage) {
          window.localStorage.setItem(STORAGE_CACHE_KEY, JSON.stringify(settings));
        }
      } catch (e) {
        // Ignore quota/private mode errors
      }
      debugLog('settings-applied', settings);
      post('settings-applied', { settings });
      // Existing feed units do not necessarily re-render when a storage value
      // changes. The fold wrapper subscribes to this event so master/category
      // toggles apply immediately without requiring a page refresh.
      window.dispatchEvent(new CustomEvent('fb-diet:settings-changed', { detail: settings }));
    }
    return settings;
  }

  function isEnabled(category) {
    return window.FBDietRelayClassify ? window.FBDietRelayClassify.isCategoryEnabled(category, settings) : false;
  }

  function attachReport(type, payload) {
    recentReports.push(Object.assign({ type, at: Date.now() }, payload));
    while (recentReports.length > MAX_REPORTS) recentReports.shift();
  }
  /**
   * The shared report path for a categorized unit. `debugEvent` is what the console log calls
   * this decision, which is not always the message type: a folded unit posts 'blocked' but logs
   * 'folded'.
   *
   * The post payload and the debug log share one object, but `attachReport` gets the classifier's
   * own `result` — that is the wider record (signal, isSuggested, …) behind
   * `FBDietBridge.getRecentReports()`, and narrowing it to the payload would quietly shrink a
   * user-visible diagnostic.
   */
  function reportCategorized(type, debugEvent, list, set, result) {
    const key = result.unitId + ':' + result.category;
    if (!remember(list, set, key, MAX_EXPANDED)) return;
    const payload = {
      category: result.category,
      unitId: result.unitId,
      reason: result.reason,
      unitTypename: result.unitTypename || null,
      moduleName: result.moduleName || null,
      evidence: result.evidence || null
    };
    post(type, payload);
    attachReport(type, result);
    debugLog(debugEvent, payload);
  }

  function reportBlocked(result) {
    reportCategorized('blocked', 'folded', reportedBlocked, reportedBlockedSet, result);
  }

  function reportAllowed(result) {
    reportCategorized('allowed', 'allowed', reportedAllowed, reportedAllowedSet, result);
  }

  function reportRegular(result) {
    const key = (result.unitTypename || 'none') + ':' + (result.unitId || 'none');
    if (!remember(reportedRegular, reportedRegularSet, key, MAX_REGULAR)) return;
    post('regular', {
      unitId: result.unitId,
      unitTypename: result.unitTypename,
      reason: result.reason,
      evidence: result.evidence,
      moduleName: result.moduleName || null
    });
    attachReport('regular', result);
    debugLog('regular', {
      unitTypename: result.unitTypename,
      unitId: result.unitId,
      reason: result.reason,
      evidence: result.evidence,
      moduleName: result.moduleName || null
    });
  }

  function announceReady(reason) {
    post('ready', {
      reason,
      hooks: window.FBDietComet ? window.FBDietComet.listRegistered() : null,
      comet: window.FBDietComet ? window.FBDietComet.getStats() : null,
      relayReady: window.FBDietRelay ? window.FBDietRelay.isReady() : false,
      settings
    });
  }

  function handleMessage(event) {
    try {
      if (event.source !== window) return;
      const data = event.data;
      if (!data || typeof data !== 'object' || data.source !== SOURCE_CONTENT) return;

      if (data.type === 'ping') {
        announceReady('ping');
        return;
      }

      if (data.type === 'settings') {
        setSettings(data.payload && data.payload.settings);
      }
    } catch (e) {
      recordError(e);
    }
  }

  window.addEventListener('message', handleMessage);

  // Entry point used by the service worker through chrome.scripting.executeScript
  window.__fbDietSetSettings = setSettings;

  // Boot line for the diagnostic log. comet.js loads before this module, so its own boot
  // emission cannot be posted yet; this module is the first one able to persist it
  // (document_start, still ahead of any page script).
  postDiagnostic({
    kind: 'boot',
    detail: {
      pathname: (window.location && window.location.pathname) || null,
      hookActive: window.FBDietComet ? window.FBDietComet.getStats().hookActive === true : false
    }
  });

  // Console helper: window.__fbDietDebug(true) enables bounded diagnostic logs.
  window.__fbDietDebug = (enabled) => {
    if (typeof enabled === 'boolean') debugEnabled = enabled;
    return {
    debugEnabled,
    settings,
    comet: window.FBDietComet ? window.FBDietComet.getStats() : null,
    cometErrors: window.FBDietComet ? window.FBDietComet.getErrors() : null,
    registered: window.FBDietComet ? window.FBDietComet.listRegistered() : null,
    moduleHealth: (window.FBDietComet && typeof window.FBDietComet.getModuleHealth === 'function')
      ? window.FBDietComet.getModuleHealth()
      : null,
    relay: {
      ready: window.FBDietRelay ? window.FBDietRelay.isReady() : false,
      sources: window.FBDietRelay ? window.FBDietRelay.getSourceCount() : 0,
      module: window.FBDietRelay ? window.FBDietRelay.RELAY_PROXY_MODULE : null
    },
    counts: {
      blocked: reportedBlocked.length,
      regular: reportedRegular.length,
      expanded: toggled.length
    },
    lastError,
    recent: recentReports.slice(-25)
    };
  };

  // Composition root: hand the Relay store reader to the store classifier. Both are optional
  // so a partially loaded MAIN world (or a unit test) never throws here.
  if (window.FBDietRelayClassify && window.FBDietRelay) {
    window.FBDietRelayClassify.setRelayReader((ids, path, options) => window.FBDietRelay.read(ids, path, options));
  }

  return {
    SOURCE_MAIN,
    SOURCE_CONTENT,
    DEFAULT_SETTINGS,
    getSettings,
    setSettings,
    isSettingsConfirmed,
    isEnabled,
    getFoldMode,
    getUnitVisualState,
    isExpanded,
    isUnitFolded,
    toggle,
    reportBlocked,
    reportAllowed,
    reportRegular,
    postDiagnostic,
    debugLog,
    isDebugEnabled: () => debugEnabled,
    announceReady,
    getRecentReports: () => recentReports.slice(),
    getLastError: () => lastError
  };
})();
