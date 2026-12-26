'use strict';
/**
 * Tests for src/shared/defaults.js
 * Ensures the Single Source of Truth has the expected schema and settings keys.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { ROOT, MAIN_WORLD_SCRIPTS } = require('./harness');

function run(checker) {
  const code = fs.readFileSync(path.join(ROOT, 'src', 'shared', 'defaults.js'), 'utf8');

  const sandbox = { globalThis: {} };
  sandbox.globalThis.globalThis = sandbox.globalThis;
  vm.createContext(sandbox);

  // First run
  vm.runInContext(code, sandbox);

  const defaults = sandbox.globalThis.FB_DIET_DEFAULTS;
  checker.ok('FB_DIET_DEFAULTS is defined on globalThis', Boolean(defaults));
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
  checker.equals('VERSION matches manifest.json', defaults && defaults.VERSION, manifest.version);

  /* --- the harness MAIN-world loader list must track the manifest --- */
  // tests/harness.js builds its window doubles from MAIN_WORLD_SCRIPTS. The manifest is the
  // contract for what a page loads and in what order, so a suite list that drifts from it would
  // quietly keep testing a load order the extension never ships. Entries may be missing (a suite
  // deliberately loads a subset) but the shared order may not be reordered, and no name may be
  // invented.
  const mainWorldJs = manifest.content_scripts.filter((entry) => entry.world === 'MAIN')[0].js;
  let cursor = 0;
  let orderedByManifest = true;
  MAIN_WORLD_SCRIPTS.forEach((file) => {
    if (orderedByManifest) {
      const at = mainWorldJs.findIndex((declared, i) => i >= cursor && declared === 'src/inject/' + file);
      if (at === -1) orderedByManifest = false;
      else cursor = at + 1;
    }
  });
  checker.ok('the harness MAIN-world list follows the manifest order', orderedByManifest);
  checker.ok('the harness MAIN-world list names nothing the manifest does not declare',
    MAIN_WORLD_SCRIPTS.every((file) => mainWorldJs.indexOf('src/inject/' + file) !== -1));

  /* --- the fold siblings must be declared before the coordinator that assembles them --- */
  // The check above only proves the harness list and the manifest agree on one order; it says
  // nothing about the order *within* the files it does list. The manifest is a one-shot load,
  // so a sibling listed after fold.js would be permanently absent on the page - and every
  // delegation degrades to "do nothing", which folds nothing while still looking healthy to
  // the drift watchdog. Nothing reads these at eval time, so a wrong order cannot throw; it
  // can only silently disable the extension. That is why the order itself is asserted.
  const foldCoordinatorAt = mainWorldJs.indexOf('src/inject/fold.js');
  checker.ok('the manifest declares fold.js', foldCoordinatorAt !== -1);
  ['fold-config.js', 'fold-verdict.js', 'fold-observer.js', 'fold-components.js'].forEach((file) => {
    const at = mainWorldJs.indexOf('src/inject/' + file);
    checker.ok('the manifest loads ' + file + ' before fold.js', at !== -1 && at < foldCoordinatorAt);
  });
  // defaults.js owns the normalizers fold-verdict.js reads; the manifest has always put it
  // first and the verdict module's own fallback says so, but the promise belongs here.
  checker.equals('defaults.js is still the first MAIN-world script', mainWorldJs[0], 'src/shared/defaults.js');

  const settings = defaults && defaults.SETTINGS;
  checker.ok('SETTINGS object exists', Boolean(settings));
  checker.equals('settings.enabled is true', settings && settings.enabled, true);
  checker.equals('settings.dietMode is relay', settings && settings.dietMode, 'relay');

  /* --- detection mode normalisation: retired stored values must keep their meaning --- */
  const norm = defaults && defaults.normalizeDetectionMode;
  checker.ok('normalizeDetectionMode is exposed', typeof norm === 'function');
  checker.equals('relay passes through', norm('relay'), 'relay');
  // The DOM mode (per STRATEGY.md §1) is a real value, not a legacy alias: it is selectable on
  // purpose, and reading it back must not rewrite it into something else.
  checker.equals('dom passes through', norm('dom'), 'dom');
  checker.equals('an unknown value still fails closed to the default', norm('dom-only'), 'relay');
  // The whole point of the rename: a profile that chose Lite did NOT choose DOM scanning, so the
  // legacy value must land on relay and not silently become the richer mode.
  checker.equals('legacy lite becomes relay', norm('lite'), 'relay');
  // 'full' was the old name for the hybrid that is now retired. It lands on 'relay', the half of
  // that hybrid which actually decided every non-regular unit.
  checker.equals('legacy full becomes relay', norm('full'), 'relay');
  // The retirement itself: every profile that stored the 1.0 hybrid keeps the behaviour it
  // observed, because the store decided everything the DOM was not allowed to touch.
  checker.equals('the retired relay+dom mode becomes relay', norm('relay+dom'), 'relay');
  checker.equals('an unknown value falls back to the default', norm('nonsense'), 'relay');
  checker.equals('a missing value falls back to the default', norm(undefined), 'relay');
  checker.equals('a non-string falls back to the default', norm(42), 'relay');
  checker.equals('an explicit fallback is honoured', norm('nope', 'dom'), 'dom');
  checker.ok('DETECTION_MODES lists exactly the two current values',
    Array.isArray(defaults.DETECTION_MODES) && defaults.DETECTION_MODES.join(',') === 'relay,dom');
  // The default is the store, because it is the engine that decides the great majority of units
  // and it survives a visual redesign. `dom` is a peer, not a diagnostic, and is not the default
  // because it is not the one that has been observed deciding most units on a real page.
  checker.equals('the default is relay', defaults.DEFAULT_DETECTION_MODE, 'relay');
  checker.equals('null is not a mode', norm(null), 'relay');
  checker.equals('settings.foldAds is true', settings && settings.foldAds, true);
  checker.equals('settings.foldRegular is false', settings && settings.foldRegular, false);
  checker.equals('settings.foldSuggested is false', settings && settings.foldSuggested, false);
  checker.equals('settings.foldMedia is false', settings && settings.foldMedia, false);
  checker.equals('settings.foldOther is true', settings && settings.foldOther, true);
  checker.equals('settings.minimizedFoldMode is true', settings && settings.minimizedFoldMode, true);
  checker.equals('settings.alwaysShowFoldBar is true', settings && settings.alwaysShowFoldBar, true);
  checker.equals('settings.showTitleMode is whenFolded', settings && settings.showTitleMode, 'whenFolded');
  checker.equals('settings.tooltipMode is large', settings && settings.tooltipMode, 'large');
  checker.equals('settings.themeMode is auto', settings && settings.themeMode, 'auto');
  checker.equals('settings.debugProbe is false', settings && settings.debugProbe, false);
  checker.equals('settings.restrictFoldScope is true', settings && settings.restrictFoldScope, true);

  const counts = defaults && defaults.COUNTS;
  checker.ok('COUNTS object exists', Boolean(counts));
  // Base metadata plus exactly one counter per user-facing group.
  checker.equals('COUNTS keys are base metadata plus the 5 group counters',
    Object.keys(counts || {}).slice().sort().join(','),
    ['ads', 'date', 'filtered', 'media', 'other', 'regular', 'suggested', 'total'].join(','));
  checker.equals('counts.total is 0', counts && counts.total, 0);
  checker.equals('counts.filtered is 0', counts && counts.filtered, 0);
  checker.equals('counts.ads is 0', counts && counts.ads, 0);
  checker.equals('counts.regular is 0', counts && counts.regular, 0);
  checker.equals('counts.suggested is 0', counts && counts.suggested, 0);
  checker.equals('counts.media is 0', counts && counts.media, 0);
  checker.equals('counts.other is 0', counts && counts.other, 0);
  checker.equals('counts does not have legacy sponsored', counts && counts.sponsored, undefined);
  checker.ok('counts.date is a string', typeof (counts && counts.date) === 'string' && counts.date.length >= 8);

  /* --- user-facing groups (per docs/architecture.md) --- */
  const groupByCategory = defaults && defaults.GROUP_BY_CATEGORY;
  checker.ok('GROUP_BY_CATEGORY exists', Boolean(groupByCategory));
  checker.equals('sponsored maps to ads', groupByCategory && groupByCategory.sponsored, 'ads');
  checker.equals('marketAds maps to ads', groupByCategory && groupByCategory.marketAds, 'ads');
  checker.equals('searchingAds maps to ads', groupByCategory && groupByCategory.searchingAds, 'ads');
  checker.equals('regular maps to regular', groupByCategory && groupByCategory.regular, 'regular');
  checker.equals('suggested maps to suggested', groupByCategory && groupByCategory.suggested, 'suggested');
  checker.equals('reels maps to media', groupByCategory && groupByCategory.reels, 'media');
  checker.equals('stories maps to media', groupByCategory && groupByCategory.stories, 'media');
  checker.equals('suggestedGroup maps to other', groupByCategory && groupByCategory.suggestedGroup, 'other');

  const keysByGroup = defaults && defaults.SETTING_KEYS_BY_GROUP;
  checker.equals('ads group writes foldAds', keysByGroup && keysByGroup.ads.join(','), 'foldAds');
  checker.equals('media group writes foldMedia', keysByGroup && keysByGroup.media.join(','), 'foldMedia');
  checker.ok('regular group writes foldRegular', Boolean(keysByGroup) && keysByGroup.regular.join(',') === 'foldRegular');
  checker.ok('every mapped key exists in SETTINGS', Boolean(keysByGroup) && Object.values(keysByGroup).every((keys) => keys.every((key) => key in settings)));

  /* --- category -> storage key (SSOT the classifier reads; per docs/architecture.md) --- */
  const ENGINE_CATEGORIES = ['sponsored', 'marketAds', 'searchingAds', 'regular', 'suggested', 'reels', 'stories', 'suggestedGroup'];
  const settingByCategory = defaults && defaults.SETTING_BY_CATEGORY;
  checker.ok('SETTING_BY_CATEGORY exists', Boolean(settingByCategory));
  checker.equals('SETTING_BY_CATEGORY covers all 8 engine categories',
    Object.keys(settingByCategory || {}).slice().sort().join(','),
    ENGINE_CATEGORIES.slice().sort().join(','));

  // Closure check: reading a category's key directly must equal walking it through
  // the group layer, so the two tables cannot drift apart silently.
  const closureHolds = ENGINE_CATEGORIES.every((category) => {
    const group = groupByCategory && groupByCategory[category];
    const keys = group && keysByGroup && keysByGroup[group];
    const directKey = settingByCategory && settingByCategory[category];
    return Boolean(keys) && keys.length > 0 && directKey === keys[0];
  });
  checker.ok('SETTING_BY_CATEGORY[cat] equals SETTING_KEYS_BY_GROUP[GROUP_BY_CATEGORY[cat]][0]', closureHolds);
  checker.ok('every category key exists in SETTINGS', ENGINE_CATEGORIES.every((category) => {
    const key = settingByCategory && settingByCategory[category];
    return typeof key === 'string' && key in settings;
  }));

  /* --- group metadata --- */
  const groupMeta = defaults && defaults.GROUP_META;
  checker.ok('GROUP_META exists', Boolean(groupMeta));
  checker.equals('ads badge text is Ads', groupMeta && groupMeta.ads && groupMeta.ads.badgeText, 'Ads');
  checker.equals('regular badge text is Regular', groupMeta && groupMeta.regular && groupMeta.regular.badgeText, 'Regular');
  checker.equals('suggested badge text is Suggested', groupMeta && groupMeta.suggested && groupMeta.suggested.badgeText, 'Suggested');
  checker.equals('media badge text is Reels & Stories', groupMeta && groupMeta.media && groupMeta.media.badgeText, 'Reels & Stories');
  checker.equals('other badge text is Other', groupMeta && groupMeta.other && groupMeta.other.badgeText, 'Other');

  /* --- resolveBadgeText helper --- */
  checker.ok('resolveBadgeText exists', typeof defaults.resolveBadgeText === 'function');

  /* --- isStaticCategory helper --- */
  checker.ok('isStaticCategory exists', typeof defaults.isStaticCategory === 'function');
  checker.equals('isStaticCategory(reels) is true', defaults.isStaticCategory('reels'), true);
  checker.equals('isStaticCategory(stories) is true', defaults.isStaticCategory('stories'), true);
  checker.equals('isStaticCategory(suggestedGroup) is true', defaults.isStaticCategory('suggestedGroup'), true);
  checker.equals('isStaticCategory(regular) is false', defaults.isStaticCategory('regular'), false);
  checker.equals('isStaticCategory(sponsored) is false', defaults.isStaticCategory('sponsored'), false);
  checker.equals('isStaticCategory(suggested) is false', defaults.isStaticCategory('suggested'), false);
  checker.equals('isStaticCategory(null) is false', defaults.isStaticCategory(null), false);
  checker.equals('isStaticCategory(undefined) is false', defaults.isStaticCategory(undefined), false);
  checker.equals('resolveBadgeText for reels is Reels', defaults.resolveBadgeText('reels'), 'Reels');
  checker.equals('resolveBadgeText for stories is Stories', defaults.resolveBadgeText('stories'), 'Stories');
  checker.equals('resolveBadgeText for sponsored is Ads', defaults.resolveBadgeText('sponsored'), 'Ads');
  checker.equals('resolveBadgeText for regular is Regular', defaults.resolveBadgeText('regular'), 'Regular');
  checker.equals('resolveBadgeText for suggested is Suggested', defaults.resolveBadgeText('suggested'), 'Suggested');

  /* --- shared keyword schema --- */
  const keywords = defaults && defaults.KEYWORDS;
  checker.ok('KEYWORDS object exists', Boolean(keywords));
  for (const key of [
    'SPONSORED', 'SUGGESTED_FALLBACK', 'SUGGESTED_GROUP', 'STORIES', 'REELS',
    'SUGGESTED_DOM', 'FOLLOW_ACTIONS', 'JOIN_ACTIONS', 'NEGATIVE_ACTIONS', 'DIAGNOSTIC'
  ]) {
    checker.ok('keyword matrix exists: ' + key, Boolean(keywords && Array.isArray(keywords[key])));
  }
  checker.ok('sponsored matrix includes English', keywords && keywords.SPONSORED.indexOf('sponsored') !== -1);
  checker.ok('fallback matrix includes Traditional Chinese', keywords && keywords.SUGGESTED_FALLBACK.indexOf('為你推薦') !== -1);
  checker.ok('DOM matrix includes English follow label', keywords && keywords.FOLLOW_ACTIONS.indexOf('follow') !== -1);
  checker.ok('negative action matrix includes following', keywords && keywords.NEGATIVE_ACTIONS.indexOf('following') !== -1);

  // normalizeFoldMode helper
  checker.ok('normalizeFoldMode exists', typeof defaults.normalizeFoldMode === 'function');
  checker.equals('normalizeFoldMode true + mini:false -> title', defaults.normalizeFoldMode(true, 'off', false), 'title');
  checker.equals('normalizeFoldMode true + mini:true -> mini', defaults.normalizeFoldMode(true, 'off', true), 'mini');
  checker.equals('normalizeFoldMode false -> off', defaults.normalizeFoldMode(false), 'off');
  checker.equals('normalizeFoldMode off -> off', defaults.normalizeFoldMode('off'), 'off');
  checker.equals('normalizeFoldMode title + mini:false -> title', defaults.normalizeFoldMode('title', 'off', false), 'title');
  checker.equals('normalizeFoldMode title + mini:true -> mini', defaults.normalizeFoldMode('title', 'off', true), 'mini');
  checker.equals('normalizeFoldMode fallback', defaults.normalizeFoldMode('unknown', 'off'), 'off');

  /* --- fold scope allowlist (per docs/architecture.md) --- */
  checker.ok('isFoldScopeAllowed exists', typeof defaults.isFoldScopeAllowed === 'function');
  checker.equals('home root allowed', defaults.isFoldScopeAllowed('/'), true);
  checker.equals('home.php allowed', defaults.isFoldScopeAllowed('/home.php'), true);
  checker.equals('search root allowed', defaults.isFoldScopeAllowed('/search'), true);
  checker.equals('search subpage allowed', defaults.isFoldScopeAllowed('/search/top'), true);
  checker.equals('marketplace item allowed', defaults.isFoldScopeAllowed('/marketplace/item/1'), true);
  checker.equals('groups feed allowed', defaults.isFoldScopeAllowed('/groups/feed'), true);
  checker.equals('groups feed subpage allowed', defaults.isFoldScopeAllowed('/groups/feed/'), true);
  checker.equals('feeds allowed', defaults.isFoldScopeAllowed('/feeds'), true);
  checker.equals('feeds subpage allowed', defaults.isFoldScopeAllowed('/feeds/'), true);
  checker.equals('photo overlay root allowed', defaults.isFoldScopeAllowed('/photo'), true);
  checker.equals('photo overlay subpage allowed', defaults.isFoldScopeAllowed('/photo/?fbid=123'), true);
  checker.equals('photo.php allowed', defaults.isFoldScopeAllowed('/photo.php'), true);
  checker.equals('photo.php query allowed', defaults.isFoldScopeAllowed('/photo.php?fbid=123'), true);
  checker.equals('photos overlay allowed', defaults.isFoldScopeAllowed('/photos/123'), true);
  checker.equals('user photo path allowed', defaults.isFoldScopeAllowed('/user/photos/123/'), true);
  checker.equals('media set overlay allowed', defaults.isFoldScopeAllowed('/media/set/?set=123'), true);
  checker.equals('groups landing rejected', defaults.isFoldScopeAllowed('/groups'), false);
  checker.equals('individual group rejected', defaults.isFoldScopeAllowed('/groups/123'), false);
  checker.equals('profile page rejected', defaults.isFoldScopeAllowed('/mypage'), false);
  checker.equals('search prefix boundary rejected', defaults.isFoldScopeAllowed('/searchabc'), false);
  checker.equals('photo prefix boundary rejected', defaults.isFoldScopeAllowed('/photoabc'), false);
  checker.equals('empty path fails open', defaults.isFoldScopeAllowed(''), true);
  checker.equals('undefined path fails open', defaults.isFoldScopeAllowed(undefined), true);

  checker.ok('isMediaOverlayRoute exists', typeof defaults.isMediaOverlayRoute === 'function');
  for (const mediaPath of [
    '/photo',
    '/photo/',
    '/photo/?fbid=123',
    '/photo.php',
    '/photo.php?fbid=123',
    '/photos/123',
    '/user/photos/123/',
    '/groups/123/photos/456/',
    '/some-page/photo/789',
    '/media/set',
    '/media/set/?set=123'
  ]) {
    checker.equals('media overlay route matched: ' + mediaPath, defaults.isMediaOverlayRoute(mediaPath), true);
  }
  for (const nonMediaPath of [
    '/',
    '/home.php',
    '/search/top',
    '/marketplace/item/1',
    '/groups/feed',
    '/feeds',
    '/photoabc',
    '',
    undefined
  ]) {
    checker.equals('non-media route rejected: ' + String(nonMediaPath), defaults.isMediaOverlayRoute(nonMediaPath), false);
  }

  /* --- fold bar title modes (per docs/architecture.md) --- */
  checker.ok('normalizeTitleMode exists', typeof defaults.normalizeTitleMode === 'function');
  checker.equals('title mode always passes through', defaults.normalizeTitleMode('always'), 'always');
  checker.equals('title mode whenFolded passes through', defaults.normalizeTitleMode('whenFolded'), 'whenFolded');
  checker.equals('title mode never passes through', defaults.normalizeTitleMode('never'), 'never');
  checker.equals('boolean true falls back to default', defaults.normalizeTitleMode(true), 'whenFolded');
  checker.equals('boolean false falls back to default', defaults.normalizeTitleMode(false), 'whenFolded');
  checker.equals('unknown value falls back to the new default', defaults.normalizeTitleMode('wat'), 'whenFolded');
  checker.equals('stale preview value falls back to the new default', defaults.normalizeTitleMode('whenExpanded'), 'whenFolded');
  checker.equals('undefined falls back to the new default', defaults.normalizeTitleMode(undefined), 'whenFolded');
  checker.equals('custom fallback honoured', defaults.normalizeTitleMode('wat', 'always'), 'always');

  /* --- fold bar hover tooltip modes --- */
  checker.ok('normalizeTooltipMode exists', typeof defaults.normalizeTooltipMode === 'function');
  checker.equals('tooltip mode off passes through', defaults.normalizeTooltipMode('off'), 'off');
  checker.equals('tooltip mode normal passes through', defaults.normalizeTooltipMode('normal'), 'normal');
  checker.equals('tooltip mode large passes through', defaults.normalizeTooltipMode('large'), 'large');
  checker.equals('retired native falls back to large', defaults.normalizeTooltipMode('native'), 'large');
  checker.equals('retired custom falls back to large', defaults.normalizeTooltipMode('custom'), 'large');
  checker.equals('unknown tooltip value falls back to large', defaults.normalizeTooltipMode('wat'), 'large');
  checker.equals('missing tooltip value falls back to large', defaults.normalizeTooltipMode(undefined), 'large');
  checker.equals('large tooltip fallback honoured', defaults.normalizeTooltipMode('wat', 'off'), 'off');
  checker.ok('tooltipFontSizePx exists', typeof defaults.tooltipFontSizePx === 'function');
  checker.equals('large tooltip is 28px', defaults.tooltipFontSizePx('large'), 28);
  checker.equals('normal tooltip is 16px', defaults.tooltipFontSizePx('normal'), 16);
  checker.equals('unknown tooltip size falls back to 28px', defaults.tooltipFontSizePx('wat'), 28);

  /* --- feed UI labels: one table per locale, and the locale the feed renders with --- */
  const labels = defaults && defaults.FEED_LABELS;
  const enLabels = (labels && labels.en) || {};
  checker.ok('FEED_LABELS is exposed', Boolean(labels));
  // Every locale table answers the same keys: one missing entry reads as an empty label in the feed.
  const labelKeyMismatch = Object.keys(labels || {})
    .filter((locale) => Object.keys(labels[locale]).sort().join(',') !== Object.keys(enLabels).sort().join(','))
    .join(', ');
  checker.equals('every feed label locale defines the same keys', labelKeyMismatch, '');

  // Pinned per locale rather than "en must differ from zh-TW": a label that happens to be the
  // same word in two of them is a legitimate outcome, which is the argument tests/i18n.test.js
  // settled when it replaced that rule with key-set parity.
  checker.equals('stories label in en', defaults.getFeedLabel('stories', 'en'), 'Stories');
  checker.equals('stories label in zh-TW', defaults.getFeedLabel('stories', 'zh-TW'), '限時動態（朋友）');
  checker.equals('stories label in es', defaults.getFeedLabel('stories', 'es'), 'Historias');
  checker.equals('reels label in en', defaults.getFeedLabel('reels', 'en'), 'Reels');
  checker.equals('reels label in zh-TW', defaults.getFeedLabel('reels', 'zh-TW'), '連續短片');
  checker.equals('reels label in es', defaults.getFeedLabel('reels', 'es'), 'Reels');
  checker.equals('suggestedGroup label in en', defaults.getFeedLabel('suggestedGroup', 'en'), 'Suggested for You');
  checker.equals('suggestedGroup label in zh-TW', defaults.getFeedLabel('suggestedGroup', 'zh-TW'), '為你推薦');
  checker.equals('suggestedGroup label in es', defaults.getFeedLabel('suggestedGroup', 'es'), 'Sugerencias para ti');
  checker.equals('collapse tooltip in en', defaults.getFeedLabel('collapseBar', 'en'), 'Collapse');
  checker.equals('collapse tooltip in zh-TW', defaults.getFeedLabel('collapseBar', 'zh-TW'), '收合');
  checker.equals('collapse tooltip in es', defaults.getFeedLabel('collapseBar', 'es'), 'Plegar');
  checker.equals('a key the table does not name is empty', defaults.getFeedLabel('nope', 'en'), '');
  checker.equals('an unsupported locale falls back to en', defaults.getFeedLabel('reels', 'fr-FR'), 'Reels');
  checker.equals('a regional Spanish tag reads the Spanish table', defaults.getFeedLabel('reels', 'es-MX'), 'Reels');

  checker.ok('normalizeLocale is exposed', typeof defaults.normalizeLocale === 'function');
  checker.equals('zh-TW is kept', defaults.normalizeLocale('zh-TW'), 'zh-TW');
  checker.equals('zh-CN collapses onto the shipped Chinese locale', defaults.normalizeLocale('zh-CN'), 'zh-TW');
  checker.equals('en-US normalises to en', defaults.normalizeLocale('en-US'), 'en');
  checker.equals('es is kept', defaults.normalizeLocale('es'), 'es');
  checker.equals('every Spanish region tag collapses onto es', defaults.normalizeLocale('es-419'), 'es');
  checker.equals('an unsupported locale is en', defaults.normalizeLocale('fr-FR'), 'en');
  checker.equals('a missing code is en', defaults.normalizeLocale(null), 'en');

  // Source precedence for the injected UI: the user's stored choice, then the page's own
  // attribute, then the browser's UI language.
  const docOf = (lang) => ({ documentElement: { lang } });
  const navOf = (language) => ({ language });
  const settingsOf = (lang) => ({ lang });
  checker.ok('resolveFeedLocale is exposed', typeof defaults.resolveFeedLocale === 'function');
  checker.equals('the stored choice wins over the page',
    defaults.resolveFeedLocale(settingsOf('zh-TW'), docOf('en-US'), navOf('en-US')), 'zh-TW');
  checker.equals('and over a Chinese page when it says English',
    defaults.resolveFeedLocale(settingsOf('en'), docOf('zh-TW'), navOf('zh-TW')), 'en');
  checker.equals('no stored choice leaves the page language deciding',
    defaults.resolveFeedLocale(settingsOf(undefined), docOf('zh-TW'), navOf('en-US')), 'zh-TW');
  checker.equals('auto language leaves the page language deciding',
    defaults.resolveFeedLocale(settingsOf('auto'), docOf('zh-TW'), navOf('en-US')), 'zh-TW');
  checker.equals('a page in another language does not out-vote a Chinese browser',
    defaults.resolveFeedLocale(null, docOf('en-US'), navOf('zh-TW')), 'zh-TW');
  checker.equals('a page with no lang falls back to the browser language',
    defaults.resolveFeedLocale(null, {}, navOf('zh-TW')), 'zh-TW');
  checker.equals('two English sources are en',
    defaults.resolveFeedLocale(null, docOf('en-US'), navOf('en-US')), 'en');
  checker.equals('a Spanish page outranks an English browser',
    defaults.resolveFeedLocale(null, docOf('es-MX'), navOf('en-US')), 'es');
  checker.equals('no source at all is en', defaults.resolveFeedLocale(null, null, null), 'en');

  /* --- shared path reader and reserved-route table (SSOT) --- */
  checker.ok('readProp is exposed', typeof defaults.readProp === 'function');
  checker.equals('readProp walks a dotted path', defaults.readProp({ a: { b: { c: 7 } } }, 'a.b.c'), 7);
  checker.equals('readProp returns undefined on a missing hop', defaults.readProp({ a: null }, 'a.b'), undefined);
  checker.ok('RESERVED_PROFILE_SEGMENTS covers both historical lists',
    ['profile.php', 'groups', 'pages', 'watch', 'reel', 'stories', 'story.php', 'share', 'events',
     'reels', 'hashtag', 'photos', 'photo.php', 'media', 'policies', 'privacy', 'help', 'settings']
      .every((route) => defaults.RESERVED_PROFILE_SEGMENTS.indexOf(route) !== -1));

  /* --- shared storage key, id fingerprint, debug flag (SSOT) --- */
  // comet.js reads this key before bridge.js exists and bridge.js writes it afterwards. Pinned
  // here because a rename is silent everywhere else: the hard-disable read would just miss and
  // every profile would keep folding regardless of the master switch.
  checker.equals('SETTINGS_CACHE_KEY is the key both worlds agree on',
    defaults.SETTINGS_CACHE_KEY, 'fb_diet_settings_cache');

  // The empty fallback is the load-bearing one: content.js logs `shortUnitId(id) || null`, so a
  // '-' default would fill fbDietLog's unitId with a meaningless placeholder.
  checker.equals('a missing id shortens to the empty fallback by default', defaults.shortUnitId(undefined), '');
  checker.equals('a caller can name its own missing-id fallback', defaults.shortUnitId(null, '-'), '-');
  checker.equals('an id at or under the limit is shown whole', defaults.shortUnitId('abc'), 'abc');
  checker.equals('exactly ten characters is not truncated', defaults.shortUnitId('0123456789'), '0123456789');
  checker.equals('a longer id keeps its last ten characters',
    defaults.shortUnitId('0123456789A'), '…123456789A');
  checker.equals('the fallback only applies to a missing id', defaults.shortUnitId('anything', '-'), 'anything');

  // `fb_diet_debug=10` must not read as the flag: the regex anchors the value, and every caller
  // passes the query it already holds rather than letting this module reach for a window.
  checker.equals('the flag alone turns debug on', defaults.isDebugUrl('?fb_diet_debug=1'), true);
  checker.equals('the flag after another parameter', defaults.isDebugUrl('?a=1&fb_diet_debug=1'), true);
  checker.equals('the flag before another parameter', defaults.isDebugUrl('?fb_diet_debug=1&b=2'), true);
  checker.equals('a longer value is not the flag', defaults.isDebugUrl('?fb_diet_debug=10'), false);
  checker.equals('another value is not the flag', defaults.isDebugUrl('?fb_diet_debug=2'), false);
  checker.equals('an empty query is not the flag', defaults.isDebugUrl(''), false);
  checker.equals('a missing query is not the flag', defaults.isDebugUrl(undefined), false);

  /* --- action badge resolution: two signals, everything else silent --- */
  checker.ok('resolveActionBadge exists', typeof defaults.resolveActionBadge === 'function');
  checker.ok('ACTION_BADGE_COLORS exists', Boolean(defaults.ACTION_BADGE_COLORS));
  checker.equals('…and carries no whitelist colour any more', defaults.ACTION_BADGE_COLORS.whitelist, undefined);

  checker.equals('a non-Facebook tab has an empty badge', defaults.resolveActionBadge(null, { enabled: true }, 'https://google.com/').text, '');
  checker.equals('a non-Facebook tab reads off while the switch is off', defaults.resolveActionBadge(null, { enabled: false }, 'https://google.com/').text, 'off');

  // 1. Master switch off -> grey off, and it outranks every page state.
  checker.equals('a switched-off extension reads off', defaults.resolveActionBadge(null, { enabled: false }, 'https://www.facebook.com/').text, 'off');
  checker.equals('…in grey', defaults.resolveActionBadge(null, { enabled: false }, 'https://www.facebook.com/').color, defaults.ACTION_BADGE_COLORS.disabled);
  checker.equals('a broken page still reads off while the switch is off', defaults.resolveActionBadge({ present: false, available: false }, { enabled: false }, 'https://www.facebook.com/').text, 'off');

  // 2a. Version error -> red !
  checker.equals('a stale build reads !', defaults.resolveActionBadge({ present: true, available: true, hookActive: true, staleBuild: true }, { enabled: true }, 'https://www.facebook.com/').text, '!');
  checker.equals('…in red', defaults.resolveActionBadge({ present: true, available: true, hookActive: true, staleBuild: true }, { enabled: true }, 'https://www.facebook.com/').color, defaults.ACTION_BADGE_COLORS.error);

  // 2b. Mount error -> red !, whichever way the mount failed.
  checker.equals('a failed hook install reads !', defaults.resolveActionBadge({ present: true, available: true, hookActive: false, installFailed: true }, { enabled: true }, 'https://www.facebook.com/').text, '!');
  checker.equals('an armed hook that never installed reads !', defaults.resolveActionBadge({ present: true, available: true, hookActive: false, installFailed: false }, { enabled: true }, 'https://www.facebook.com/').text, '!');
  checker.equals('a page we never injected reads !', defaults.resolveActionBadge({ present: false, available: false }, { enabled: true }, 'https://www.facebook.com/').text, '!');
  checker.equals('a tab we could not read at all reads !', defaults.resolveActionBadge(null, { enabled: true }, 'https://www.facebook.com/').text, '!');

  // 2c. Degraded/fused warning -> yellow !
  checker.equals('a fused module reads !', defaults.resolveActionBadge({ present: true, available: true, hookActive: true, installFailed: false, staleBuild: false, fusedCount: 1, fused: ['StoriesTrayRectangularRoot.react'] }, { enabled: true }, 'https://www.facebook.com/').text, '!');
  checker.equals('…in yellow', defaults.resolveActionBadge({ present: true, available: true, hookActive: true, installFailed: false, staleBuild: false, fusedCount: 1, fused: ['StoriesTrayRectangularRoot.react'] }, { enabled: true }, 'https://www.facebook.com/').color, defaults.ACTION_BADGE_COLORS.warning);

  // 3. Everything else: the page is fine, so the icon says nothing.
  const healthy = { present: true, available: true, hookActive: true, installFailed: false, staleBuild: false };
  checker.equals('a working page has empty badge text', defaults.resolveActionBadge(healthy, { enabled: true }, 'https://www.facebook.com/').text, '');
  checker.equals('…and empty badge colour', defaults.resolveActionBadge(healthy, { enabled: true }, 'https://www.facebook.com/').color, '');
  checker.equals('a page we do not fold gets no marker at all', defaults.resolveActionBadge(healthy, { enabled: true }, 'https://www.facebook.com/friends').text, '');

  // Idempotency: repeated execution does not throw
  let threw = false;
  try {
    vm.runInContext(code, sandbox);
  } catch (e) {
    threw = true;
  }
  checker.ok('repeated execution does not throw', !threw);
}

module.exports = { run };
