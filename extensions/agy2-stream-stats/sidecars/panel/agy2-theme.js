// Live Antigravity 2 Theme & Reactive CSS Token Synchronizer
(function () {
  const GOOGLE_FONTS_HREF =
    'https://fonts.googleapis.com/css2?family=Google+Sans:ital,wght@0,400..700;1,400..700&family=Google+Sans+Code:ital,wght@0,300..800;1,300..800&family=Google+Sans+Flex:ROND,opsz,slnt,wdth,wght@0..100,6..144,-10..0,92..100,100..1000&family=Inter:ital,opsz,wght@0,14..32,100..900;1,14..32,100..900&display=swap';

  const VSCODE_PROMOTE_MAP = [
    ['--background', ['--vscode-editor-background']],
    ['--foreground', ['--vscode-foreground']],
    ['--primary', ['--vscode-button-background', '--vscode-focusBorder']],
    ['--primary-foreground', ['--vscode-button-foreground']],
    ['--sidebar', ['--vscode-editorGroupHeader-tabsBackground', '--vscode-sideBar-background']],
    ['--card', ['--vscode-editorWidget-background', '--vscode-textCodeBlock-background']],
    ['--border', ['--vscode-widget-border', '--vscode-input-border']],
    ['--secondary', ['--vscode-button-secondaryBackground', '--vscode-input-background']],
    ['--muted-foreground', ['--vscode-descriptionForeground']],
    ['--placeholder', ['--vscode-disabledForeground']],
    ['--error', ['--vscode-errorForeground']],
    ['--warning', ['--vscode-editorWarning-foreground']],
    ['--link', ['--vscode-textLink-foreground']],
    ['--success', ['--vscode-terminal-ansiGreen']],
    ['--editor-font-family', ['--vscode-editor-font-family']],
  ];

  const listeners = new Set();
  const hostWrittenProps = new Set();
  const promotedProps = new Set();
  let lastThemeIsDark = null;
  let lastThemeSignature = '';
  let explicitThemeLock = false;
  let applyingCount = 0;

  function parseSimpleRgb(str) {
    if (!str || typeof str !== 'string') return null;
    const s = str.trim();
    const hex3 = /^#([0-9a-f]{3})$/i.exec(s);
    if (hex3) {
      return [
        parseInt(hex3[1][0] + hex3[1][0], 16),
        parseInt(hex3[1][1] + hex3[1][1], 16),
        parseInt(hex3[1][2] + hex3[1][2], 16),
      ];
    }
    const hex6 = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(s);
    if (hex6) {
      return [
        parseInt(hex6[1].slice(0, 2), 16),
        parseInt(hex6[1].slice(2, 4), 16),
        parseInt(hex6[1].slice(4, 6), 16),
      ];
    }
    const rgb = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i.exec(s);
    if (rgb) {
      return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])];
    }
    const srgb = /^color\(\s*srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)/i.exec(s);
    if (srgb) {
      return [Number(srgb[1]) * 255, Number(srgb[2]) * 255, Number(srgb[3]) * 255];
    }
    return null;
  }

  function resolveCssColor(expr, fallback) {
    if (!expr || typeof expr !== 'string') return fallback || '';
    const trimmed = expr.trim();
    if (!trimmed) return fallback || '';
    if (parseSimpleRgb(trimmed)) return trimmed;
    try {
      const probe = document.createElement('span');
      probe.style.cssText = 'position:absolute;width:0;height:0;opacity:0;pointer-events:none;display:none';
      probe.style.color = trimmed;
      document.documentElement.appendChild(probe);
      const resolved = getComputedStyle(probe).color;
      probe.remove();
      if (resolved) return resolved;
    } catch (err) {
      console.warn('[agy2-theme] resolveCssColor failed:', err);
    }
    return fallback || trimmed;
  }

  function resolveCssColorRgb(expr) {
    const simple = parseSimpleRgb(expr);
    if (simple) return simple;
    const resolved = resolveCssColor(expr, '');
    return parseSimpleRgb(resolved);
  }

  function luminanceFromRgb(rgb) {
    if (!rgb) return null;
    const toLin = (c) => {
      const n = Math.min(255, Math.max(0, c)) / 255;
      return n <= 0.04045 ? n / 12.92 : Math.pow((n + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * toLin(rgb[0]) + 0.7152 * toLin(rgb[1]) + 0.0722 * toLin(rgb[2]);
  }

  function inferIsDark(themeType, vars) {
    const t = String(themeType || '').trim().toLowerCase();
    if (t === 'light' || t === 'hclight' || t === 'hc-light' || t === 'vs') return false;
    if (t === 'dark' || t === 'hcdark' || t === 'hc-dark' || t === 'hc-black' || t === 'vs-dark') return true;

    const root = document.documentElement;
    const styleBg =
      (vars && (vars['--background'] || vars['--vscode-editor-background'])) ||
      root.style.getPropertyValue('--background').trim() ||
      root.style.getPropertyValue('--vscode-editor-background').trim();
    if (styleBg) {
      const lum = luminanceFromRgb(resolveCssColorRgb(styleBg));
      if (lum !== null) return lum < 0.34;
    }
    try {
      return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
    } catch (err) {
      console.warn('[agy2-theme] matchMedia failed:', err);
      return true;
    }
  }

  function injectHostFonts() {
    try {
      const head = document.head;
      if (!head || head.querySelector('link[data-host-fonts]')) return;
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.setAttribute('data-host-fonts', '');
      link.href = GOOGLE_FONTS_HREF;
      link.onerror = () => link.remove();
      head.appendChild(link);
    } catch (err) {
      console.warn('[agy2-theme] injectHostFonts failed:', err);
    }
  }

  function notifyListeners(meta) {
    for (const cb of listeners) {
      try {
        cb(meta);
      } catch (err) {
        console.warn('[agy2-theme] Theme listener callback failed:', err);
      }
    }
  }

  function applyTheme(isDark, incomingVars, themeLabel, themeType) {
    const root = document.documentElement;
    const mode = isDark ? 'dark' : 'light';
    const hasIncoming = incomingVars && typeof incomingVars === 'object';
    const vars = hasIncoming ? incomingVars : {};

    applyingCount += 1;
    try {
      root.classList.toggle('dark', isDark);
      root.classList.toggle('light', !isDark);
      root.classList.toggle('theme-dark', isDark);
      root.classList.toggle('theme-light', !isDark);
      root.dataset.agyThemeMode = mode;
      if (themeLabel) root.dataset.agyThemeLabel = themeLabel;
      if (themeType && /hc/i.test(String(themeType))) {
        root.dataset.agyContrast = 'high';
      } else if (themeType) {
        delete root.dataset.agyContrast;
      }
      root.style.colorScheme = mode;

      if (hasIncoming) {
        // Clear stale properties from previous theme-change payloads when absent in the new one
        for (const prevKey of hostWrittenProps) {
          if (!Object.prototype.hasOwnProperty.call(vars, prevKey)) {
            root.style.removeProperty(prevKey);
          }
        }
        hostWrittenProps.clear();

        for (const prevPromo of promotedProps) {
          root.style.removeProperty(prevPromo);
        }
        promotedProps.clear();

        // Apply incoming host CSS variables inline on :root
        for (const [k, v] of Object.entries(vars)) {
          if (typeof v === 'string' && v.trim()) {
            root.style.setProperty(k, v.trim());
            hostWrittenProps.add(k);
          }
        }

        // Promote missing core semantic variables when host only provides --vscode-* keys
        for (const [targetKey, aliasKeys] of VSCODE_PROMOTE_MAP) {
          if (Object.prototype.hasOwnProperty.call(vars, targetKey) && String(vars[targetKey] || '').trim()) {
            continue;
          }
          for (const alias of aliasKeys) {
            const val = vars[alias] || root.style.getPropertyValue(alias).trim();
            if (val && typeof val === 'string') {
              root.style.setProperty(targetKey, val.trim());
              promotedProps.add(targetKey);
              break;
            }
          }
        }
      }

      const syncBody = () => {
        if (!document.body) return;
        document.body.setAttribute('data-agy-theme', themeLabel || 'host');
        document.body.setAttribute('data-agy-font', 'google-sans');
        document.body.classList.toggle('dark', isDark);
        document.body.classList.toggle('light', !isDark);
        document.body.classList.toggle('theme-dark', isDark);
        document.body.classList.toggle('theme-light', !isDark);
      };
      if (document.body) syncBody();
      else document.addEventListener('DOMContentLoaded', syncBody, { once: true });

      const sig = `${mode}|${root.style.getPropertyValue('--background')}|${root.style.getPropertyValue('--primary')}|${root.style.getPropertyValue('--card')}`;
      if (lastThemeIsDark !== isDark || hasIncoming || sig !== lastThemeSignature) {
        lastThemeIsDark = isDark;
        lastThemeSignature = sig;
        notifyListeners({ isDark, mode, themeLabel });
      }
    } finally {
      applyingCount -= 1;
    }
  }

  let initDark = inferIsDark(undefined, null);
  try {
    const params = new URLSearchParams(window.location.search);
    const qt = params.get('theme');
    if (qt === 'light') {
      initDark = false;
      explicitThemeLock = true;
    } else if (qt === 'dark') {
      initDark = true;
      explicitThemeLock = true;
    }
    const initVars = {};
    if (params.get('bg')) initVars['--background'] = params.get('bg');
    if (params.get('primary')) initVars['--primary'] = params.get('primary');
    applyTheme(
      Object.keys(initVars).length && !qt ? inferIsDark(undefined, initVars) : initDark,
      Object.keys(initVars).length ? initVars : null,
      null,
      null,
    );
  } catch (err) {
    console.warn('[agy2-theme] URL theme param parse failed:', err);
    applyTheme(initDark, null, null, null);
  }
  injectHostFonts();

  window.addEventListener('message', (event) => {
    const data = event && event.data;
    if (!data || typeof data !== 'object' || data.type !== 'theme-change') return;
    const payload = data.payload && typeof data.payload === 'object' ? data.payload : {};
    const vars = payload.cssVariables && typeof payload.cssVariables === 'object' ? payload.cssVariables : null;
    const isDark = inferIsDark(payload.themeType, vars);
    if (payload.themeType || payload.theme) {
      explicitThemeLock = true;
    }
    queueMicrotask(() => applyTheme(isDark, vars, payload.theme || null, payload.themeType || null));
  });

  // React cleanly if preload.js or host mutates :root inline styles directly
  let styleSyncQueued = false;
  if (typeof MutationObserver !== 'undefined') {
    const obs = new MutationObserver(() => {
      if (applyingCount > 0 || styleSyncQueued) return;
      styleSyncQueued = true;
      queueMicrotask(() => {
        styleSyncQueued = false;
        if (applyingCount > 0) return;
        const root = document.documentElement;
        const inlineBg =
          root.style.getPropertyValue('--background').trim() ||
          root.style.getPropertyValue('--vscode-editor-background').trim();
        // Only re-infer dark/light mode when a real background color was written on :root;
        // otherwise preserve the active explicit mode so unrelated style mutations cannot flip themes.
        const nextDark = inlineBg
          ? inferIsDark(null, null)
          : lastThemeIsDark != null
            ? lastThemeIsDark
            : inferIsDark(null, null);
        const sig = `${nextDark ? 'dark' : 'light'}|${root.style.getPropertyValue('--background')}|${root.style.getPropertyValue('--primary')}|${root.style.getPropertyValue('--card')}`;
        if (sig !== lastThemeSignature) {
          applyTheme(nextDark, null, root.dataset.agyThemeLabel || null, null);
        }
      });
    });
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['style'] });
  }

  if (window.matchMedia) {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    mq.addEventListener?.('change', () => {
      if (!explicitThemeLock && !document.documentElement.dataset.agyThemeLabel && !hostWrittenProps.size) {
        applyTheme(inferIsDark(undefined, null), null, null, null);
      }
    });
  }

  window.__agy2Theme = {
    get isDark() {
      return Boolean(lastThemeIsDark);
    },
    onChange(cb) {
      if (typeof cb === 'function') listeners.add(cb);
      return () => listeners.delete(cb);
    },
    getVar(name, fallback) {
      const val = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
      return val || fallback || '';
    },
    resolveColor(expr, fallback) {
      return resolveCssColor(expr, fallback);
    },
    applyTheme,
  };
})();
