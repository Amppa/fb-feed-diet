/**
 * FB Diet - Content Script (ISOLATED world)
 * Pure bridge: reads settings, batches counts and owns the diagnostic log and relays
 * settings to the MAIN world, which performs all classification and folding.
 */

(() => {
  const DEFAULTS = globalThis.FB_DIET_DEFAULTS || {};
  const DEFAULT_SETTINGS = DEFAULTS.SETTINGS || {};
  const DEFAULT_COUNTS = DEFAULTS.COUNTS || {};

  // Runtime configuration state
  let currentSettings = Object.assign({}, DEFAULT_SETTINGS);

  // MAIN world bridge protocol (see src/inject/bridge.js)
  const MAIN_SOURCE = 'fb-diet/main';
  const CONTENT_SOURCE = 'fb-diet/content';

  // Ring buffer of reports from the MAIN world bridge (diagnostics)
  const mainReports = [];
  const MAX_MAIN_REPORTS = 200;
  const MAX_MAIN_REPORT_LOGS = 30;

  // Persistent diagnostic log (chrome.storage.local key "fbDietLog"). It survives SPA
  // navigation and page reloads, so a misclassification seen while casually scrolling
  // can still be diagnosed afterwards. Writes are batched: the buffer is flushed every
  // LOG_FLUSH_DELAY_MS with a read-merge-write, capped at MAX_PERSISTED_LOGS entries.
  const LOG_KEY = 'fbDietLog';
  const MAX_PERSISTED_LOGS = 300;
  const LOG_FLUSH_DELAY_MS = 10000;
  const diagnosticLog = createDiagnosticLog();

  // Buffer for throttled stats updates (transferred every 3 seconds)
  const statistics = createStatisticsBuffer();
  let isShutDown = false;
  let suspended = false;

  // Builds a zeroed counts object (used for the buffer and storage fallbacks)
  function createEmptyCounts() {
    return Object.assign({}, DEFAULT_COUNTS, { date: DEFAULTS.getTodayDateString() });
  }

  // Unit ids are opaque base64 blobs; show a short fingerprint instead.
  function shortUnitId(id) {
    return typeof DEFAULTS.shortUnitId === 'function'
      ? DEFAULTS.shortUnitId(id, '')
      : (id ? (id.length > 10 ? '…' + id.slice(-10) : id) : '');
  }

  // Diagnostic logs are intentionally silent unless fb_diet_debug=1 is on.
  function isDebugUrl() {
    return typeof DEFAULTS.isDebugUrl === 'function'
      ? DEFAULTS.isDebugUrl(window.location.search)
      : /[?&]fb_diet_debug=1(?:&|$)/.test(window.location.search);
  }

  /**
   * Helper to check if the extension context is still valid.
   * After the extension is reloaded/updated, chrome.* APIs are torn down on already-open
   * tabs, so chrome.storage becomes undefined and any call would throw.
   * Returns false once we have shut down, so no further work is attempted.
   */
  function isExtensionValid() {
    try {
      if (isShutDown) return false;
      return typeof chrome !== 'undefined' && Boolean(chrome.runtime?.id) && Boolean(chrome.storage?.local);
    } catch (e) {
      return false;
    }
  }

  /**
   * Stops all background work once the extension context is gone (e.g. the extension was
   * reloaded while this tab stayed open). Keeps the orphaned script completely silent
   * instead of throwing "Cannot read properties of undefined (reading 'local')" every 3s.
   */
  let themeObserver = null;
  let themeMediaQuery = null;

  function shutdown() {
    if (isShutDown) return;
    isShutDown = true;
    suspended = false;
    stopThemeSync();

    diagnosticLog.clear();
    statistics.clear();
  }

  /**
   * Safe wrapper around chrome.storage.local.get.
   * Returns null (and shuts the script down) when the extension context is invalidated.
   */
  async function safeStorageGet(keys) {
    if (!isExtensionValid()) {
      shutdown();
      return null;
    }

    try {
      const data = await chrome.storage.local.get(keys);
      if (!isExtensionValid()) {
        shutdown();
        return null;
      }
      return data || null;
    } catch (e) {
      // Only tear down when the context is really gone; transient errors are recoverable.
      if (!isExtensionValid()) shutdown();
      return null;
    }
  }

  /**
   * Safe wrapper around chrome.storage.local.set.
   * Resolves to false (and shuts the script down) when the extension context is invalidated.
   */
  async function safeStorageSet(values) {
    if (!isExtensionValid()) {
      shutdown();
      return false;
    }

    try {
      await chrome.storage.local.set(values);
      return true;
    } catch (e) {
      if (!isExtensionValid()) shutdown();
      return false;
    }
  }

  /* ------------------------------------------------------------------ *
   * MAIN world bridge
   *
   * The MAIN world scripts (src/inject/*) classify feed units from Relay data and report
   * here. This isolated world relays settings and batches counts for the worker,
   * which also means the MAIN world can never hit "extension context invalidated".
   * ------------------------------------------------------------------ */

  // True once the MAIN world confirmed ready: suppresses redundant pings and handshake loops.
  let handshakeDone = false;
  let settingsLoaded = false;
  let settingsRevision = 0;

  /**
   * Forwards the active settings payload to the MAIN world without triggering a handshake roundtrip.
   */
  function sendSettingsToMain() {
    if (!settingsLoaded || isShutDown) return;
    try {
      window.postMessage(
        { source: CONTENT_SOURCE, type: 'settings', payload: { settings: currentSettings } },
        '*'
      );
    } catch (e) {
      // postMessage should never fail, but never let it break the content script
    }
  }

  /**
   * Sends the current settings to the MAIN world and asks for a handshake. The MAIN world
   * may not be listening yet, which is why it answers a ping. Redundant pings are stopped
   * once the handshake completes.
   */
  function announceToMain() {
    sendSettingsToMain();
    if (!handshakeDone) {
      try {
        window.postMessage({ source: CONTENT_SOURCE, type: 'ping' }, '*');
      } catch (e) {
        // postMessage should never fail, but never let it break the content script
      }
    }
  }

  function storeMainReport(type, payload) {
    mainReports.push({ type, at: Date.now(), ...payload });
    while (mainReports.length > MAX_MAIN_REPORTS) mainReports.shift();

    diagnosticLog.push(type, payload);

    if (mainReports.length <= MAX_MAIN_REPORT_LOGS && isDebugUrl()) {
      if (type === 'regular' && payload.reason === 'no-match' && payload.unitTypename === 'Story') {
        console.debug('[FB Diet] Normal/unclassified feed story:', shortUnitId(payload.unitId));
      } else {
        console.info(
          '[FB Diet]',
          type,
          payload.unitTypename || '-',
          payload.category || '-',
          payload.reason || '',
          payload.moduleName || '-',
          shortUnitId(payload.unitId)
        );
      }
    }
  }

  /**
   * MAIN-world diagnostic event (comet.js lifecycle / crash context). Persisted for
   * post-mortem analysis only: never enters mainReports, never touches the counters.
   */
  function storeDiagnostic(payload) {
    diagnosticLog.push('diag' + (payload.kind ? '-' + payload.kind : ''), {
      moduleName: payload.moduleName || null,
      reason: payload.reason || null,
      detail: payload.detail !== undefined ? payload.detail : null
    });
  }

  /**
   * Normalized single entry for the persistent diagnostic log. The full unitId is
   * shortened: the raw base64 blob is unreadable in a log table and bloats storage.
   * `detail` is the free-form context of MAIN-world 'diag' events (stack, call shape).
   */
  function createDiagnosticLog() {
    let logBuffer = [];
    let logFlushTimer = null;
    function toLogEntry(type, payload) {
      return {
        at: Date.now(),
        type,
        category: payload.category || null,
        reason: payload.reason || null,
        unitTypename: payload.unitTypename || null,
        unitId: shortUnitId(payload.unitId) || null,
        moduleName: payload.moduleName || null,
        evidence: payload.evidence || null,
        detail: payload.detail !== undefined ? payload.detail : null,
        page: window.location && window.location.pathname ? window.location.pathname : null
      };
    }

    function pushPersistedLog(type, payload) {
      if (isShutDown) return;
      logBuffer.push(toLogEntry(type, payload));
      if (logBuffer.length > MAX_PERSISTED_LOGS) logBuffer.splice(0, logBuffer.length - MAX_PERSISTED_LOGS);
      scheduleLogFlush();
    }

    function scheduleLogFlush() {
      if (logFlushTimer || isShutDown) return;
      if (!isExtensionValid()) return;
      logFlushTimer = setTimeout(flushPersistedLog, LOG_FLUSH_DELAY_MS);
    }

    /** Read-merge-write so concurrent tabs converge on one capped ring buffer. */
    async function flushPersistedLog() {
      logFlushTimer = null;
      if (isShutDown || suspended || logBuffer.length === 0) return;
      if (!isExtensionValid()) {
        shutdown();
        return;
      }

      const pending = logBuffer.splice(0, logBuffer.length);
      const data = await safeStorageGet(LOG_KEY);
      if (!data || isShutDown || suspended) return;

      const existing = Array.isArray(data[LOG_KEY]) ? data[LOG_KEY] : [];
      const merged = existing.concat(pending);
      if (merged.length > MAX_PERSISTED_LOGS) merged.splice(0, merged.length - MAX_PERSISTED_LOGS);

      await safeStorageSet({ [LOG_KEY]: merged });
    }

    function flushPendingLogNow() {
      if (isShutDown || suspended || logBuffer.length === 0) return;
      if (logFlushTimer) {
        clearTimeout(logFlushTimer);
        logFlushTimer = null;
      }
      flushPersistedLog();
    }

    function pause() {
      if (logFlushTimer) clearTimeout(logFlushTimer);
      logFlushTimer = null;
    }

    return {
      push: pushPersistedLog,
      flush: flushPendingLogNow,
      pause,
      clear() {
        pause();
        logBuffer = [];
      },
      get pending() { return logBuffer.length; }
    };
  }

  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden' && !suspended && !isShutDown) {
        statistics.flush();
        diagnosticLog.flush();
      }
    });
  }

  function handleMainMessage(event) {
    try {
      if (isShutDown || suspended || event.source !== window) return;

      const data = event.data;
      if (!data || typeof data !== 'object' || data.source !== MAIN_SOURCE) return;

      if (data.type === 'ready' || data.type === 'hello') {
        if (!handshakeDone) {
          handshakeDone = true;
          sendSettingsToMain();
        }
        return;
      }

      // A delayed worker injection can land after the isolated world's newer snapshot.
      // Verify disagreements against storage, never accept settings from the page.
      if (data.type === 'settings-applied') {
        const applied = data.payload?.settings;
        if (settingsLoaded && applied && Object.keys(DEFAULT_SETTINGS).some(key => applied[key] !== currentSettings[key])) {
          refreshSettings();
        }
        return;
      }

      if (data.type === 'diag') {
        const payload = data.payload || {};
        storeDiagnostic(payload);
        if (payload.kind === 'stand-down') {
          try {
            chrome.runtime.sendMessage({ type: 'MODULE_STAND_DOWN', moduleName: payload.moduleName }).catch(() => {});
          } catch (e) {}
        }
        return;
      }

      if (data.type === 'blocked') {
        const category = data.payload && data.payload.category;
        if (category) statistics.record(category, true);
        storeMainReport(data.type, data.payload || {});
        return;
      }

      if (data.type === 'allowed') {
        const category = data.payload && data.payload.category;
        if (category) statistics.record(category, false);
        storeMainReport(data.type, data.payload || {});
        return;
      }

      if (data.type === 'regular') {
        statistics.record('regular', false);
        storeMainReport(data.type, data.payload || {});
      }
    } catch (e) {
      // A malformed message must never break the content script
    }
  }

  window.addEventListener('message', handleMainMessage);

  /**
   * Theme detection and synchronization:
   * Detects whether Facebook is natively in dark or light mode, and stores it in
   * chrome.storage.local (key 'detectedFbTheme') so extension pages (Popup, Options)
   * can adapt automatically.
   */
  let lastDetectedTheme = null;

  function detectAndSyncFbTheme() {
    if (suspended || typeof document === 'undefined') return;
    if (!isExtensionValid()) return shutdown();
    const docEl = document.documentElement;
    const isDark = docEl?.classList?.contains('__fb-dark-mode')
      ? true
      : docEl?.classList?.contains('__fb-light-mode')
        ? false
        : Boolean(typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
    const detectedTheme = isDark ? 'dark' : 'light';
    if (detectedTheme === lastDetectedTheme) return;
    lastDetectedTheme = detectedTheme;
    safeStorageSet({ detectedFbTheme: detectedTheme });
  }

  /**
   * Applies the user's explicit theme preference ('light' / 'dark') to in-page folding UI.
   * In 'auto' mode, the attribute is removed so styles blend naturally with Facebook.
   */
  function applyExtensionThemeOnPage(themeMode) {
    if (typeof document === 'undefined' || !document.documentElement || typeof document.documentElement.setAttribute !== 'function') return;
    if (themeMode === 'light') {
      document.documentElement.setAttribute('data-fb-diet-theme', 'light');
    } else if (themeMode === 'dark') {
      document.documentElement.setAttribute('data-fb-diet-theme', 'dark');
    } else {
      document.documentElement.removeAttribute('data-fb-diet-theme');
    }
  }

  function stopThemeSync() {
    themeObserver?.disconnect();
    themeMediaQuery?.removeEventListener?.('change', detectAndSyncFbTheme);
    themeObserver = null;
    themeMediaQuery = null;
  }

  function startThemeSync() {
    if (typeof document !== 'undefined' && document.documentElement && typeof MutationObserver !== 'undefined') {
      try {
        themeObserver = new MutationObserver(detectAndSyncFbTheme);
        themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
      } catch (e) {}
    }
    if (window.matchMedia) {
      try {
        themeMediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
        themeMediaQuery.addEventListener?.('change', detectAndSyncFbTheme);
      } catch (e) {}
    }
    detectAndSyncFbTheme();
  }

  async function refreshSettings() {
    const revision = ++settingsRevision;
    const data = await safeStorageGet('settings');
    if (!data || isShutDown || revision !== settingsRevision) return;
    applyUpdatedSettings(data.settings);
  }

  function applyUpdatedSettings(newSettings) {
    settingsRevision += 1;
    currentSettings = { ...DEFAULT_SETTINGS, ...newSettings };
    settingsLoaded = true;
    applyExtensionThemeOnPage(currentSettings.themeMode);
    announceToMain();
  }

  // Listen for real-time toggle changes from Popup or Options
  function registerStorageListener() {
    if (!isExtensionValid() || !chrome.storage?.onChanged) return;

    try {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (!isExtensionValid()) {
          shutdown();
          return;
        }

        if (!suspended && area === 'local' && changes.settings) {
          applyUpdatedSettings(changes.settings.newValue);
        }
      });
    } catch (e) {
      // Extension context invalidated while registering the listener
    }
  }

  function handlePageHide(event) {
    if (isShutDown) return;
    statistics.flush();
    if (!event.persisted || !isExtensionValid()) return shutdown();
    if (suspended) return;
    suspended = true;
    settingsLoaded = false;
    settingsRevision += 1;
    stopThemeSync();
    diagnosticLog.pause();
  }

  function handlePageShow(event) {
    if (!event.persisted || !suspended || isShutDown) return;
    if (!isExtensionValid()) return shutdown();
    suspended = false;
    startThemeSync();
    refreshSettings();
    diagnosticLog.flush();
  }

  registerStorageListener();
  startThemeSync();
  refreshSettings();
  window.addEventListener('pagehide', handlePageHide);
  window.addEventListener('pageshow', handlePageShow);

  // Debug helpers (isolated world): pick the content script context in DevTools to use them
  window.__fbDietStatus = () => ({
    handshakeDone,
    settings: { ...currentSettings },
    reports: mainReports.slice(-25),
    pendingLogEntries: diagnosticLog.pending
  });
  window.__fbDietReports = () => mainReports.slice();

  // Persistent diagnostic log helpers (content script context in DevTools):
  //   __fbDietDumpLog()   -> prints & returns the last MAX_PERSISTED_LOGS classification events
  //   __fbDietClearLog()  -> wipes the persisted log
  window.__fbDietDumpLog = async () => {
    const data = await safeStorageGet(LOG_KEY);
    const entries = (data && data[LOG_KEY]) || [];
    console.info('[FB Diet] persisted log (' + entries.length + ' entries):', entries);
    return entries;
  };
  window.__fbDietClearLog = async () => {
    diagnosticLog.clear();
    return safeStorageSet({ [LOG_KEY]: [] });
  };

  // The worker splits batches at midnight or a reset without receiving unit IDs.
  function createStatisticsBuffer() {
    let events = [];
    let timer = null;

    function clear() {
      if (timer) clearTimeout(timer);
      timer = null;
      events = [];
    }

    async function flush() {
      if (!events.length) return;
      if (!isExtensionValid()) return shutdown();
      const pending = events;
      clear();
      try {
        // A lost acknowledgement may follow a successful write. Never replay it.
        await chrome.runtime.sendMessage({ type: 'ADD_COUNTS', events: pending });
      } catch (e) {
        if (!isExtensionValid()) shutdown();
      }
    }

    function record(category, filtered) {
      if (!isExtensionValid()) return shutdown();
      if (typeof category !== 'string') return;
      const group = DEFAULTS.GROUP_BY_CATEGORY?.[category] || category;
      if (!DEFAULTS.isCounterGroup(group)) return;
      events.push({ at: Date.now(), group, filtered });
      if (events.length >= DEFAULTS.COUNT_BATCH_LIMIT) flush();
      else if (!timer) timer = setTimeout(flush, 3000);
    }

    function snapshot() {
      const counts = createEmptyCounts();
      for (const event of events) {
        counts.total += 1;
        counts[event.group] += 1;
        if (event.filtered) counts.filtered += 1;
      }
      return counts;
    }

    return { record, flush, clear, snapshot };
  }

  window.__fbDietDebug = () => {
    const info = {
      dietMode: currentSettings.dietMode || DEFAULT_SETTINGS.dietMode,
      enabled: currentSettings.enabled !== false,
      isShutDown,
      suspended,
      recentMainReports: mainReports.slice(-10),
      countBuffer: statistics.snapshot()
    };
    console.log('[FB Diet Diagnostics]', info);
    return info;
  };
})();
