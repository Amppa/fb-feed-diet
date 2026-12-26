/**
 * Optional Comet observer. The hook owns interception and retirement decisions.
 * All retained host references are scoped to this instance and used for debug dumps.
 */
window.FBDietCometDiagnostics = function createCometDiagnostics(context) {
  'use strict';
  const { safe, recordError, mirrorFunctionMetadata, currentPathname, diagMode } = context;

  // Diagnostic channel: lifecycle and crash context, forwarded to the persisted log
  // through bridge.postDiagnostic. Pure observation - nothing here gates, counts or
  // swallows; errors keep propagating exactly as they would without it.
  const DIAG_RING_MAX = 50;
  const DIAG_ERROR_MAX_PER_KEY = 5;
  const diagRing = [];
  const diagErrorCounts = new Map();
  // Retained for on-demand dump APIs; memory footprint is strictly bounded to the FEED_UNIT_MODULES registry size (~15 items).
  const sourceComponents = new Map(); // moduleName -> original component, for on-demand source dumps
  const sourceFactories = new Map(); // moduleName -> original definer factory
  const factoryDiagDone = new Set(); // moduleName -> factory event already emitted

  /** Evaluates whether pathname is in fold scope for diagnostics. See Decision #59. */
  function foldScopeFor(pathname) {
    return safe(() => {
      const defaults = window.FB_DIET_DEFAULTS;
      if (!defaults || typeof defaults.isFoldScopeAllowed !== 'function') return null;
      return defaults.isFoldScopeAllowed(pathname);
    }, null);
  }

  /**
   * Retry loops rethrow through React's own error description path, so `reason` is often
   * the secondary error. `error.cause` is where the original failure survives.
   */
  function describeCause(error) {
    return safe(() => {
      const cause = error && error.cause;
      if (!cause) return { message: null, stack: null };
      return {
        message: String(cause.message || cause).slice(0, 200),
        stack: cause.stack ? String(cause.stack).slice(0, 300) : null
      };
    }, { message: null, stack: null });
  }

  /** Calling convention evidence: arg count plus a key sample of each object arg. */
  function describeArgs(args) {
    return safe(() => {
      const shape = [];
      for (let i = 0; i < Math.min(args.length, 3); i += 1) {
        const arg = args[i];
        const entry = { i, type: Array.isArray(arg) ? 'array' : typeof arg };
        if (arg && typeof arg === 'object') entry.keys = Object.keys(arg).slice(0, 8);
        shape.push(entry);
      }
      return { len: args.length, args: shape };
    }, null);
  }

  /** Receiver evidence: `this` shape tells a plain call from a class-instance call. */
  function describeThis(thisArg) {
    return safe(() => {
      if (thisArg === null || thisArg === undefined) return { type: String(thisArg) };
      return {
        type: typeof thisArg,
        ctor: (thisArg.constructor && thisArg.constructor.name) || null,
        own: Object.getOwnPropertyNames(thisArg).slice(0, 6)
      };
    }, null);
  }

  /** Source-component evidence: memo/forwardRef/class shape and hook-bearing markers. */
  function describeComponent(cmp) {
    return safe(() => {
      if (typeof cmp !== 'function') {
        const desc = { type: typeof cmp };
        if (cmp && typeof cmp === 'object') {
          desc.keys = Object.keys(cmp).slice(0, 6);
          if (typeof cmp.$$typeof === 'symbol') desc.$$typeof = String(cmp.$$typeof);
          if (typeof cmp.type === 'function') desc.innerName = cmp.type.name || null;
        }
        return desc;
      }
      const proto = cmp.prototype || {};
      const src = safe(() => String(cmp), '');
      return {
        type: 'function',
        name: cmp.name || null,
        argCount: typeof cmp.length === 'number' ? cmp.length : null,
        memo: Boolean(cmp.__reactMemoized),
        forwardRef: typeof cmp.$$typeof === 'symbol' && cmp.$$typeof === Symbol.for('react.forward_ref'),
        isReactComponent: Boolean(proto.isReactComponent),
        contextType: cmp.contextType !== undefined && cmp.contextType !== null,
        displayName: cmp.displayName || null,
        // Source-level identity: which React generation scheme the component was built with.
        srcLen: src.length,
        srcHead: src.slice(0, 200),
        compilerMemo: src.indexOf('memo_cache_sentinel') !== -1,
        fragile: src.indexOf('fragile') !== -1 || src.indexOf('__frags') !== -1
      };
    }, null);
  }

  /**
   * One diagnostic event. `detail` carries { moduleName?, reason?, detail? }.
   * render-error repeats (React retry loops rethrow the same message dozens of times)
   * are capped per module+message; every other kind is naturally bounded.
   */
  function emitDiag(kind, detail) {
    safe(() => {
      const payload = Object.assign({ kind }, detail);
      if (payload.detail && payload.detail.pathname !== undefined) {
        payload.detail.foldScope = foldScopeFor(payload.detail.pathname);
        payload.detail.diagMode = diagMode;
      }
      if (kind === 'render-error') {
        const key = (payload.moduleName || '') + '|' + (payload.reason || '');
        const seen = (diagErrorCounts.get(key) || 0) + 1;
        diagErrorCounts.set(key, seen);
        if (seen > DIAG_ERROR_MAX_PER_KEY) return;
        if (seen === DIAG_ERROR_MAX_PER_KEY) payload.note = 'further repeats suppressed';
      }
      diagRing.push(payload);
      if (diagRing.length > DIAG_RING_MAX) diagRing.shift();
      const bridge = window.FBDietBridge;
      if (bridge && typeof bridge.postDiagnostic === 'function') {
        bridge.postDiagnostic(payload);
      }
      if (kind === 'render-error' && typeof console !== 'undefined' && typeof console.error === 'function') {
        console.error('[FB Diet][Comet] render-error', payload.moduleName, payload.reason, payload.detail);
      }
    }, null);
  }

  /**
   * Navigation timeline: SPA pathname transitions, so later render/render-error events
   * can be correlated with the route they happened on. Transparent wrapper: the original
   * method still runs with the same receiver and arguments and its result is returned.
   */
  function installNavigationTracking() {
    safe(() => {
      const hist = window.history;
      if (!hist || typeof hist.pushState !== 'function' || typeof hist.replaceState !== 'function') return;
      ['pushState', 'replaceState'].forEach((method) => {
        const original = hist[method];
        if (!original || original.__fbDietNav) return;
        const wrapped = function () {
          const before = currentPathname();
          const result = original.apply(this, arguments);
          const after = currentPathname();
          if (before !== after) {
            emitDiag('nav', { reason: 'history.' + method, detail: { from: before, to: after } });
          }
          return result;
        };
        if (!mirrorFunctionMetadata(wrapped, original)) return;
        try {
          Object.defineProperty(wrapped, '__fbDietNav', { value: true });
        } catch (e) {}
        try {
          hist[method] = wrapped;
        } catch (e) {
          recordError('nav ' + method, e);
        }
      });
      window.addEventListener('popstate', () => {
        emitDiag('nav', { reason: 'popstate', detail: { to: currentPathname() } });
      });
    }, null);
  }

  function describeRender(args, receiver, component) {
    return {
      pathname: currentPathname(),
      args: describeArgs(args),
      thisArg: describeThis(receiver),
      component: describeComponent(component)
    };
  }

  return {
    emitDiag,
    installNavigationTracking,

    trackComponent(name, component) {
      sourceComponents.set(name, component);
    },

    trackFactory(name, factory) {
      sourceFactories.set(name, factory);
    },

    factory(moduleName, factory, declared, received, arityGap) {
      if (factoryDiagDone.has(moduleName)) return;
      factoryDiagDone.add(moduleName);
      emitDiag('factory', {
        moduleName,
        detail: {
          pathname: currentPathname(),
          declared,
          received,
          arityGap,
          srcHead: safe(() => String(factory).slice(0, 200), '')
        }
      });
    },

    render(moduleName, args, receiver, component) {
      emitDiag('render', { moduleName, detail: describeRender(args, receiver, component) });
    },

    sourceError(moduleName, invocation, args, receiver, component, error, info) {
      const cause = describeCause(error);
      emitDiag('render-error', {
        moduleName,
        reason: info.message,
        detail: {
          ...describeRender(args, receiver, component),
          invocation,
          stage: 'source',
          stack: info.stack,
          cause: cause.message,
          causeStack: cause.stack
        }
      });
    },

    getRecentDiag() {
      return diagRing.slice();
    },

    /**
     * Debug helper: the untouched source of a wrapped module's original component, for
     * `copy(FBDietComet.dumpComponentSource('X.react').source)` on a live page. On demand
     * and uncapped-by-design so nothing worth reading is lost; never stored or forwarded.
     */
    dumpComponentSource(moduleName) {
      const cmp = sourceComponents.get(moduleName);
      if (typeof cmp !== 'function') return null;
      return safe(() => {
        const src = String(cmp);
        return {
          moduleName,
          name: cmp.name || null,
          argCount: typeof cmp.length === 'number' ? cmp.length : null,
          ownKeys: Object.getOwnPropertyNames(cmp),
          source: src.slice(0, 60000),
          truncated: src.length > 60000
        };
      }, null);
    },

    /**
     * Debug helper: the definer that produced this module, with its declared arity. Compare
     * `declared` against the `factory` diag's `received` to see whether the loader bound every
     * parameter the module expects.
     */
    dumpFactorySource(moduleName) {
      const factory = sourceFactories.get(moduleName);
      if (typeof factory !== 'function') return null;
      return safe(() => {
        const src = String(factory);
        return {
          moduleName,
          name: factory.name || null,
          declared: typeof factory.length === 'number' ? factory.length : null,
          source: src.slice(0, 60000),
          truncated: src.length > 60000
        };
      }, null);
    }
  };
};
