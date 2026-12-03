'use strict';

const path = require('path');
const fs = require('fs');
const puppeteer = require('puppeteer');

const EXTENSION_PATH = path.resolve(__dirname, '../..');
const USER_DATA_DIR = path.resolve(__dirname, '../../.user_data');
const args = process.argv.slice(2);
const keepOpen = args.includes('--keep-open');
const durationArg = args.find(a => a.startsWith('--duration='));
const duration = durationArg ? parseInt(durationArg.split('=')[1], 10) * 1000 : 8000;
const useEdge = args.includes('--use-edge') || args.includes('--edge');
const useLocalChrome = args.includes('--use-local-chrome');

const LOCAL_EDGE_PATHS = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  `${process.env.LOCALAPPDATA || ''}\\Microsoft\\Edge\\Application\\msedge.exe`
];

const LOCAL_CHROME_PATHS = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  `${process.env.LOCALAPPDATA || ''}\\Google\\Chrome\\Application\\chrome.exe`
];

function getExecutablePath() {
  if (useEdge) {
    for (const p of LOCAL_EDGE_PATHS) {
      if (p && fs.existsSync(p)) return p;
    }
  }
  if (useLocalChrome) {
    for (const p of LOCAL_CHROME_PATHS) {
      if (p && fs.existsSync(p)) return p;
    }
  }
  return undefined;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

(async () => {
  console.log('======================================================');
  console.log('啟動 Puppeteer 檢查 FB Diet 外掛注入狀態...');
  console.log(`擴充功能路徑: ${EXTENSION_PATH}`);
  console.log(`User Data: ${USER_DATA_DIR}`);
  console.log('======================================================\n');

  const execPath = getExecutablePath();
  const launchOptions = {
    headless: false,
    defaultViewport: null,
    userDataDir: USER_DATA_DIR,
    ignoreDefaultArgs: ['--enable-automation'],
    args: [
      `--disable-extensions-except=${EXTENSION_PATH}`,
      `--load-extension=${EXTENSION_PATH}`,
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--start-maximized',
      '--disable-blink-features=AutomationControlled'
    ]
  };

  if (execPath) {
    if (useEdge) {
      console.log(`使用本機 Microsoft Edge: ${execPath}`);
      console.log('✅ Microsoft Edge 原生支援指令列載入未封裝擴充功能 (--load-extension)。');
    } else {
      console.log(`⚠️ 使用本機 Google Chrome: ${execPath}`);
      console.log('注意: 官方 Google Chrome 137+ 已封鎖指令列載入未封裝擴充功能 (--load-extension)。若未注入請使用預設 Chrome for Testing 或 --use-edge。');
    }
    launchOptions.executablePath = execPath;
  } else {
    console.log('使用 Puppeteer 內建 Chrome for Testing (支援指令列外掛載入)');
  }

  const browser = await puppeteer.launch(launchOptions);
  console.log('Chrome 已開啟！正在等候 Service Worker 與目標檢查...');

  // 檢查 Extension targets
  await sleep(2000);
  const targets = browser.targets();
  const extTargets = targets.filter(t => t.url().startsWith('chrome-extension://'));
  console.log(`偵測到擴充功能 Targets: ${extTargets.length} 個`);
  for (const t of extTargets) {
    console.log(`  - Target: [${t.type()}] ${t.url()}`);
  }

  const pages = await browser.pages();
  const page = pages.length > 0 ? pages[0] : await browser.newPage();

  await page.evaluateOnNewDocument(() => {
    try {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    } catch (e) {}
  });

  console.log('\n🌐 正在前往 https://www.facebook.com ...');
  await page.goto('https://www.facebook.com', { waitUntil: 'domcontentloaded', timeout: 45000 });
  await sleep(3500);

  console.log('正在向下滾動動態牆觸發文章過濾...');
  for (let i = 0; i < 3; i++) {
    await page.evaluate(() => window.scrollBy(0, 1000));
    await sleep(1500);
  }

  // 檢查頁面中的外掛注入狀態
  const status = await page.evaluate(() => {
    const isLogin = !!document.querySelector('input[type="search"], [role="feed"], [role="main"]');
    return {
      title: document.title,
      url: location.href,
      isLoggedIn: isLogin,
      defaultsLoaded: typeof window.FB_DIET_DEFAULTS !== 'undefined',
      bridgeLoaded: typeof window.FBDietBridge !== 'undefined',
      relayLoaded: typeof window.FBDietRelay !== 'undefined',
      cometLoaded: typeof window.FBDietComet !== 'undefined',
      probeLoaded: typeof window.FBDietProbe !== 'undefined',
      uiLoaded: typeof window.FBDietUI !== 'undefined',
      settingsBridgeLoaded: typeof window.__fbDietSetSettings === 'function',
      foldBarsCount: document.querySelectorAll('.fb-diet-foldbar, .fb-diet-title-bar').length,
      squashedCount: document.querySelectorAll('.fb-diet-foldsquash, .fb-diet-fold-hidden').length,
      articlesCount: document.querySelectorAll('[role="article"]').length
    };
  });

  console.log('\n================ 注入狀態報告 ================');
  console.log(`目前網址: ${status.url}`);
  console.log(`網頁標題: ${status.title}`);
  console.log(`登入狀態: ${status.isLoggedIn ? '已登入 (看到動態牆/搜尋列)' : '未登入或仍在登入頁'}`);
  console.log('核心模組載入情況：');
  console.log(`  - Defaults 預設模組:     ${status.defaultsLoaded ? '✅ 已注入' : '❌ 未載入'}`);
  console.log(`  - Bridge 通訊模組:       ${status.bridgeLoaded ? '✅ 已注入' : '❌ 未載入'}`);
  console.log(`  - Relay 攔截模組:        ${status.relayLoaded ? '✅ 已注入' : '❌ 未載入'}`);
  console.log(`  - Comet 解析模組:        ${status.cometLoaded ? '✅ 已注入' : '❌ 未載入'}`);
  console.log(`  - Probe 探針模組:        ${status.probeLoaded ? '✅ 已注入' : '❌ 未載入'}`);
  console.log(`  - UI 介面模組:           ${status.uiLoaded ? '✅ 已注入' : '❌ 未載入'}`);
  console.log(`  - Settings Bridge 函式:  ${status.settingsBridgeLoaded ? '✅ 已掛載 (可直接切換模式)' : '❌ 未掛載'}`);
  console.log('動態牆過濾元素：');
  console.log(`  - 偵測到文章數 (Article): ${status.articlesCount}`);
  console.log(`  - 折疊佔位條 (FoldBars):  ${status.foldBarsCount}`);
  console.log(`  - 隱藏/壓扁項目 (Squash): ${status.squashedCount}`);
  console.log('==============================================\n');

  if (keepOpen) {
    console.log('視窗將保持開啟 (--keep-open 已啟用)。');
  } else {
    console.log(`視窗將在 ${duration / 1000} 秒後自動關閉...`);
    await sleep(duration);
    await browser.close();
    console.log('檢查完成，瀏覽器已關閉。');
  }
})();
