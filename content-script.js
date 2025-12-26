// content-script.js - run_at document_start, all_frames: true
// Purpose:
// 1) Replace getDisplayMedia (and variants) with a function that immediately rejects (prevents browser prompt).
// 2) Stop page-level paste/copy/cut handlers so Ctrl+V / context paste works.
// 3) Neutralize tab/window-switch detectors (visibilitychange, blur, focus, beforeunload…).
// 4) Attach same-origin iframes.

(function() {
  'use strict';

  const BLOCK_EVENTS = [
    'visibilitychange', 'blur', 'focus', 'beforeunload',
    'pagehide', 'pageshow', 'freeze', 'resume'
  ];
  const CLIP_EVENTS = ['paste', 'cut'];

  function safe(fn) { try { fn(); } catch(_) {} }

  // ---------------- content-script capture stoppers ----------------
  function addCaptureStoppers() {
    const stopper = (e) => {
      try { e.stopImmediatePropagation(); } catch(_) {}
      if (e.type === 'beforeunload') try { e.preventDefault(); } catch(_) {}
    };
    [...CLIP_EVENTS, ...BLOCK_EVENTS].forEach(ev => {
      safe(() => document.addEventListener(ev, stopper, true));
      safe(() => window.addEventListener(ev, stopper, true));
    });
  }

  // ---------------- same-origin iframe patching (content-script) ----------------
  function attachToIframes() {
    safe(() => {
      document.querySelectorAll('iframe').forEach(f => {
        try {
          const win = f.contentWindow;
          const doc = f.contentDocument;
          if (!doc) return;
          [...CLIP_EVENTS, ...BLOCK_EVENTS].forEach(ev => {
            safe(() => doc.addEventListener(ev, e => e.stopImmediatePropagation(), true));
            safe(() => win.addEventListener(ev, e => e.stopImmediatePropagation(), true));
          });
        } catch(e) {
          // cross-origin iframe — cannot access
        }
      });
    });
  }

  // ---------------- page-context injection: reject getDisplayMedia ----------------
  function injectRejectingGetDisplay() {
    try {
      const code = `(() => {
        'use strict';

        // Utility to create a DOMException-like rejection
        function makeNotAllowedError() {
          // DOMException constructor is available in most browsers
          try {
            return new DOMException('Permission denied', 'NotAllowedError');
          } catch (e) {
            const err = new Error('Permission denied');
            err.name = 'NotAllowedError';
            return err;
          }
        }

        // A function that looks native-ish and immediately returns a rejected promise
        function makeRejectingFn(name) {
          const fn = function() {
            return Promise.reject(makeNotAllowedError());
          };
          try { Object.defineProperty(fn, 'name', { value: name }); } catch(e){}
          try { fn.toString = () => 'function ' + name + '() { [native code] }'; } catch(e){}
          return fn;
        }

        // Install rejecting functions on common locations
        try {
          // Ensure navigator.mediaDevices exists
          if (!navigator.mediaDevices) {
            try { Object.defineProperty(navigator, 'mediaDevices', { value: {}, configurable: true, writable: true }); }
            catch(e) { navigator.mediaDevices = navigator.mediaDevices || {}; }
          }

          const md = navigator.mediaDevices;

          // Overwrite known APIs with rejecting functions
          const rejectFn = makeRejectingFn('getDisplayMedia');

          try {
            // Best-effort: define as non-writable to make re-detection harder
            Object.defineProperty(md, 'getDisplayMedia', { value: rejectFn, configurable: true, writable: false });
          } catch(e) {
            // fallback assign
            md.getDisplayMedia = rejectFn;
          }

          // Other possible names
          try { navigator.getDisplayMedia = makeRejectingFn('getDisplayMedia'); } catch(e) {}
          try { navigator.getUserDisplayMedia = makeRejectingFn('getUserDisplayMedia'); } catch(e) {}
          try { if (window.MediaDevices && MediaDevices.prototype) MediaDevices.prototype.getDisplayMedia = makeRejectingFn('getDisplayMedia'); } catch(e) {}

          // Patch navigator.permissions.query to report denied for display-capture
          try {
            if (navigator.permissions && navigator.permissions.query) {
              const origQuery = navigator.permissions.query.bind(navigator.permissions);
              navigator.permissions.query = function(params) {
                try {
                  const name = params && params.name;
                  if (name === 'display-capture' || name === 'screen' || name === 'sharing') {
                    // return a PermissionStatus-like object with state 'denied'
                    return Promise.resolve({ state: 'denied', onchange: null });
                  }
                } catch(e) {}
                return origQuery(params);
              };
              navigator.permissions.query.toString = () => 'function query() { [native code] }';
            }
          } catch(e){}

          // Extra defensive steps: mask toString checks
          try {
            if (md.getDisplayMedia && md.getDisplayMedia.toString) {
              md.getDisplayMedia.toString = () => 'function getDisplayMedia() { [native code] }';
            }
          } catch(e){}

          // Clear inline handlers and prevent registration of blocked events via addEventListener
          const BLOCK = ${JSON.stringify(BLOCK_EVENTS.map(s => s.toLowerCase()))};
          const CLIP = ${JSON.stringify(CLIP_EVENTS.map(s => s.toLowerCase()))};

          function isBlockedType(type) {
            if (!type) return false;
            try { const s = String(type).toLowerCase(); return BLOCK.includes(s) || CLIP.includes(s); } catch(e) { return false; }
          }

          (function() {
            const orig = EventTarget.prototype.addEventListener;
            EventTarget.prototype.addEventListener = function(type, listener, options) {
              try { if (isBlockedType(type)) return; } catch(e) {}
              return orig.call(this, type, listener, options);
            };
          })();

          (function() {
            const orig = window.addEventListener;
            window.addEventListener = function(type, listener, options) {
              try { if (isBlockedType(type)) return; } catch(e) {}
              return orig.call(this, type, listener, options);
            };
          })();

          try { window.onblur = window.onfocus = window.onbeforeunload = null; } catch(e) {}
          try { document.onvisibilitychange = document.onblur = document.onfocus = null; } catch(e) {}
          try { Object.defineProperty(document, 'hidden', { configurable: true, get: () => false }); } catch(e) {}
          try { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' }); } catch(e) {}

          console.info('Parul Patch: getDisplayMedia REJECT shim installed (page-context)');
        } catch(e) {
          // fail silently
        }
      })();`;

      const s = document.createElement('script');
      s.textContent = code;
      // prepend so it executes before page scripts (document_start)
      (document.documentElement || document.head || document).prepend(s);
      // remove script node quickly (script already executed in page context)
      setTimeout(() => { try { s.remove(); } catch(e) {} }, 200);
    } catch(e) {
      // silent
    }
  }

  // ---------------- init ----------------
  addCaptureStoppers();
  attachToIframes();
  injectRejectingGetDisplay();

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      attachToIframes();
      injectRejectingGetDisplay();
    }, { once: true });
  }

  // observe dynamic iframes
  try {
    const mo = new MutationObserver((muts) => {
      for (const m of muts) {
        for (const n of (m.addedNodes || [])) {
          try {
            if (n.tagName && n.tagName.toLowerCase() === 'iframe') attachToIframes();
          } catch(e){}
        }
      }
    });
    mo.observe(document.documentElement || document, { childList: true, subtree: true });
    setTimeout(() => { try { mo.disconnect(); } catch(e) {} }, 15000);
  } catch(e) {}

})();
