/**
 * FB Diet - mounted-DOM surface module: tray vocabulary + reels/stories/group decision.
 * DOM-only pipeline only; `relay` decides these from the store. // per STRATEGY.md §3.2
 */
window.FBDietDOMSurface = (() => {
  'use strict';

  const defaults = window.FB_DIET_DEFAULTS || globalThis.FB_DIET_DEFAULTS || {};
  const keywords = defaults.KEYWORDS || {};

  function wordList(name) {
    return Array.isArray(keywords[name]) ? keywords[name].map((word) => String(word).toLowerCase()) : [];
  }

  const REELS_WORDS = wordList('REELS');
  const STORIES_WORDS = wordList('STORIES');
  const CONTENT_SURFACE_WORDS = REELS_WORDS.concat(STORIES_WORDS);

  /** Exact-match surface label (never substring). // per STRATEGY.md §3.2 */
  function matchSurfaceWord(value, words) {
    const text = (value || '').trim().toLowerCase();
    if (!text) return false;
    return words.indexOf(text) !== -1;
  }

  function isReelsSurfaceLabel(value) {
    return matchSurfaceWord(value, REELS_WORDS);
  }

  function isStoriesSurfaceLabel(value) {
    return matchSurfaceWord(value, STORIES_WORDS);
  }

  function isContentSurfaceLabel(value) {
    return matchSurfaceWord(value, CONTENT_SURFACE_WORDS);
  }

  /** True when the marker is the unit's own surface, not content it displays. */
  function isTraySurfaceMarker(el, container) {
    if (!el) return false;
    if (el === container) return true;
    let cur = el.parentElement;
    while (cur && cur !== container) {
      if (cur.getAttribute && cur.getAttribute('role') === 'article') return false;
      const preview = cur.getAttribute && cur.getAttribute('data-ad-preview');
      // 'message' is the post body itself; the other two are the reshare/attachment wrappers. Any of
      // them means the marker is inside content the unit merely displays.
      if (preview === 'message' || preview === 'message_container' || preview === 'attachment') return false;
      cur = cur.parentElement;
    }
    return true;
  }

  /** True when `el` is on the unit's own surface (outside own UI and nested content). */
  function isOwnSurface(el, container) {
    return !isInsideOwnUi(el, container) && isTraySurfaceMarker(el, container);
  }

  // Story/Post archetype markers: a unit with a post message or post-level engagement bar
  // (like/comment/share) is a Post, never a horizontal collection tray.
  const POST_ARCHETYPE_SELECTOR = [
    '[data-ad-rendering-role="story_message"]',
    '[data-ad-rendering-role="like_button"]',
    '[data-ad-rendering-role="comment_button"]',
    '[data-ad-rendering-role="share_button"]',
    '[data-ad-preview="message"]',
    '[data-ad-comet-preview="message"]'
  ].join(', ');

  /** True when the container carries own-surface Story/Post chrome (never a tray unit). */
  function isStoryPostUnit(container) {
    if (!container || typeof container.querySelectorAll !== 'function') return false;
    try {
      const nodes = container.querySelectorAll(POST_ARCHETYPE_SELECTOR);
      for (let i = 0; i < nodes.length; i += 1) {
        if (isOwnSurface(nodes[i], container)) return true;
      }
    } catch (e) {}
    return false;
  }

  /** True when `el` is nested inside an anchor link (e.g. a single-reel player overlay). */
  function isInsideLink(el, container) {
    let cur = el && el.parentElement;
    while (cur && cur !== container) {
      if (String(cur.tagName || '').toUpperCase() === 'A') return true;
      cur = cur.parentElement;
    }
    return false;
  }

  /** First populated own-surface hscroll tile, skipping empty placeholders and link overlays. */
  function findHscrollTile(container) {
    const nodes = container.querySelectorAll('[data-type="hscroll-child"]');
    for (let i = 0; i < nodes.length; i += 1) {
      const el = nodes[i];
      if (!isOwnSurface(el, container)) continue;
      if (isInsideLink(el, container)) continue;
      const hasChildren = Boolean(el.children && el.children.length > 0);
      const hasText = Boolean((el.textContent || '').trim());
      if (!hasChildren && !hasText) continue;
      return el;
    }
    return null;
  }

  /** Tray shape (structure beats text). Ring=1 link, tray=row; threshold 3. // per STRATEGY.md §3.2 */
  function isHorizontalTray(container) {
    if (isStoryPostUnit(container)) return null;
    const structural = findStructuralTray(container, true);
    if (structural) return structural.kind;
    try {
      const hrefs = distinctSurfaceHrefs(container, STORIES_LINK_SELECTOR);
      if (hrefs.size >= MIN_STORY_TRAY_LINKS) return 'stories_link';
      return null;
    } catch (e) {
      return null;
    }
  }

  /** Veto tray: groups_carousel needs group wording too. // per STRATEGY.md §3.2 */
  function trayVetoFor(container) {
    const kind = isHorizontalTray(container);
    if (kind !== 'groups_carousel') return kind;
    const labels = readSurfaceLabels(container);
    const groupLabel = labels.group || matchGroupWord(readTrayRegionName(container));
    return groupLabel ? kind : null;
  }

  /** Structural tray marker on the unit's own surface, or null. */
  function findStructuralTray(container, skipPostCheck) {
    if (!skipPostCheck && isStoryPostUnit(container)) return null;
    try {
      const hscroll = findHscrollTile(container);
      if (hscroll) {
        return { el: hscroll, kind: 'hscroll_child', groupLinks: 0 };
      }
      // The region is held to the same "own surface" test as the marker, for the same reason: a post
      // quoting a story, or a comment under a story region, contains these at depth and is still
      // just a post.
      const region = container.querySelector('[role="region"]');
      if (region && isOwnSurface(region, container)) {
        const label = (region.getAttribute('aria-label') || '').toLowerCase();
        if (CONTENT_SURFACE_WORDS.some((word) => label.indexOf(word) !== -1)) {
          return { el: region, kind: 'tray_region', groupLinks: 0 };
        }
      }
      const groupLinks = countGroupCarouselLinks(container);
      if (groupLinks >= MIN_GROUP_TRAY_LINKS) return { el: container, kind: 'groups_carousel', groupLinks };
      if (groupLinks >= MIN_STRUCTURAL_GROUP_TRAY_LINKS && (hasGroupListStructure(container) || hasCarouselArrowControls(container))) {
        return { el: container, kind: 'groups_carousel', groupLinks };
      }
      return null;
    } catch (e) {
      return null;
    }
  }

  /** Distinct hrefs on the unit's own surface, own UI excluded. */
  function distinctSurfaceHrefs(container, selector) {
    const hrefs = new Set();
    try {
      const nodes = container.querySelectorAll(selector);
      for (let i = 0; i < nodes.length; i += 1) {
        const el = nodes[i];
        // The own-surface guard, same as everywhere else in this module: links inside a message
        // body or a quoted post are content the unit displays, not the unit's own shape.
        if (!isOwnSurface(el, container)) continue;
        const href = el.getAttribute('href') || '';
        if (href) hrefs.add(href);
      }
    } catch (e) {
      return hrefs;
    }
    return hrefs;
  }

  /** Group carousel: distinct group IDs on own surface. */
  function countGroupCarouselLinks(container) {
    // The threshold is spent on cards only — see `NON_PROFILE_GROUP_IDS` for the chrome
    // routes excluded, and `extractGroupProfileId` strips tracking queries and post/user subpaths.
    const groupIds = new Set();
    distinctSurfaceHrefs(container, GROUP_PROFILE_LINK_SELECTOR).forEach((href) => {
      const id = extractGroupProfileId(href);
      if (id) groupIds.add(id);
    });
    return groupIds.size;
  }

  /** Structural group carousel check: a ul>li card list holding >=2 distinct group IDs. */
  function hasGroupListStructure(container) {
    try {
      const lists = container.querySelectorAll('ul');
      for (let i = 0; i < lists.length; i += 1) {
        const ul = lists[i];
        if (!isOwnSurface(ul, container)) continue;
        const items = ul.querySelectorAll('li');
        const listGroupIds = new Set();
        let itemCnt = 0;
        for (let j = 0; j < items.length; j += 1) {
          const li = items[j];
          if (!isOwnSurface(li, container)) continue;
          const links = li.querySelectorAll(GROUP_PROFILE_LINK_SELECTOR);
          let hasGroupLink = false;
          for (let k = 0; k < links.length; k += 1) {
            const link = links[k];
            if (!isOwnSurface(link, container)) continue;
            const id = extractGroupProfileId(link.getAttribute && link.getAttribute('href'));
            if (id) {
              listGroupIds.add(id);
              hasGroupLink = true;
            }
          }
          if (hasGroupLink) itemCnt += 1;
        }
        if (itemCnt >= MIN_STRUCTURAL_GROUP_TRAY_LINKS && listGroupIds.size >= MIN_STRUCTURAL_GROUP_TRAY_LINKS) {
          return true;
        }
      }
    } catch (e) {}
    return false;
  }

  /** Structural carousel check: left/right arrow navigation buttons on own surface. */
  function hasCarouselArrowControls(container) {
    try {
      const controls = container.querySelectorAll('[role="button"], button');
      for (let i = 0; i < controls.length; i += 1) {
        const btn = controls[i];
        if (!isOwnSurface(btn, container)) continue;
        const aria = (btn.getAttribute && btn.getAttribute('aria-label')) || '';
        if (CAROUSEL_ARROW_RE.test(aria)) return true;
      }
    } catch (e) {}
    return false;
  }

  function isInsideNestedReshare(el, root) {
    if (!el || !root || el === root) return false;
    let cur = el.parentElement;
    while (cur && cur !== root) {
      if (cur.getAttribute && cur.getAttribute('role') === 'article' && cur !== root) {
        return true;
      }
      const preview = cur.getAttribute && cur.getAttribute('data-ad-preview');
      if (preview === 'message_container' || preview === 'attachment') {
        return true;
      }
      cur = cur.parentElement;
    }
    return false;
  }

  /* Positive surface classification. // per STRATEGY.md §3.2 */

  // `story_fbid=` excluded: it also marks ordinary photo permalinks.
  const REELS_LINK_SELECTOR = 'a[href*="/reels/"], a[href*="/reel/"]';
  const STORIES_LINK_SELECTOR = 'a[href*="/stories/"]';
  const GROUP_PROFILE_LINK_SELECTOR = 'a[href*="/groups/"]';
  const MIN_GROUP_TRAY_LINKS = 3;
  const MIN_STRUCTURAL_GROUP_TRAY_LINKS = 2;
  const MIN_STORY_TRAY_LINKS = 3;
  const CAROUSEL_ARROW_RE = /(向左箭頭|向右箭頭|left arrow|right arrow|previous|next|scroll left|scroll right)/i;
  // Chrome routes under /groups/ are not group cards; threshold spent on cards only.
  const NON_PROFILE_GROUP_IDS = new Set(['discover', 'feed', 'joins', 'create']);

  function extractGroupProfileId(href) {
    const value = String(href || '').trim();
    if (!value) return null;
    const path = value.replace(/^https?:\/\/[^/]+/i, '').split(/[?#]/)[0];
    const match = path.match(/^\/groups\/([^/]+)\/?$/i);
    if (!match) return null;
    const id = match[1].toLowerCase();
    if (NON_PROFILE_GROUP_IDS.has(id)) return null;
    return id;
  }

  const LABEL_SELECTOR = 'h2, h3, h4, h5, [role="heading"], div[role="button"], button, a[role="link"], span[role="button"]';

  const OWN_UI_CLASS_PREFIX = 'fb-diet-';

  const GROUP_WORDS = wordList('SUGGESTED_GROUP');

  /** True when the node is inside extension-rendered UI (container excluded). */
  function isInsideOwnUi(el, container) {
    let cur = el;
    while (cur && cur !== container) {
      if (hasClassPrefix(cur)) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  function hasClassPrefix(el) {
    const cls = (el && (el.className || (el.getAttribute && el.getAttribute('class')))) || '';
    return typeof cls === 'string' && cls.indexOf(OWN_UI_CLASS_PREFIX) !== -1;
  }

  /** Group wording is a phrase: substring rule. */
  function matchGroupWord(text) {
    const value = (text || '').trim().toLowerCase();
    if (!value) return null;
    for (const word of GROUP_WORDS) {
      if (value.indexOf(word) !== -1) return word;
    }
    return null;
  }

  /** Count links on the unit's own surface only. */
  function countSurfaceLinks(container, selector) {
    const out = { count: 0, distinct: 0, sample: null };
    const seenHrefs = [];
    const nodes = container.querySelectorAll(selector);
    for (let i = 0; i < nodes.length; i += 1) {
      const el = nodes[i];
      if (!isOwnSurface(el, container)) continue;
      out.count += 1;
      const href = (el.getAttribute && el.getAttribute('href')) || '';
      if (href && seenHrefs.indexOf(href) === -1) {
        seenHrefs.push(href);
        out.distinct += 1;
      }
      if (!out.sample) out.sample = href;
    }
    return out;
  }

  function readSurfaceLabels(container) {
    const out = { reels: null, stories: null, group: null };
    const nodes = container.querySelectorAll(LABEL_SELECTOR);
    for (let i = 0; i < nodes.length; i += 1) {
      const el = nodes[i];
      if (!isOwnSurface(el, container)) continue;
      const text = (el.textContent || '').trim();
      const aria = ((el.getAttribute && el.getAttribute('aria-label')) || '').trim();
      if (!out.reels && (isReelsSurfaceLabel(text) || isReelsSurfaceLabel(aria))) out.reels = aria || text;
      if (!out.stories && (isStoriesSurfaceLabel(text) || isStoriesSurfaceLabel(aria))) out.stories = aria || text;
      if (!out.group) out.group = matchGroupWord(aria) || matchGroupWord(text);
      if (out.reels && out.stories && out.group) break;
    }
    return out;
  }

  /** Tray region's own accessible name. */
  function readTrayRegionName(container) {
    const region = container.querySelector('[role="region"]');
    if (!region || !isOwnSurface(region, container)) return '';
    return (region.getAttribute('aria-label') || '').trim();
  }

  /** Read surface evidence; `declined` names the no-decision reason. */
  function readSurface(container) {
    const read = {
      tray: null,
      labels: { reels: null, stories: null, group: null },
      links: { reels: 0, stories: 0, groups: 0 },
      samples: { reelsHref: null, storiesHref: null, regionName: null },
      category: null,
      reason: null,
      evidence: null,
      declined: null
    };
    if (!container || typeof container.querySelectorAll !== 'function') {
      read.declined = 'no_container';
      return read;
    }

    const trayMarker = findStructuralTray(container);
    const tray = trayMarker ? trayMarker.kind : null;
    const regionName = readTrayRegionName(container);
    const labels = readSurfaceLabels(container);
    const reelsLinks = countSurfaceLinks(container, REELS_LINK_SELECTOR);
    // Behind the tray gate only: a lone ring is not a tray row.
    const storiesLinks = tray
      ? countSurfaceLinks(container, STORIES_LINK_SELECTOR)
      : { count: 0, distinct: 0, sample: null };

    const groupLabel = labels.group || matchGroupWord(regionName);

    read.tray = tray;
    read.labels = { reels: labels.reels, stories: labels.stories, group: groupLabel };
    read.links = { reels: reelsLinks.count, stories: storiesLinks.count, groups: trayMarker ? trayMarker.groupLinks : 0 };
    read.samples = { reelsHref: reelsLinks.sample, storiesHref: storiesLinks.sample, regionName: regionName };

    const reelsEvidence = Boolean(labels.reels) || reelsLinks.count > 0;
    const storiesEvidence = Boolean(labels.stories) || storiesLinks.distinct >= 2;
    const groupEvidence = Boolean(groupLabel);
    const matches = (reelsEvidence ? 1 : 0) + (storiesEvidence ? 1 : 0) + (groupEvidence ? 1 : 0);

    // Unknown-tray fallback (Decision #61): a structural tray on the unit's own
    // surface that no surface claimed folds as suggestedGroup — provided the
    // tray routes somewhere (≥1 own-surface link of any kind). A tray with no
    // routing at all is more likely chrome or content than a recommendation
    // rail, so it still declines; the probe-UI-only and content-only guards
    // below stay green on exactly this distinction. Ambiguity still declines —
    // guessing between two named surfaces is not the same as naming none —
    // and a unit with no tray at all still declines as before.
    if (matches !== 1) {
      if (matches === 0 && tray && countSurfaceLinks(container, 'a[href]').count > 0) {
        read.category = 'suggestedGroup';
        read.reason = 'dom:unknown_tray';
        read.evidence = tray;
        return read;
      }
      read.declined = matches === 0 ? 'no_surface_evidence' : 'ambiguous_surface';
      return read;
    }

    if (groupEvidence) {
      // Only the tray form is decided.
      if (!tray) {
        read.declined = 'group_without_tray';
        return read;
      }
      read.category = 'suggestedGroup';
      read.reason = 'dom:group_tray';
      read.evidence = groupLabel;
      return read;
    }

    const isReels = reelsEvidence;
    const label = isReels ? labels.reels : labels.stories;
    const links = isReels ? reelsLinks.count : storiesLinks.count;
    const category = isReels ? 'reels' : 'stories';

    if (tray) {
      // Label + 1 link decides; link-only needs a distinct pair.
      if (label) {
        read.category = category;
        read.reason = 'dom:' + category + '_tray_label';
        read.evidence = label;
        return read;
      }
      const distinct = isReels ? reelsLinks.distinct : storiesLinks.distinct;
      if (distinct >= 2) {
        read.category = category;
        read.reason = 'dom:' + category + '_tray_link';
        read.evidence = distinct + ' link(s)';
        return read;
      }
      // A lone link in a tray is still a tray (Decision #61): the pair rule
      // above names reels/stories, it no longer decides whether to fold.
      read.category = 'suggestedGroup';
      read.reason = 'dom:unknown_tray';
      read.evidence = tray;
      return read;
    }

    // Outside a tray only label+link together decides.
    if (label && links > 0) {
      read.category = category;
      read.reason = 'dom:' + category + '_pill_link';
      read.evidence = label;
      return read;
    }
    read.declined = 'standalone_needs_label_and_link';
    return read;
  }

  /** Name the surface, or null. Fail open. */
  function detectSurface(container) {
    try {
      const read = readSurface(container);
      if (!read.category) return null;
      return {
        isSurface: true,
        category: read.category,
        reason: read.reason,
        text: read.evidence,
        debug: {
          tray: read.tray,
          labels: read.labels,
          links: read.links
        }
      };
    } catch (e) {
      // Fail open: a broken scan must never fold a unit.
      return null;
    }
  }

  /** Diagnostic block for hits and declines (same contract as sibling detectors). */
  function explainSurface(container) {
    const base = {
      scanned: false,
      outcome: 'not_scanned',
      outcomeReason: null,
      tray: null,
      labels: null,
      links: null,
      category: null,
      regionName: null,
      sampleHref: null
    };
    if (!container || typeof container.querySelectorAll !== 'function') {
      base.outcomeReason = 'no_container';
      return base;
    }
    base.scanned = true;

    try {
      const read = readSurface(container);
      base.tray = read.tray;
      base.labels = read.labels;
      base.links = read.links;
      base.regionName = truncate(read.samples && read.samples.regionName);
      base.sampleHref = truncate((read.samples && (read.samples.reelsHref || read.samples.storiesHref)) || null);
      base.category = read.category;
      if (read.category) {
        base.outcome = 'detected';
        base.outcomeReason = read.reason;
      } else {
        base.outcome = 'declined';
        base.outcomeReason = read.declined;
      }
      return base;
    } catch (e) {
      base.outcome = 'scan_error';
      base.outcomeReason = String(e && e.message ? e.message : e);
      return base;
    }
  }

  /** Cap names for reports. */
  function truncate(value) {
    const text = typeof value === 'string' ? value : '';
    if (!text) return null;
    return text.length > 40 ? text.slice(0, 40) + '…' : text;
  }

  return {
    isReelsSurfaceLabel,
    isStoriesSurfaceLabel,
    isContentSurfaceLabel,
    isTraySurfaceMarker,
    isStoryPostUnit,
    isHorizontalTray,
    trayVetoFor,
    isInsideNestedReshare,
    detect: detectSurface,
    explain: explainSurface
  };
})();
