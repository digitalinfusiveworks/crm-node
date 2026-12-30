/*!
 * Cubigent Popup Forms runtime
 *
 * Install on any website:
 *   <script src="https://<api>/api/public/popup-forms/popup.js" data-key="pk_…" async></script>
 *
 * Flow (handover §31): load config → page targeting → visitor/device/UTM
 * targeting → frequency → arm trigger → display → track → capture
 * submission → send to Cubigent.
 *
 * Also exposes window.CubigentPopups:
 *   open(slug)                     – open a popup by slug (trigger buttons)
 *   close()                        – close the open popup
 *   renderPreview(el, popup, opts) – static render into an element (dashboard builder)
 *   openPreview(popup, opts)       – interactive full-screen preview (dashboard)
 *
 * Everything renders inside a Shadow DOM so the host site's CSS can't
 * restyle the popup and ours can't leak out. All visitor-supplied and
 * admin-supplied text is set with textContent; the only HTML inserted is a
 * Custom HTML block, which the server sanitised at save time.
 */
(function () {
  'use strict';
  if (window.CubigentPopups && window.CubigentPopups.__loaded) return;

  var VERSION = '1.0.0';
  var script = document.currentScript || (function () {
    var list = document.querySelectorAll('script[src*="popup-forms/popup.js"]');
    return list[list.length - 1] || null;
  })();
  var KEY = script ? script.getAttribute('data-key') || '' : '';
  var API = (script && (script.getAttribute('data-api') || (script.src || '').replace(/\/popup\.js(\?.*)?$/, ''))) || '';
  var PREVIEW_ONLY = script ? script.getAttribute('data-preview') === 'true' : false;

  // ─── Storage (guarded: third-party contexts / private mode can throw) ─────
  var mem = {};
  function store(kind) {
    try { var s = window[kind]; var t = '__cbp_t'; s.setItem(t, '1'); s.removeItem(t); return s; } catch (e) { return null; }
  }
  var LS = store('localStorage');
  var SS = store('sessionStorage');
  function getJSON(s, k, d) {
    try { var v = s ? s.getItem(k) : mem[k]; return v ? JSON.parse(v) : d; } catch (e) { return d; }
  }
  function setJSON(s, k, v) {
    var str = JSON.stringify(v);
    try { if (s) s.setItem(k, str); else mem[k] = str; } catch (e) { mem[k] = str; }
  }
  function uid(p) {
    var r = '';
    try {
      var a = new Uint8Array(12); (window.crypto || window.msCrypto).getRandomValues(a);
      for (var i = 0; i < a.length; i++) r += ('0' + a[i].toString(16)).slice(-2);
    } catch (e) { r = Math.random().toString(16).slice(2) + Date.now().toString(16); }
    return p + '_' + r;
  }

  // ─── Visitor / session / attribution ─────────────────────────────────────
  var visitor = getJSON(LS, 'cbp_v', null) || { id: uid('v'), visits: 0 };
  var session = getJSON(SS, 'cbp_s', null);
  if (!session) {
    visitor.visits = (visitor.visits || 0) + 1;
    session = { id: uid('s'), landing: location.href, referrer: document.referrer || '', utm: {} };
    setJSON(LS, 'cbp_v', visitor);
  }
  (function captureUtm() {
    var params;
    try { params = new URLSearchParams(location.search); } catch (e) { return; }
    var keys = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content'];
    var found = false; var utm = {};
    keys.forEach(function (k) { var v = params.get(k); if (v) { utm[k] = v.slice(0, 200); found = true; } });
    if (found) session.utm = utm; // latest campaign click wins within the session
    setJSON(SS, 'cbp_s', session);
  })();
  function visitorType() { return (visitor.visits || 1) > 1 ? 'returning' : 'new'; }
  function device() {
    var w = window.innerWidth || document.documentElement.clientWidth || 1024;
    var touch = 'ontouchstart' in window || (navigator.maxTouchPoints || 0) > 0;
    if (w < 768) return 'mobile';
    if (w < 1024 && touch) return 'tablet';
    return 'desktop';
  }
  function trackingBase() {
    return {
      visitor_id: visitor.id, session_id: session.id, visitor_type: visitorType(), device: device(),
      page_url: location.href, landing_page: session.landing, referrer: session.referrer,
      utm_source: session.utm.utm_source || '', utm_medium: session.utm.utm_medium || '',
      utm_campaign: session.utm.utm_campaign || '', utm_term: session.utm.utm_term || '', utm_content: session.utm.utm_content || '',
    };
  }

  // ─── Network ─────────────────────────────────────────────────────────────
  var SETTINGS = { tracking: { enabled: true }, honeypot: true, minSubmitSeconds: 2, captcha: null };
  // 'full'  → send the event with visitor/page/UTM details (stored in the event log)
  // 'count' → workspace switched event tracking off: send only the event type,
  //           so the popup's card counters still move but nothing about the
  //           visitor leaves the page (the server doesn't log it either)
  // 'none'  → the visitor asked not to be tracked (Do Not Track) and the
  //           workspace respects it: send nothing at all
  function trackingMode() {
    var t = SETTINGS.tracking || {};
    if (t.respectDoNotTrack && (navigator.doNotTrack === '1' || window.doNotTrack === '1')) return 'none';
    return t.enabled === false ? 'count' : 'full';
  }
  function getJSONFrom(url) {
    return fetch(url, { credentials: 'omit' }).then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); });
  }
  function postJSON(url, body) {
    return fetch(url, { method: 'POST', credentials: 'omit', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), keepalive: true })
      .then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) { return { status: r.status, body: j }; }); });
  }
  function track(popup, type, metadata, useBeacon) {
    var mode = trackingMode();
    if (popup.__preview || mode === 'none' || !API) return;
    var body = mode === 'full' ? trackingBase() : {};
    body.key = KEY; body.event_type = type; body.metadata = mode === 'full' ? (metadata || {}) : {};
    var url = API + '/' + encodeURIComponent(popup.id) + '/events';
    try {
      if (useBeacon && navigator.sendBeacon) {
        navigator.sendBeacon(url, new Blob([JSON.stringify(body)], { type: 'text/plain' }));
        return;
      }
      postJSON(url, body).catch(function () {});
    } catch (e) { /* never break the host page */ }
  }

  // ─── Frequency (stored separately from the trigger — handover §11) ───────
  var DAY = 86400000;
  function freqState(p) { return getJSON(LS, 'cbp_f_' + p.id, {}) || {}; }
  function saveFreq(p, patch) {
    var s = freqState(p);
    for (var k in patch) s[k] = patch[k];
    setJSON(LS, 'cbp_f_' + p.id, s);
  }
  function shownThisSession(p) { return !!getJSON(SS, 'cbp_fs_' + p.id, false); }
  function frequencyAllows(p) {
    var f = p.frequency || {}; var s = freqState(p); var now = Date.now();
    if (f.stopAfterSubmit && s.submitted) return false;
    if (f.closeCooldownDays > 0 && s.closedAt && now - s.closedAt < f.closeCooldownDays * DAY) return false;
    switch (f.mode) {
      case 'every_visit': return true;
      case 'once_per_session': return !shownThisSession(p);
      case 'once_per_day': return !s.lastShown || now - s.lastShown >= DAY;
      case 'once_per_week': return !s.lastShown || now - s.lastShown >= 7 * DAY;
      case 'once_per_visitor': return !s.lastShown;
      case 'after_visits': return (visitor.visits || 1) >= (f.visits || 1) && !shownThisSession(p);
      default: return !shownThisSession(p);
    }
  }
  function markShown(p) {
    var s = freqState(p);
    saveFreq(p, { lastShown: Date.now(), shows: (s.shows || 0) + 1 });
    setJSON(SS, 'cbp_fs_' + p.id, true);
  }

  // ─── Targeting (mirror of config/popupForms.ts#matchesPages/matchesUtm) ──
  function matchPageRule(rule, href) {
    var value = String(rule.value || '').trim().toLowerCase();
    var full = href.toLowerCase();
    var path = (location.pathname.replace(/\/+$/, '') || '/').toLowerCase();
    var isAbs = value.indexOf('http') === 0;
    var target = isAbs ? full : path;
    var norm = isAbs ? value : (value.replace(/\/+$/, '') || '/');
    switch (rule.operator) {
      case 'equals': return target === norm;
      case 'starts_with': return target.indexOf(norm) === 0;
      case 'contains': return full.indexOf(value) !== -1;
      case 'not_contains': return full.indexOf(value) === -1;
      default: return false;
    }
  }
  function pagesMatch(pages) {
    if (!pages || pages.mode !== 'rules' || !pages.rules || !pages.rules.length) return true;
    var href = location.href;
    var excl = pages.rules.filter(function (r) { return r.operator === 'not_contains'; });
    var incl = pages.rules.filter(function (r) { return r.operator !== 'not_contains'; });
    if (!excl.every(function (r) { return matchPageRule(r, href); })) return false;
    if (!incl.length) return true;
    return pages.match === 'all' ? incl.every(function (r) { return matchPageRule(r, href); }) : incl.some(function (r) { return matchPageRule(r, href); });
  }
  function utmMatch(utm) {
    if (!utm || !utm.rules || !utm.rules.length) return true;
    var test = function (r) {
      var actual = String(session.utm[r.param] || '').toLowerCase(); var exp = String(r.value || '').toLowerCase();
      if (r.operator === 'equals') return actual === exp;
      if (r.operator === 'not_equals') return actual !== exp;
      return actual.indexOf(exp) !== -1;
    };
    return utm.match === 'any' ? utm.rules.some(test) : utm.rules.every(test);
  }
  function audienceMatch(p) {
    var t = p.targeting || {};
    if (!pagesMatch(t.pages)) return false;
    if (t.devices && t.devices.length && t.devices.indexOf(device()) === -1) return false;
    if (t.visitorType === 'new' && visitorType() !== 'new') return false;
    if (t.visitorType === 'returning' && visitorType() !== 'returning') return false;
    if (!utmMatch(t.utm)) return false;
    return true;
  }

  // ─── Styles ──────────────────────────────────────────────────────────────
  var SMALL_CSS = '.cbp-form{grid-template-columns:1fr}.cbp-field.cbp-half{grid-column:span 2}' +
    '.cbp-pos-bottom_left,.cbp-pos-bottom_right{left:12px;right:12px;bottom:12px;width:auto!important}' +
    '.cbp-pos-slide_in{right:12px;left:12px;width:auto!important}.cbp-cd-cell{min-width:48px}' +
    '.cbp-pos-center,.cbp-pos-top_center{width:calc(100% - 24px)!important}';
  var BASE_CSS = [
    ':host{all:initial}',
    '*,*::before,*::after{box-sizing:border-box}',
    '.cbp-layer{position:fixed;inset:0;z-index:2147483000;pointer-events:none;font-family:var(--cbp-font);-webkit-font-smoothing:antialiased}',
    // Host-page rules that match the shadow host (e.g. `* { letter-spacing }`)
    // beat :host and are INHERITED into the shadow tree — so pin every
    // inheritable text property on our own root.
    '.cbp-layer{font-size:16px;font-weight:400;font-style:normal;line-height:1.4;letter-spacing:normal;word-spacing:normal;text-transform:none;text-indent:0;text-align:left;text-shadow:none;white-space:normal;direction:ltr;visibility:visible;cursor:auto;color:var(--cbp-text);font-variant:normal;list-style:none}',
    '.cbp-layer.cbp-abs{position:absolute}',
    '.cbp-overlay{position:absolute;inset:0;pointer-events:auto;animation:cbp-fade .25s ease both}',
    '.cbp-box{position:absolute;pointer-events:auto;display:flex;flex-direction:column;max-width:calc(100% - 24px);max-height:calc(100% - 24px);color:var(--cbp-text);background:var(--cbp-bg);background-size:cover;background-position:center;border-radius:var(--cbp-radius);border:var(--cbp-bw) solid var(--cbp-bc);box-shadow:var(--cbp-shadow);animation-duration:.42s;animation-fill-mode:both;animation-timing-function:cubic-bezier(.2,.8,.2,1)}',
    '.cbp-box:focus{outline:none}',
    '.cbp-scroll{overflow:auto;padding:var(--cbp-pad);display:flex;flex-direction:column;gap:var(--cbp-gap);border-radius:inherit;-webkit-overflow-scrolling:touch}',
    '.cbp-pos-center{top:50%;left:50%;transform:translate(-50%,-50%)}',
    '.cbp-pos-top_center{top:16px;left:50%;transform:translateX(-50%)}',
    '.cbp-pos-bottom_left{bottom:16px;left:16px}',
    '.cbp-pos-bottom_right{bottom:16px;right:16px}',
    '.cbp-pos-slide_in{top:50%;right:16px;transform:translateY(-50%)}',
    '.cbp-pos-fullscreen{inset:0;width:100%!important;height:100%!important;max-width:none;max-height:none;border-radius:0;border:none}',
    '.cbp-pos-fullscreen .cbp-scroll{margin:auto;width:100%;max-width:640px;justify-content:center;min-height:100%}',
    // Animations are written as translate offsets on top of the position
    // transform, so each layout keeps its anchor while animating.
    '@keyframes cbp-fade{from{opacity:0}to{opacity:1}}',
    '@keyframes cbp-zoom{from{opacity:0;scale:.86}to{opacity:1;scale:1}}',
    '@keyframes cbp-up{from{opacity:0;translate:0 36px}to{opacity:1;translate:0 0}}',
    '@keyframes cbp-down{from{opacity:0;translate:0 -36px}to{opacity:1;translate:0 0}}',
    '@keyframes cbp-bounce{0%{opacity:0;scale:.7}55%{opacity:1;scale:1.05}75%{scale:.97}100%{scale:1}}',
    '@keyframes cbp-slide-right{from{opacity:0;translate:60px 0}to{opacity:1;translate:0 0}}',
    '.cbp-anim-fade{animation-name:cbp-fade}.cbp-anim-zoom{animation-name:cbp-zoom}.cbp-anim-slide_up{animation-name:cbp-up}',
    '.cbp-anim-slide_down{animation-name:cbp-down}.cbp-anim-bounce{animation-name:cbp-bounce}.cbp-anim-none{animation:none}',
    '.cbp-pos-slide_in.cbp-anim-fade,.cbp-pos-slide_in.cbp-anim-slide_up,.cbp-pos-slide_in.cbp-anim-slide_down{animation-name:cbp-slide-right}',
    '.cbp-leaving{transition:opacity .18s ease;opacity:0}',
    '@media (prefers-reduced-motion:reduce){.cbp-box,.cbp-overlay{animation:none!important}}',
    // Close button
    '.cbp-close{position:absolute;z-index:2;display:grid;place-items:center;border:none;cursor:pointer;background:transparent;color:var(--cbp-close);font:600 13px/1 var(--cbp-font);padding:0}',
    '.cbp-close:focus-visible{outline:2px solid var(--cbp-accent);outline-offset:2px}',
    '.cbp-close svg{width:18px;height:18px}',
    '.cbp-close-icon{width:32px;height:32px;border-radius:8px}.cbp-close-icon:hover{background:rgba(0,0,0,.06)}',
    '.cbp-close-circle{width:30px;height:30px;border-radius:50%;background:rgba(0,0,0,.08)}.cbp-close-circle:hover{background:rgba(0,0,0,.14)}',
    '.cbp-close-text{height:28px;padding:0 10px;border-radius:7px;text-decoration:underline}',
    '.cbp-close-inside_right{top:10px;right:10px}.cbp-close-inside_left{top:10px;left:10px}',
    '.cbp-close-outside_right{top:-14px;right:-14px;background:#fff;box-shadow:0 2px 10px rgba(0,0,0,.2);width:32px;height:32px;border-radius:50%}',
    // Blocks
    '.cbp-h{margin:0;font-weight:750;line-height:1.2;letter-spacing:-.015em;white-space:pre-line}',
    '.cbp-t{margin:0;line-height:1.55;white-space:pre-line;opacity:.88}',
    '.cbp-img{display:block;max-width:100%;height:auto;border-radius:calc(var(--cbp-radius) * .6)}',
    '.cbp-video{position:relative;width:100%;padding-top:56.25%;border-radius:10px;overflow:hidden;background:#000}',
    '.cbp-video iframe,.cbp-video video{position:absolute;inset:0;width:100%;height:100%;border:0}',
    '.cbp-icon{display:inline-grid;place-items:center;border-radius:50%;background:color-mix(in srgb,var(--cbp-accent) 12%,transparent)}',
    '.cbp-hr{border:none;margin:2px 0}',
    '.cbp-btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;min-height:46px;padding:0 22px;border:none;border-radius:calc(var(--cbp-radius) * .6);background:var(--cbp-accent);color:#fff;font:700 15px/1 var(--cbp-font);cursor:pointer;text-decoration:none;transition:filter .15s,transform .1s}',
    '.cbp-btn:hover{filter:brightness(1.07)}.cbp-btn:active{transform:scale(.985)}',
    '.cbp-btn:focus-visible{outline:2px solid var(--cbp-accent);outline-offset:3px}',
    '.cbp-btn[disabled]{opacity:.65;cursor:progress}',
    '.cbp-full{width:100%}',
    '.cbp-cd{display:flex;flex-direction:column;align-items:center;gap:8px}',
    '.cbp-cd-label{font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:.08em;opacity:.7}',
    '.cbp-cd-row{display:flex;gap:8px}',
    '.cbp-cd-cell{min-width:58px;padding:8px 6px;border-radius:10px;background:color-mix(in srgb,var(--cbp-text) 7%,transparent);text-align:center}',
    '.cbp-cd-num{font-size:22px;font-weight:800;font-variant-numeric:tabular-nums}',
    '.cbp-cd-unit{font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;opacity:.6}',
    // Form
    '.cbp-form{display:grid;grid-template-columns:1fr 1fr;gap:12px}',
    '.cbp-field{grid-column:span 2;display:flex;flex-direction:column;gap:6px;min-width:0}',
    '.cbp-field.cbp-half{grid-column:span 1}',
    '.cbp-label{font-size:13px;font-weight:650;opacity:.9}',
    '.cbp-req{color:#e2483d;margin-left:2px}',
    '.cbp-input{width:100%;min-height:44px;padding:10px 13px;border-radius:calc(var(--cbp-radius) * .5);border:1px solid color-mix(in srgb,var(--cbp-text) 18%,transparent);background:color-mix(in srgb,var(--cbp-bg) 97%,var(--cbp-text));color:var(--cbp-text);font:400 15px/1.3 var(--cbp-font);outline:none;transition:border-color .15s,box-shadow .15s;appearance:none;-webkit-appearance:none}',
    'select.cbp-input{background-image:linear-gradient(45deg,transparent 50%,currentColor 50%),linear-gradient(135deg,currentColor 50%,transparent 50%);background-position:calc(100% - 18px) 50%,calc(100% - 13px) 50%;background-size:5px 5px;background-repeat:no-repeat;padding-right:34px}',
    'textarea.cbp-input{min-height:92px;resize:vertical}',
    '.cbp-input:focus{border-color:var(--cbp-accent);box-shadow:0 0 0 3px color-mix(in srgb,var(--cbp-accent) 20%,transparent)}',
    '.cbp-input[aria-invalid=true]{border-color:#e2483d}',
    '.cbp-choices{display:flex;flex-direction:column;gap:7px}',
    '.cbp-choice{display:flex;align-items:center;gap:9px;font-size:14px;cursor:pointer}',
    '.cbp-choice input{width:17px;height:17px;margin:0;accent-color:var(--cbp-accent)}',
    '.cbp-err{font-size:12px;color:#e2483d;font-weight:600;min-height:0}',
    '.cbp-consent{grid-column:span 2;display:flex;align-items:flex-start;gap:9px;font-size:12.5px;line-height:1.45;opacity:.85}',
    '.cbp-consent input{margin-top:2px;accent-color:var(--cbp-accent)}',
    // "By proceeding, you confirm ... Terms of Service and Privacy Policy" notice
    // (mirrors the dashboard forms' ConsentLine — keep wording/URLs in sync).
    // One line at every popup width: the text scales with the form (cqi) and,
    // when narrow, swaps to the shorter wording.
    '.cbp-legal{grid-column:1/-1;container-type:inline-size;width:100%;text-align:center}',
    '.cbp-legal-text{margin:0;white-space:nowrap;font-size:11.5px;font-size:clamp(9px,2.7cqi,11.5px);line-height:1.6;color:color-mix(in srgb,var(--cbp-text) 62%,transparent)}',
    '.cbp-legal-link{color:color-mix(in srgb,var(--cbp-text) 84%,transparent);text-decoration:underline;text-underline-offset:2px;border-radius:2px}',
    '.cbp-legal-link:hover{color:var(--cbp-accent)}',
    '.cbp-legal-link:focus-visible{outline:2px solid var(--cbp-accent);outline-offset:2px}',
    '.cbp-short{display:none}',
    '@container (max-width:379px){.cbp-legal-text{font-size:clamp(9px,3.5cqi,11px)}.cbp-long{display:none}.cbp-short{display:inline}}',
    // Very narrow (small popup on a small phone): an even shorter opening.
    '.cbp-tiny{display:none}',
    '@container (max-width:249px){.cbp-lead{display:none}.cbp-tiny{display:inline}}',
    '.cbp-hp{position:absolute!important;left:-9999px!important;width:1px;height:1px;opacity:0}',
    '.cbp-submit{grid-column:span 2;margin-top:4px}',
    '.cbp-formerr{grid-column:span 2;font-size:13px;color:#e2483d;font-weight:600;text-align:center}',
    '.cbp-captcha{grid-column:span 2;display:flex;justify-content:center}',
    '.cbp-spinner{width:16px;height:16px;border-radius:50%;border:2px solid rgba(255,255,255,.45);border-top-color:#fff;animation:cbp-spin .7s linear infinite}',
    '@keyframes cbp-spin{to{transform:rotate(360deg)}}',
    '.cbp-success{display:flex;flex-direction:column;align-items:center;text-align:center;gap:14px;padding:12px 0}',
    '.cbp-success-mark{width:56px;height:56px;border-radius:50%;display:grid;place-items:center;background:color-mix(in srgb,#15a35b 14%,transparent);color:#15a35b}',
    '.cbp-success-mark svg{width:28px;height:28px}',
    '.cbp-success p{margin:0;font-size:16px;font-weight:650;line-height:1.5}',
    // Small-screen layout. Written twice: as a container query (so the
    // dashboard's mobile preview frame gets it too) and as a media query
    // for browsers without container queries.
    '.cbp-layer{container:cbp / inline-size}',
    '@container cbp (max-width:600px){' + SMALL_CSS + '}',
    '@media (max-width:600px){' + SMALL_CSS + '}',
  ].join('\n');

  var SIZE_WIDTH = { small: 360, medium: 480, large: 640 };
  var SHADOWS = {
    none: 'none',
    sm: '0 2px 8px rgba(15,18,34,.12)',
    md: '0 10px 30px -8px rgba(15,18,34,.28)',
    lg: '0 28px 70px -18px rgba(15,18,34,.45), 0 2px 6px rgba(15,18,34,.08)',
  };
  var ICONS = {
    gift: 'M20 12v10H4V12M2 7h20v5H2zM12 22V7M12 7H7.5a2.5 2.5 0 1 1 0-5C11 2 12 7 12 7zM12 7h4.5a2.5 2.5 0 1 0 0-5C13 2 12 7 12 7z',
    mail: 'M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2zM22 6l-10 7L2 6',
    star: 'M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z',
    bell: 'M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9M13.73 21a2 2 0 0 1-3.46 0',
    check: 'M20 6L9 17l-5-5',
    rocket: 'M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09zM12 15l-3-3a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.35 22.35 0 0 1-4 2zM9 12H4s.55-3.03 2-4c1.62-1.08 5 0 5 0M12 15v5s3.03-.55 4-2c1.08-1.62 0-5 0-5',
    sparkle: 'M12 3l1.9 5.8L19.7 10.7l-5.8 1.9L12 18.4l-1.9-5.8L4.3 10.7l5.8-1.9L12 3zM19 17l.8 2.2L22 20l-2.2.8L19 23l-.8-2.2L16 20l2.2-.8L19 17z',
    calendar: 'M8 2v4M16 2v4M3 10h18M5 4h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z',
    download: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3',
    tag: 'M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82zM7 7h.01',
    phone: 'M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.13.96.36 1.9.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.91.34 1.85.57 2.81.7A2 2 0 0 1 22 16.92z',
    chat: 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z',
    x: 'M18 6L6 18M6 6l12 12',
    shield: 'M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1zM9 12l2 2 4-4',
  };
  function svg(name, size, color) {
    var ns = 'http://www.w3.org/2000/svg';
    var s = document.createElementNS(ns, 'svg');
    s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('fill', 'none'); s.setAttribute('stroke', color || 'currentColor');
    s.setAttribute('stroke-width', '2'); s.setAttribute('stroke-linecap', 'round'); s.setAttribute('stroke-linejoin', 'round');
    s.setAttribute('aria-hidden', 'true');
    if (size) { s.setAttribute('width', size); s.setAttribute('height', size); }
    var p = document.createElementNS(ns, 'path'); p.setAttribute('d', ICONS[name] || ICONS.star); s.appendChild(p);
    return s;
  }
  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = text;
    return e;
  }
  function hexA(hex, pct) {
    var h = String(hex || '#000').replace('#', '');
    if (h.length === 3) h = h.split('').map(function (c) { return c + c; }).join('');
    var n = parseInt(h.slice(0, 6), 16);
    return 'rgba(' + ((n >> 16) & 255) + ',' + ((n >> 8) & 255) + ',' + (n & 255) + ',' + (pct / 100) + ')';
  }

  // ─── Rendering ───────────────────────────────────────────────────────────
  var EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
  var URLISH_RE = /^(https?:\/\/)?[a-z0-9-]+(\.[a-z0-9-]+)+([/?#].*)?$/i;

  function videoEmbed(url) {
    var m = url.match(/(?:youtube\.com\/(?:watch\?v=|embed\/|shorts\/)|youtu\.be\/)([\w-]{6,})/i);
    if (m) return 'https://www.youtube-nocookie.com/embed/' + m[1];
    m = url.match(/vimeo\.com\/(?:video\/)?(\d+)/i);
    if (m) return 'https://player.vimeo.com/video/' + m[1];
    return null;
  }

  function renderBlock(ctx, b) {
    var d = ctx.design;
    switch (b.type) {
      case 'heading': {
        var h = el('h2', 'cbp-h', b.text || '');
        h.style.fontSize = (b.size || 26) + 'px'; h.style.textAlign = b.align || 'center';
        if (b.color) h.style.color = b.color;
        return h;
      }
      case 'text': {
        var t = el('p', 'cbp-t', b.text || '');
        t.style.fontSize = (b.size || 15) + 'px'; t.style.textAlign = b.align || 'center';
        if (b.color) t.style.color = b.color;
        return t;
      }
      case 'image': {
        if (!b.url) return null;
        var wrap = el('div'); wrap.style.textAlign = b.align || 'center';
        var img = el('img', 'cbp-img'); img.src = b.url; img.alt = b.alt || ''; img.loading = 'lazy';
        img.style.width = (b.width || 100) + '%'; img.style.display = 'inline-block';
        if (b.link) {
          var a = el('a'); a.href = b.link; a.target = '_blank'; a.rel = 'noopener noreferrer'; a.appendChild(img);
          a.addEventListener('click', function () { ctx.engage('image'); });
          wrap.appendChild(a);
        } else wrap.appendChild(img);
        return wrap;
      }
      case 'video': {
        if (!b.url) return null;
        var v = el('div', 'cbp-video'); var src = videoEmbed(b.url);
        if (src) {
          var f = el('iframe'); f.src = src + (b.autoplay ? '?autoplay=1&mute=1' : ''); f.allow = 'autoplay; encrypted-media; picture-in-picture';
          f.setAttribute('allowfullscreen', ''); f.title = 'Video'; v.appendChild(f);
        } else {
          var vid = el('video'); vid.src = b.url; vid.controls = true; vid.playsInline = true;
          if (b.autoplay) { vid.autoplay = true; vid.muted = true; }
          v.appendChild(vid);
        }
        return v;
      }
      case 'icon': {
        var size = b.size || 44;
        var wrap2 = el('div'); wrap2.style.textAlign = b.align || 'center';
        var ic = el('span', 'cbp-icon'); ic.style.width = ic.style.height = Math.round(size * 1.6) + 'px';
        ic.style.color = b.color || d.accentColor;
        ic.appendChild(svg(b.icon, size * 0.7));
        wrap2.appendChild(ic); return wrap2;
      }
      case 'divider': {
        var hr = el('hr', 'cbp-hr'); hr.style.borderTop = (b.thickness || 1) + 'px solid ' + (b.color || '#e4e6ef');
        return hr;
      }
      case 'button': {
        var btn = el(b.action === 'url' ? 'a' : 'button', 'cbp-btn' + (b.fullWidth !== false ? ' cbp-full' : ''), b.text || 'Learn more');
        if (b.bgColor) btn.style.background = b.bgColor;
        if (b.textColor) btn.style.color = b.textColor;
        if (b.action === 'url') {
          btn.href = b.url || '#';
          if (b.newTab) { btn.target = '_blank'; btn.rel = 'noopener noreferrer'; }
          btn.addEventListener('click', function (e) {
            ctx.engage('button', { button: b.text });
            if (ctx.preview) e.preventDefault();
          });
        } else {
          btn.type = 'button';
          btn.addEventListener('click', function () { ctx.engage('button', { button: b.text }); ctx.close('button'); });
        }
        var bw = el('div'); bw.style.textAlign = 'center'; bw.appendChild(btn);
        return bw;
      }
      case 'countdown': return renderCountdown(ctx, b);
      case 'html': {
        var hdiv = el('div'); hdiv.innerHTML = b.html || ''; // sanitised server-side at save
        return hdiv;
      }
      case 'form': return renderForm(ctx, b);
      default: return null;
    }
  }

  function renderCountdown(ctx, b) {
    var end = b.endAt ? new Date(b.endAt).getTime() : 0;
    var box = el('div', 'cbp-cd');
    if (b.label) box.appendChild(el('div', 'cbp-cd-label', b.label));
    var row = el('div', 'cbp-cd-row'); box.appendChild(row);
    var units = [['d', 86400], ['h', 3600], ['m', 60], ['s', 1]];
    var cells = units.map(function (u) {
      var c = el('div', 'cbp-cd-cell'); var n = el('div', 'cbp-cd-num', '00'); c.appendChild(n);
      c.appendChild(el('div', 'cbp-cd-unit', { d: 'Days', h: 'Hours', m: 'Mins', s: 'Secs' }[u[0]]));
      if (b.color) n.style.color = b.color;
      row.appendChild(c); return n;
    });
    function tick() {
      var left = Math.max(0, Math.floor((end - Date.now()) / 1000));
      if (!end || left <= 0) {
        if (b.hideWhenExpired) { box.style.display = 'none'; } else { row.replaceWith(el('div', 'cbp-t', b.expiredText || 'This offer has ended')); }
        return false;
      }
      var rest = left;
      units.forEach(function (u, i) { var v = Math.floor(rest / u[1]); rest -= v * u[1]; cells[i].textContent = (v < 10 ? '0' : '') + v; });
      return true;
    }
    if (tick()) { var iv = setInterval(function () { if (!box.isConnected || !tick()) clearInterval(iv); }, 1000); }
    return box;
  }

  function renderInput(ctx, f) {
    var input;
    var id = 'cbp_' + f.id;
    switch (f.type) {
      case 'message':
        input = el('textarea', 'cbp-input'); input.rows = 4; break;
      case 'dropdown':
      case 'country': {
        input = el('select', 'cbp-input');
        var ph = el('option', null, f.placeholder || 'Select…'); ph.value = ''; input.appendChild(ph);
        var opts = f.type === 'country'
          ? (ctx.popup.countries || []).map(function (c) { return { v: c.iso, l: c.name }; })
          : (f.options || []).map(function (o) { return { v: o, l: o }; });
        opts.forEach(function (o) { var op = el('option', null, o.l); op.value = o.v; input.appendChild(op); });
        if (f.defaultValue) input.value = f.defaultValue;
        break;
      }
      case 'radio':
      case 'checkbox': {
        input = el('div', 'cbp-choices'); input.setAttribute('role', f.type === 'radio' ? 'radiogroup' : 'group');
        var defaults = String(f.defaultValue || '').split(',').map(function (s) { return s.trim(); });
        (f.options || []).forEach(function (o, i) {
          var lab = el('label', 'cbp-choice'); var inp = el('input');
          inp.type = f.type; inp.name = id; inp.value = o; inp.id = id + '_' + i;
          if (defaults.indexOf(o) !== -1) inp.checked = true;
          lab.appendChild(inp); lab.appendChild(el('span', null, o)); input.appendChild(lab);
        });
        break;
      }
      default: {
        input = el('input', 'cbp-input');
        input.type = f.type === 'email' ? 'email' : f.type === 'phone' ? 'tel' : f.type === 'website' ? 'url' : 'text';
        var ac = { first_name: 'given-name', last_name: 'family-name', email: 'email', phone: 'tel', company: 'organization', job_title: 'organization-title', website: 'url' }[f.type];
        if (ac) input.autocomplete = ac;
        if (f.type === 'phone') input.inputMode = 'tel';
        if (f.validation && f.validation.maxLength) input.maxLength = f.validation.maxLength;
      }
    }
    if (input.tagName !== 'DIV') {
      input.id = id; input.name = f.key || f.id;
      if (f.placeholder && input.tagName !== 'SELECT') input.placeholder = f.placeholder;
      if (f.defaultValue && input.tagName !== 'SELECT') input.value = f.defaultValue;
      if (f.required) input.required = true;
    }
    return input;
  }

  function readValue(field, input) {
    if (field.type === 'checkbox') {
      return Array.prototype.slice.call(input.querySelectorAll('input:checked')).map(function (i) { return i.value; });
    }
    if (field.type === 'radio') { var c = input.querySelector('input:checked'); return c ? c.value : ''; }
    return String(input.value || '').trim();
  }

  function validateField(f, value) {
    var empty = Array.isArray(value) ? !value.length : !value;
    if (empty) return f.required ? (f.label + ' is required') : '';
    if (f.type === 'email' && !EMAIL_RE.test(String(value))) return 'Enter a valid email address';
    if (f.type === 'phone') { var dg = String(value).replace(/\D/g, ''); if (dg.length < 6 || dg.length > 16 || /[^\d\s()+.-]/.test(value)) return 'Enter a valid phone number'; }
    if (f.type === 'website' && !URLISH_RE.test(String(value))) return 'Enter a valid website address';
    var v = f.validation || {}; var len = Array.isArray(value) ? value.join(', ').length : String(value).length;
    if (v.minLength && len < v.minLength) return f.label + ' must be at least ' + v.minLength + ' characters';
    if (v.maxLength && len > v.maxLength) return f.label + ' must be at most ' + v.maxLength + ' characters';
    if (v.pattern && typeof value === 'string') {
      try { if (!new RegExp(v.pattern).test(value)) return v.patternMessage || (f.label + ' is not in the expected format'); } catch (e) { /* bad pattern: server decides */ }
    }
    return '';
  }

  function loadCaptcha(provider, cb) {
    var globalName = provider === 'turnstile' ? 'turnstile' : 'grecaptcha';
    if (window[globalName] && window[globalName].render) { cb(); return; }
    var id = 'cbp-captcha-' + provider;
    var existing = document.getElementById(id);
    var done = function () {
      var tries = 0;
      (function wait() { if (window[globalName] && window[globalName].render) cb(); else if (tries++ < 100) setTimeout(wait, 100); })();
    };
    if (existing) { done(); return; }
    var s = document.createElement('script'); s.id = id; s.async = true; s.defer = true;
    s.src = provider === 'turnstile' ? 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit' : 'https://www.google.com/recaptcha/api.js?render=explicit';
    s.onload = done; document.head.appendChild(s);
  }

  // Legal notice shown under every popup form's submit button.
  var LEGAL = { brand: 'Cubigent', terms: 'https://cubigent.com/legal/terms-of-service', privacy: 'https://cubigent.com/legal/privacy-policy' };
  function legalLink(href, long, short) {
    var a = el('a', 'cbp-legal-link');
    a.href = href; a.target = '_blank'; a.rel = 'noopener noreferrer';
    a.title = long + ' (opens in a new tab)';
    if (long === short) a.textContent = long;
    else legalSwap(a, long, short);
    return a;
  }
  function legalSwap(parent, long, short) {
    parent.appendChild(el('span', 'cbp-long', long));
    parent.appendChild(el('span', 'cbp-short', short));
  }
  function renderLegal() {
    var box = el('div', 'cbp-legal'); box.setAttribute('role', 'note');
    var p = el('p', 'cbp-legal-text');
    p.appendChild(el('span', 'cbp-lead', 'By submitting, you agree to '));
    p.appendChild(el('span', 'cbp-tiny', 'You agree to '));
    legalSwap(p, LEGAL.brand + '\u2019s', 'our');
    p.appendChild(document.createTextNode(' '));
    p.appendChild(legalLink(LEGAL.terms, 'Terms of Service', 'Terms'));
    p.appendChild(document.createTextNode(' and '));
    p.appendChild(legalLink(LEGAL.privacy, 'Privacy Policy', 'Privacy Policy'));
    p.appendChild(document.createTextNode('.'));
    box.appendChild(p);
    return box;
  }

  function renderForm(ctx, block) {
    var p = ctx.popup; var fields = (p.fields || []).slice().sort(function (a, b) { return a.order - b.order; });
    var form = el('form', 'cbp-form'); form.noValidate = true;
    var inputs = {}; var errs = {};
    fields.forEach(function (f) {
      var wrap = el('div', 'cbp-field' + (f.width === 'half' ? ' cbp-half' : ''));
      var lab = el('label', 'cbp-label', f.label); lab.htmlFor = 'cbp_' + f.id;
      if (f.required) { var r = el('span', 'cbp-req', '*'); r.setAttribute('aria-hidden', 'true'); lab.appendChild(r); }
      var input = renderInput(ctx, f);
      var err = el('div', 'cbp-err'); err.id = 'cbp_err_' + f.id; err.setAttribute('aria-live', 'polite');
      if (input.tagName !== 'DIV') input.setAttribute('aria-describedby', err.id);
      wrap.appendChild(lab); wrap.appendChild(input); wrap.appendChild(err);
      form.appendChild(wrap);
      inputs[f.id] = input; errs[f.id] = err;
      input.addEventListener('focusin', function () { ctx.formStarted(); });
      input.addEventListener('change', function () { ctx.fieldTouched(f.key); });
      input.addEventListener('blur', function () { if (readValue(f, input).length) ctx.fieldTouched(f.key); }, true);
    });
    var hp = null;
    if (ctx.settings.honeypot) {
      hp = el('input', 'cbp-hp'); hp.type = 'text'; hp.name = 'company_website_url'; hp.tabIndex = -1; hp.autocomplete = 'off';
      hp.setAttribute('aria-hidden', 'true'); form.appendChild(hp);
    }
    var consent = null;
    if (block.consentText) {
      var cl = el('label', 'cbp-consent'); consent = el('input'); consent.type = 'checkbox';
      cl.appendChild(consent); cl.appendChild(el('span', null, block.consentText)); form.appendChild(cl);
    }
    var captchaToken = '';
    var captcha = ctx.settings.captcha;
    if (captcha && captcha.siteKey && !ctx.preview) {
      // CAPTCHA widgets need the light DOM, so they render into a slotted
      // child of the shadow host and are projected into the form here.
      var slot = el('slot'); slot.name = 'cbp-captcha';
      var cwrap = el('div', 'cbp-captcha'); cwrap.appendChild(slot); form.appendChild(cwrap);
      var holder = document.createElement('div'); holder.slot = 'cbp-captcha'; ctx.host.appendChild(holder);
      loadCaptcha(captcha.provider, function () {
        try {
          var api = captcha.provider === 'turnstile' ? window.turnstile : window.grecaptcha;
          api.render(holder, { sitekey: captcha.siteKey, callback: function (t) { captchaToken = t; }, 'expired-callback': function () { captchaToken = ''; } });
        } catch (e) { /* ignore */ }
      });
    }
    var formErr = el('div', 'cbp-formerr'); formErr.setAttribute('role', 'alert');
    var submit = el('button', 'cbp-btn cbp-submit' + (block.fullWidth !== false ? ' cbp-full' : ''), block.submitText || 'Submit');
    submit.type = 'submit';
    if (block.buttonColor) submit.style.background = block.buttonColor;
    if (block.buttonTextColor) submit.style.color = block.buttonTextColor;
    form.appendChild(formErr); form.appendChild(submit); form.appendChild(renderLegal());

    form.addEventListener('submit', function (e) {
      e.preventDefault();
      formErr.textContent = '';
      var data = {}; var firstBad = null;
      fields.forEach(function (f) {
        var v = readValue(f, inputs[f.id]); var msg = validateField(f, v);
        errs[f.id].textContent = msg;
        if (inputs[f.id].tagName !== 'DIV') inputs[f.id].setAttribute('aria-invalid', msg ? 'true' : 'false');
        if (msg && !firstBad) firstBad = inputs[f.id];
        if (!msg && (Array.isArray(v) ? v.length : v)) data[f.id] = v;
      });
      if (consent && block.consentRequired && !consent.checked) { formErr.textContent = 'Please accept to continue'; firstBad = firstBad || consent; }
      if (captcha && captcha.siteKey && !ctx.preview && !captchaToken) { formErr.textContent = 'Please complete the CAPTCHA'; firstBad = firstBad || submit; }
      if (firstBad) { try { firstBad.focus(); } catch (e2) { /* noop */ } return; }

      if (ctx.preview) { ctx.showSuccess(p.success || {}); return; }
      submit.disabled = true; var label = submit.textContent; submit.textContent = '';
      submit.appendChild(el('span', 'cbp-spinner'));
      var body = trackingBase();
      body.key = ctx.key; body.data = data; body.client_submission_id = ctx.displayId;
      body._hp = hp ? hp.value : ''; body._t = Date.now() - ctx.openedAt; body.consent = consent ? consent.checked : undefined;
      body.captcha_token = captchaToken || undefined;
      postJSON(API + '/' + encodeURIComponent(p.id) + '/submit', body).then(function (r) {
        submit.disabled = false; submit.textContent = label;
        if (r.status === 201 || r.status === 200) { ctx.submitted = true; saveFreq(p, { submitted: Date.now() }); ctx.showSuccess((r.body && r.body.success) || p.success || {}); return; }
        if (r.status === 422 && r.body && r.body.errors) {
          var focused = false;
          Object.keys(r.body.errors).forEach(function (fid) {
            if (errs[fid]) { errs[fid].textContent = r.body.errors[fid]; if (!focused && inputs[fid].focus) { inputs[fid].focus(); focused = true; } }
          });
          formErr.textContent = r.body.errors._consent ? 'Please accept to continue' : (r.body.message || '');
          return;
        }
        formErr.textContent = (r.body && r.body.message) || 'Something went wrong. Please try again.';
      }).catch(function () {
        submit.disabled = false; submit.textContent = label;
        formErr.textContent = 'Network error — please try again.';
      });
    });
    return form;
  }

  /**
   * Builds the popup DOM inside `host`'s shadow root.
   * opts: { preview, position: 'fixed'|'absolute', settings, key, onClose }
   */
  function mount(host, popup, opts) {
    opts = opts || {};
    var d = popup.design || {};
    var root = host.shadowRoot || host.attachShadow({ mode: 'open' });
    while (root.firstChild) root.removeChild(root.firstChild);
    var style = el('style'); style.textContent = BASE_CSS; root.appendChild(style);

    var layer = el('div', 'cbp-layer' + (opts.position === 'absolute' ? ' cbp-abs' : ''));
    layer.style.setProperty('--cbp-font', d.fontFamily && d.fontFamily !== 'inherit' ? d.fontFamily : "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif");
    layer.style.setProperty('--cbp-text', d.textColor || '#1a1d29');
    layer.style.setProperty('--cbp-bg', d.bgColor || '#fff');
    layer.style.setProperty('--cbp-accent', d.accentColor || '#6d54f4');
    layer.style.setProperty('--cbp-radius', (d.radius != null ? d.radius : 16) + 'px');
    layer.style.setProperty('--cbp-bw', (d.borderWidth || 0) + 'px');
    layer.style.setProperty('--cbp-bc', d.borderColor || 'transparent');
    layer.style.setProperty('--cbp-shadow', SHADOWS[d.shadow] || SHADOWS.lg);
    layer.style.setProperty('--cbp-pad', (d.padding != null ? d.padding : 28) + 'px');
    layer.style.setProperty('--cbp-gap', (d.spacing != null ? d.spacing : 14) + 'px');
    layer.style.setProperty('--cbp-close', (d.close && d.close.color) || '#6b7085');
    root.appendChild(layer);

    var ctx = {
      popup: popup, design: d, host: host, preview: !!opts.preview, settings: opts.settings || SETTINGS, key: opts.key || KEY,
      displayId: uid('d'), openedAt: Date.now(), engaged: false, started: false, submitted: false, touched: {},
    };
    ctx.engage = function (what, meta) {
      if (ctx.engaged) return; ctx.engaged = true;
      track(popup, 'engaged', { trigger: what, button: meta && meta.button });
    };
    ctx.formStarted = function () {
      ctx.engage('form');
      if (ctx.started) return; ctx.started = true; track(popup, 'form_started');
    };
    ctx.fieldTouched = function (key) {
      if (ctx.touched[key]) return; ctx.touched[key] = true; track(popup, 'field_interaction', { field: key });
    };

    var layout = d.layout || 'center';
    if (d.overlay && layout !== 'fullscreen') {
      var ov = el('div', 'cbp-overlay'); ov.style.background = hexA(d.overlayColor || '#0f1222', d.overlayOpacity != null ? d.overlayOpacity : 55);
      if (!d.close || d.close.closeOnOverlay !== false) ov.addEventListener('click', function () { ctx.close('overlay'); });
      layer.appendChild(ov);
    }
    var box = el('div', 'cbp-box cbp-pos-' + layout + ' cbp-anim-' + (d.animation || 'fade'));
    box.setAttribute('role', 'dialog'); box.setAttribute('aria-modal', d.overlay ? 'true' : 'false');
    var heading = (popup.content && popup.content.blocks || []).filter(function (b) { return b.type === 'heading'; })[0];
    box.setAttribute('aria-label', heading ? heading.text : 'Popup');
    var width = d.size === 'custom' ? (d.width || 480) : (SIZE_WIDTH[d.size] || 480);
    if (layout !== 'fullscreen') box.style.width = width + 'px';
    if (d.size === 'custom' && d.height) box.style.height = d.height + 'px';
    if (d.bgImage) box.style.backgroundImage = 'url("' + String(d.bgImage).replace(/"/g, '%22') + '")';
    if (layout === 'fullscreen') box.style.background = d.bgImage ? 'center/cover no-repeat url("' + String(d.bgImage).replace(/"/g, '%22') + '")' : (d.bgColor || '#fff');
    box.addEventListener('pointerdown', function (e) {
      if (e.target && e.target.closest && e.target.closest('.cbp-close')) return; // closing isn't engaging
      ctx.engage('click');
    });

    var scroll = el('div', 'cbp-scroll'); box.appendChild(scroll);
    (popup.content && popup.content.blocks || []).forEach(function (b) {
      var node = renderBlock(ctx, b); if (node) scroll.appendChild(node);
    });

    var c = d.close || {};
    if (c.show !== false) {
      var cb = el('button', 'cbp-close cbp-close-' + (c.style || 'icon') + ' cbp-close-' + (c.position || 'inside_right'));
      cb.type = 'button'; cb.setAttribute('aria-label', 'Close');
      if (c.style === 'text') cb.textContent = 'Close'; else cb.appendChild(svg('x'));
      cb.addEventListener('click', function (e) { e.stopPropagation(); ctx.close('button'); });
      box.appendChild(cb);
    }
    layer.appendChild(box);

    ctx.showSuccess = function (s) {
      var action = s.action || 'message';
      if (action === 'close') { ctx.close('submitted'); return; }
      while (scroll.firstChild) scroll.removeChild(scroll.firstChild);
      var wrap = el('div', 'cbp-success');
      var mark = el('div', 'cbp-success-mark'); mark.appendChild(svg('check')); wrap.appendChild(mark);
      wrap.appendChild(el('p', null, s.message || 'Thank you!'));
      if (action === 'download' && s.downloadUrl) {
        var dl = el('a', 'cbp-btn', s.downloadLabel || 'Download'); dl.href = s.downloadUrl; dl.target = '_blank'; dl.rel = 'noopener noreferrer';
        dl.setAttribute('download', ''); wrap.appendChild(dl);
      }
      scroll.appendChild(wrap);
      if (action === 'redirect' && s.redirectUrl && !ctx.preview) {
        setTimeout(function () { window.location.href = s.redirectUrl; }, 1200);
      } else if (s.autoCloseSeconds > 0 && !ctx.preview) {
        setTimeout(function () { ctx.close('submitted'); }, s.autoCloseSeconds * 1000);
      }
    };

    ctx.close = function (reason) {
      if (ctx.closed) return; ctx.closed = true;
      if (reason !== 'submitted') {
        if (ctx.started && !ctx.submitted) track(popup, 'abandoned', { trigger: reason });
        track(popup, 'closed', { trigger: reason });
        if (!ctx.preview) saveFreq(popup, { closedAt: Date.now() });
      }
      document.removeEventListener('keydown', onKey, true);
      layer.classList.add('cbp-leaving');
      setTimeout(function () { if (opts.onClose) opts.onClose(reason); }, 180);
    };
    function onKey(e) {
      if ((e.key === 'Escape' || e.key === 'Esc') && (!d.close || d.close.closeOnEsc !== false)) ctx.close('esc');
      if (e.key === 'Tab' && d.overlay) trapFocus(e);
    }
    function trapFocus(e) {
      var f = box.querySelectorAll('a[href],button:not([disabled]),input:not(.cbp-hp),select,textarea,[tabindex]:not([tabindex="-1"])');
      if (!f.length) return;
      var first = f[0]; var last = f[f.length - 1]; var active = root.activeElement;
      if (e.shiftKey && active === first) { e.preventDefault(); last.focus(); } else if (!e.shiftKey && active === last) { e.preventDefault(); first.focus(); }
    }
    if (!opts.static) {
      document.addEventListener('keydown', onKey, true);
      // Move focus to the dialog itself (not the first input): screen readers
      // announce it and Tab continues inside it, but no mobile keyboard pops
      // up and — importantly — no focusin fires on a field, so opening the
      // popup is never counted as the visitor engaging or starting the form.
      setTimeout(function () {
        box.setAttribute('tabindex', '-1');
        try { box.focus({ preventScroll: true }); } catch (e) { /* noop */ }
      }, 60);
    }
    return ctx;
  }

  // ─── Display manager ─────────────────────────────────────────────────────
  var current = null; // { popup, host, ctx }
  var lastFocus = null;
  function show(popup, how) {
    if (current) return false; // one popup at a time
    var host = document.createElement('div');
    host.setAttribute('data-cubigent-popup-host', popup.slug || popup.id);
    host.style.cssText = 'all:initial;position:static;display:block;';
    (document.body || document.documentElement).appendChild(host);
    lastFocus = document.activeElement;
    var ctx = mount(host, popup, {
      settings: SETTINGS,
      onClose: function () {
        if (host.parentNode) host.parentNode.removeChild(host);
        current = null;
        try { if (lastFocus && lastFocus.focus) lastFocus.focus(); } catch (e) { /* noop */ }
      },
    });
    current = { popup: popup, host: host, ctx: ctx };
    if (how !== 'forced') markShown(popup);
    track(popup, 'viewed', { trigger: how });
    return true;
  }

  // Beacon an `abandoned` if the visitor leaves mid-form.
  window.addEventListener('pagehide', function () {
    if (current && current.ctx.started && !current.ctx.submitted && !current.ctx.closed) {
      track(current.popup, 'abandoned', { trigger: 'unload' }, true);
    }
  });

  var clickBindings = []; // { selector, popup, preventDefault } — button/element click triggers
  document.addEventListener('click', function (e) {
    var target = e.target;
    if (!target || !target.closest) return;
    for (var i = 0; i < clickBindings.length; i++) {
      var b = clickBindings[i]; var hit = null;
      try { hit = target.closest(b.selector); } catch (err) { continue; }
      if (hit) {
        if (b.preventDefault) e.preventDefault();
        show(b.popup, 'click');
        return;
      }
    }
  }, true);

  function armExitIntent(p, tc, fire) {
    var armedAt = Date.now() + (tc.minTimeOnPage || 0) * 1000;
    if (device() === 'desktop' && tc.desktop !== false) {
      var onOut = function (e) {
        if (Date.now() < armedAt) return;
        if (!e.relatedTarget && e.clientY <= 0) { document.removeEventListener('mouseout', onOut); fire(); }
      };
      document.addEventListener('mouseout', onOut);
      return;
    }
    // Mobile: no cursor, so use the configured fallback (handover §9.4).
    if (tc.mobileFallback === 'time_delay') { setTimeout(fire, (tc.mobileDelay || 20) * 1000); return; }
    if (tc.mobileFallback === 'scroll_up') {
      var maxY = 0; var lastY = window.scrollY; var lastT = Date.now();
      var onScroll = function () {
        var y = window.scrollY; var now = Date.now();
        maxY = Math.max(maxY, y);
        var doc = document.documentElement; var depth = maxY / Math.max(1, doc.scrollHeight - window.innerHeight);
        // A fast flick back up after reading a third of the page.
        if (Date.now() >= armedAt && depth > 0.3 && lastY - y > 120 && now - lastT < 350) { window.removeEventListener('scroll', onScroll); fire(); return; }
        if (now - lastT > 350) { lastY = y; lastT = now; }
      };
      window.addEventListener('scroll', onScroll, { passive: true });
    }
  }

  function arm(p) {
    var r = p.displayRules || {}; var tc = r.triggerConfig || {};
    var fire = function () { if (frequencyAllows(p) && audienceMatch(p)) show(p, r.trigger); };
    switch (r.trigger) {
      case 'page_load':
        if (document.readyState === 'complete') setTimeout(fire, 300); else window.addEventListener('load', function () { setTimeout(fire, 300); });
        break;
      case 'time_delay': {
        var secs = Number(tc.value) * (tc.unit === 'minutes' ? 60 : 1);
        if (secs > 0) setTimeout(fire, secs * 1000);
        break;
      }
      case 'scroll_depth': {
        var pct = Math.min(100, Math.max(1, Number(tc.percentage) || 50));
        var onScroll = function () {
          var doc = document.documentElement;
          var scrollable = Math.max(1, doc.scrollHeight - window.innerHeight);
          var depth = scrollable <= 1 ? 100 : (window.scrollY / scrollable) * 100;
          if (depth >= pct) { window.removeEventListener('scroll', onScroll); fire(); }
        };
        window.addEventListener('scroll', onScroll, { passive: true }); setTimeout(onScroll, 500);
        break;
      }
      case 'exit_intent': armExitIntent(p, tc, fire); break;
      case 'button_click': {
        // Explicit clicks always open (the visitor asked for it) — frequency
        // rules don't apply to click triggers.
        var sel = tc.mode === 'element_id' ? '#' + (window.CSS && CSS.escape ? CSS.escape(tc.value) : tc.value)
          : tc.mode === 'css_selector' ? tc.value
          : '[data-cubigent-popup="' + p.slug + '"]';
        if (sel) clickBindings.push({ selector: sel, popup: p, preventDefault: tc.preventDefault !== false });
        break;
      }
      case 'element_click':
        if (tc.selector) clickBindings.push({ selector: tc.selector, popup: p, preventDefault: !!tc.preventDefault });
        break;
      default: break;
    }
  }

  var POPUPS = [];
  function init() {
    if (!KEY || !API || PREVIEW_ONLY) return;
    var forced = null;
    try { forced = new URLSearchParams(location.search).get('cubigent_popup'); } catch (e) { forced = null; }
    var q = '?key=' + encodeURIComponent(KEY) + '&url=' + encodeURIComponent(location.href) + '&device=' + encodeURIComponent(device());
    getJSONFrom(API + '/config' + q).then(function (res) {
      if (res.settings) SETTINGS = res.settings;
      POPUPS = res.popups || [];
      POPUPS.forEach(function (p) {
        // Page/device/visitor/UTM targeting applies to every trigger;
        // frequency is checked when the trigger fires (see arm()).
        if (audienceMatch(p)) arm(p);
      });
      if (forced) openBySlug(forced, 'forced');
    }).catch(function () { /* never break the host page */ });
  }
  // Publishing option "Trigger Button" (handover §20): any element with
  // data-cubigent-popup="<slug>" opens that popup, whatever its trigger.
  document.addEventListener('click', function (e) {
    var t = e.target && e.target.closest ? e.target.closest('[data-cubigent-popup]') : null;
    if (!t || current) return;
    var slug = t.getAttribute('data-cubigent-popup');
    var p = POPUPS.filter(function (x) { return x.slug === slug; })[0];
    if (p) { e.preventDefault(); show(p, 'click'); }
  });

  function openBySlug(slug, how) {
    var p = POPUPS.filter(function (x) { return x.slug === slug; })[0];
    if (p) { show(p, how || 'api'); return; }
    getJSONFrom(API + '/share/' + encodeURIComponent(slug)).then(function (res) {
      if (res.settings) SETTINGS = res.settings;
      if (res.key && !KEY) KEY = res.key;
      if (res.popup) { POPUPS.push(res.popup); show(res.popup, how || 'api'); }
    }).catch(function () {});
  }

  // ─── Public API ──────────────────────────────────────────────────────────
  window.CubigentPopups = {
    __loaded: true,
    version: VERSION,
    open: function (slug) { openBySlug(String(slug)); },
    close: function () { if (current) current.ctx.close('api'); },
    /** Static render for the dashboard canvas. Returns a cleanup function. */
    renderPreview: function (container, popup, opts) {
      opts = opts || {};
      var host = container.__cbpHost;
      if (!host) {
        host = document.createElement('div');
        // isolation keeps the popup's max z-index inside the preview frame,
        // so dashboard modals/menus still stack above it.
        host.style.cssText = 'position:absolute;inset:0;isolation:isolate;z-index:0;';
        container.appendChild(host); container.__cbpHost = host;
      }
      var p = JSON.parse(JSON.stringify(popup)); p.__preview = true; p.id = p.id || 'preview';
      if (opts.noAnimation) { p.design = p.design || {}; p.design.animation = 'none'; }
      mount(host, p, { preview: true, static: true, position: 'absolute', settings: { honeypot: false, captcha: null, tracking: { enabled: false } }, onClose: opts.onClose || function () {} });
      return function () { if (host.parentNode) host.parentNode.removeChild(host); container.__cbpHost = null; };
    },
    /** Interactive preview over the current page (dashboard "Preview"). */
    openPreview: function (popup, opts) {
      opts = opts || {};
      var host = document.createElement('div'); document.body.appendChild(host);
      var p = JSON.parse(JSON.stringify(popup)); p.__preview = true; p.id = p.id || 'preview';
      mount(host, p, { preview: true, settings: { honeypot: false, captcha: null, tracking: { enabled: false } }, onClose: function () { if (host.parentNode) host.parentNode.removeChild(host); if (opts.onClose) opts.onClose(); } });
    },
    /** Share page: fetch one popup by slug and open it (ignores targeting). */
    openShared: function (slug, api) { if (api) API = api; openBySlug(slug, 'forced'); },
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
