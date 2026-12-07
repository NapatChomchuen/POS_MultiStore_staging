/** Shared settings for the rider app (index.html) and the dashboard
 *  (dashboard.html), for BOTH environments — this file is identical in the
 *  production and staging sites (see RELEASE.md).
 *
 *  The backend is chosen by where the page is served from: only the real site
 *  path talks to the real Apps Script. Everything else (the staging site,
 *  localhost while developing) talks to staging, so a test page can never write
 *  into the shop's real data by accident. */
(function () {
  var PROD_PATH = '/POS_MultiStore_v2/';
  var ENVS = {
    production: {
      ENV: 'production',
      GAS_URL: 'https://script.google.com/macros/s/AKfycbz8gFX-W43AzC1n_yOEvWA6SgFU9SAaUZ_oJio7uxKbEgJITy2ePgD3NfNdQQBmGaCbSA/exec',
    },
    staging: {
      ENV: 'staging',
      GAS_URL: 'https://script.google.com/macros/s/AKfycbwQPp-2tmbWWDvStvLmoFqnF8tkl0Xf_PYzNNA4XfkE7iZ5bwfC6RvHxB-k9lxD-kDI/exec',
    },
  };

  var isProd = location.hostname === 'napatchomchuen.github.io' && location.pathname.indexOf(PROD_PATH) === 0;
  window.POS_CONFIG = isProd ? ENVS.production : ENVS.staging;

  if (isProd) return;

  // Staging: make it impossible to mistake this page for the real app.
  document.title = '[ทดสอบ] ' + document.title;
  function addBanner() {
    if (document.getElementById('env-banner')) return;
    var bar = document.createElement('div');
    bar.id = 'env-banner';
    bar.textContent = 'ระบบทดสอบ (STAGING) — ข้อมูลไม่ใช่ของจริง';
    bar.setAttribute('style', [
      'position:fixed', 'left:0', 'right:0', 'bottom:0', 'z-index:2147483647',
      'padding:4px 8px calc(4px + env(safe-area-inset-bottom))',
      'background:#e8590c', 'color:#fff', 'font:700 12px/1.4 system-ui,sans-serif',
      'text-align:center', 'letter-spacing:0.02em', 'pointer-events:none',
    ].join(';'));
    document.body.appendChild(bar);
  }
  if (document.body) addBanner();
  else document.addEventListener('DOMContentLoaded', addBanner);
})();
