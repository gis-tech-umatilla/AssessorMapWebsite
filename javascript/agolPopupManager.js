/**
 * agolPopupManager.js
 * - Loads headless ArcGIS Maps SDK 4.31 modules (Map, FeatureLayer, Feature, PopupTemplate, Graphic, reactiveUtils)
 * - Quarantines Esri/Calcite's auto-injected global <head> styles & document.adoptedStyleSheets so clicking a popup
 *   never alters Tailwind or global website styles; forwards captured Calcite sheets strictly into the popup ShadowRoot
 * - Builds $map strictly from the current app's configured layers and stubs absent FeatureSetById/FeatureSetByName refs as 0-feature sets
 * - Streams each PopupTemplate content element independently with Calcite dual-ring spinners, proper spacing, and [AGOL Popup Debug] diagnostics
 */
(() => {
    'use strict';

    const ESRI_VERSION = '4.31';
    const ESRI_BASE_URL = `https://js.arcgis.com/${ESRI_VERSION}`;

    // Toggle debug logging in console at any time via: window.AGOL_POPUP_DEBUG = false
    if (typeof window.AGOL_POPUP_DEBUG === 'undefined') {
        window.AGOL_POPUP_DEBUG = true;
    }
    if (typeof window.AGOL_DEBUG_ARTIFICIAL_DELAY_MS === 'undefined') {
        window.AGOL_DEBUG_ARTIFICIAL_DELAY_MS = 0;
    }

    function debugLog(label, ...args) {
        if (!window.AGOL_POPUP_DEBUG) return;
        console.log(
            `%c[AGOL Popup Debug]%c ${label}`,
            'color:#007ac2;font-weight:bold;',
            'color:#334155;font-weight:600;',
            ...args
        );
    }

    const CALCITE_FONT_FAMILY = `'Avenir Next', 'Avenir', 'Helvetica Neue', sans-serif`;
    const CALCITE_TEXT_COLOR = '#4a5568';
    const CALCITE_HEADING_COLOR = '#4a5568';
    const CALCITE_ICON_COLOR = '#6a6a6a';
    const CALCITE_BORDER_COLOR = '#e2e5ea';

    const CALCITE_INLINE_LOADER_HTML = `
        <div class="loading-container" role="progressbar" aria-label="Loading">
            <div class="calcite-rings">
                <svg aria-hidden="true" class="ring ring--track" viewBox="0 0 16 16">
                    <circle cx="8" cy="8" r="7.2"></circle>
                </svg>
                <svg aria-hidden="true" class="ring ring--progress" style="stroke-dasharray:10.857344210806325 34.381590000886696;" viewBox="0 0 16 16">
                    <circle cx="8" cy="8" r="7.2"></circle>
                </svg>
            </div>
        </div>
    `;

    const CALCITE_SCOPED_LOADER_CSS = `
        @keyframes agolCalciteLoaderRotate {
            0% { transform: rotate(0deg); }
            100% { transform: rotate(360deg); }
        }
        .loading-container {
            display: flex;
            align-items: center;
            justify-content: center;
            width: 100%;
            min-height: 36px;
            padding: 10px 0;
        }
        .calcite-rings {
            position: relative;
            width: 16px;
            height: 16px;
            display: inline-flex;
            align-items: center;
            justify-content: center;
        }
        .calcite-rings .ring {
            position: absolute;
            inset: 0;
            width: 16px;
            height: 16px;
            fill: none;
            stroke-width: 1.6;
        }
        .calcite-rings .ring--track {
            stroke: #eaeaea;
        }
        .calcite-rings .ring--progress {
            stroke: #6a6a6a;
            stroke-linecap: round;
            transform-origin: 50% 50%;
            animation: agolCalciteLoaderRotate 0.88s linear infinite;
        }
    `;

    const CALCITE_UNDOCK_SVG = `<svg aria-hidden="true" fill="currentColor" width="16" height="16" viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg"><path d="M16 0H5v5h1V4h9v5h-3v1h4zm-1 3H6V1h9zm-4 3H0v10h11zM1 7h9v2H1zm0 8v-5h9v5z"></path></svg>`;
    const CALCITE_DOCK_LEFT_SVG = `<svg aria-hidden="true" fill="currentColor" width="16" height="16" viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg"><path d="M0 1v14h16V1zm1 13V2h2v12zm14 0H4V2h11z"></path></svg>`;
    const CALCITE_CHEVRON_DOWN_SVG = `<svg aria-hidden="true" fill="currentColor" width="16" height="16" viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg"><path d="m8 11.207-4-4V5.793l4 4 4-4v1.414z"></path></svg>`;
    const CALCITE_CLOSE_SVG = `<svg aria-hidden="true" fill="currentColor" width="16" height="16" viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg"><path d="M3.98 11.303 7.281 8 3.98 4.697l.707-.707L7.99 7.293l.01-.01.01.01 3.304-3.303.707.707L8.718 8l3.303 3.303-.707.707L8.01 8.707l-.01.01-.01-.01-3.304 3.303z"></path></svg>`;
    const CALCITE_ZOOM_SVG = `<svg aria-hidden="true" fill="currentColor" width="16" height="16" viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg"><path d="M9 7H7v2H6V7H4V6h2V4h1v2h2zm6.805 7.861-.943.942a.665.665 0 0 1-.943 0l-3.067-3.067a.667.667 0 0 1 0-.943l.129-.13-1.108-1.107A5.279 5.279 0 1 1 11.8 6.5a5.25 5.25 0 0 1-1.237 3.366l1.108 1.108.124-.124a.67.67 0 0 1 .943 0l3.067 3.068a.666.666 0 0 1 0 .943M10.8 6.5a4.3 4.3 0 1 0-4.3 4.3 4.304 4.304 0 0 0 4.3-4.3m4.062 7.89-2.595-2.598-.473.473 2.597 2.595z"></path></svg>`;
    const CALCITE_PREV_SVG = `<svg aria-hidden="true" fill="currentColor" width="16" height="16" viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg"><path d="m10.207 4-4 4 4 4H8.793l-4-4 4-4z"></path></svg>`;
    const CALCITE_NEXT_SVG = `<svg aria-hidden="true" fill="currentColor" width="16" height="16" viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg"><path d="m5.793 12 4-4-4-4h1.414l4 4-4 4z"></path></svg>`;
    const CALCITE_LIST_SVG = `<svg aria-hidden="true" fill="currentColor" width="16" height="16" viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg"><path d="M6 14h9v1H6zm-2 2H1v-3h3zm-1-2H2v1h1zM15 2H6v1h9zM6 9h9V8H6zM4 4H1V1h3zM3 2H2v1h1zm1 8H1V7h3zM3 8H2v1h1z"></path></svg>`;
    const CALCITE_CIRCLE_INSET_SVG = `<svg aria-hidden="true" fill="currentColor" width="16" height="16" viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg"><path d="M8.5 1.2a7.3 7.3 0 1 0 0 14.6 7.3 7.3 0 0 0 0-14.6m0 13.6a6.307 6.307 0 0 1-6.3-6.3c0-3.474 2.826-6.3 6.3-6.3s6.3 2.826 6.3 6.3-2.826 6.3-6.3 6.3m4.3-6.3a4.3 4.3 0 1 1-8.6 0 4.3 4.3 0 0 1 8.6 0"></path></svg>`;
    const CALCITE_CIRCLE_SVG = `<svg aria-hidden="true" fill="currentColor" width="16" height="16" viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg"><path d="M8.5 1.2a7.3 7.3 0 1 0 7.3 7.3 7.3 7.3 0 0 0-7.3-7.3m0 13.6a6.3 6.3 0 1 1 6.3-6.3 6.307 6.307 0 0 1-6.3 6.3"></path></svg>`;

    let leafletMapRef = null;
    let selectionLayerGroup = null;
    let onClearHoverCursor = null;

    let esriModulesPromise = null;
    let esriLayerCache = new Map();
    let sharedEsriMap = null;

    let activePopup = null;
    let dockedPopupEl = null;
    let activeFeatureWidgets = [];
    let activeCleanupFns = [];
    let activeShadowRoots = new Set();
    let activePopupState = null;
    let isDocked = true;
    let isCollapsed = false;
    let showFeatureList = false;
    let isTogglingDock = false;
    let renderSeq = 0;

    // ========================================================
    // 0. QUARANTINE ESRI / CALCITE AUTO-INJECTED GLOBAL STYLES
    // ========================================================
    const quarantinedCssTexts = [];
    const quarantinedLinkHrefs = new Set();
    const quarantinedAdoptedSheets = [];
    let styleQuarantineInstalled = false;

    function isEsriOrCalciteStyleNode(node) {
        if (!(node instanceof Element)) return false;
        if (node.id === 'agolPopupScopedStyles') return false;

        if (node.tagName === 'LINK') {
            const href = (node.getAttribute('href') || '').toLowerCase();
            if (href.includes('arcgis.com') || href.includes('calcite') || href.includes('/esri/')) {
                return true;
            }
            return false;
        }

        if (node.tagName === 'STYLE') {
            // Never touch Tailwind browser style tags or app styles
            if (node.hasAttribute('data-tailwind') || (node.id && !node.id.toLowerCase().includes('calcite'))) {
                const txtCheck = node.textContent || '';
                if (txtCheck.includes('@layer properties') || txtCheck.includes('--tw-') || txtCheck.includes('#authGate')) {
                    return false;
                }
            }

            if (
                node.hasAttribute('data-calcite') ||
                node.hasAttribute('data-esri') ||
                node.hasAttribute('data-stencil')
            ) {
                return true;
            }

            const cssText = node.textContent || '';
            if (
                cssText.includes('--calcite-') ||
                cssText.includes('calcite-mode-') ||
                cssText.includes('.calcite-') ||
                cssText.includes('.esri-widget') ||
                cssText.includes('--esri-') ||
                cssText.includes('Avenir Next')
            ) {
                return true;
            }
        }
        return false;
    }

    function isEsriOrCalciteConstructedSheet(sheet) {
        try {
            const rules = sheet?.cssRules;
            if (!rules || !rules.length) return false;
            const sampleLimit = Math.min(rules.length, 25);
            for (let i = 0; i < sampleLimit; i++) {
                const txt = rules[i]?.cssText || '';
                if (
                    txt.includes('--calcite-') ||
                    txt.includes('calcite-mode-') ||
                    txt.includes('.esri-') ||
                    txt.includes('calcite-')
                ) {
                    return true;
                }
            }
        } catch {}
        return false;
    }

    function extractFontFacesOnly(cssText) {
        if (!cssText || !cssText.includes('@font-face')) return '';
        const matches = cssText.match(/@font-face\s*\{[^}]*\}/g);
        return matches ? matches.join('\n') : '';
    }

    function forwardQuarantinedStylesToShadow(shadow) {
        if (!shadow) return;

        quarantinedLinkHrefs.forEach((href) => {
            if (!shadow.querySelector(`link[href="${CSS.escape(href)}"]`)) {
                const l = document.createElement('link');
                l.rel = 'stylesheet';
                l.href = href;
                shadow.insertBefore(l, shadow.firstChild);
            }
        });

        if (quarantinedCssTexts.length > 0) {
            let holder = shadow.querySelector('style[data-agol-quarantined-calcite]');
            if (!holder) {
                holder = document.createElement('style');
                holder.setAttribute('data-agol-quarantined-calcite', 'true');
                shadow.insertBefore(holder, shadow.firstChild);
            }
            const combined = quarantinedCssTexts.join('\n');
            if (holder.textContent !== combined) {
                holder.textContent = combined;
            }
        }

        if (quarantinedAdoptedSheets.length > 0 && Array.isArray(shadow.adoptedStyleSheets)) {
            const current = shadow.adoptedStyleSheets;
            const toAdd = quarantinedAdoptedSheets.filter((s) => !current.includes(s));
            if (toAdd.length > 0) {
                shadow.adoptedStyleSheets = [...toAdd, ...current];
            }
        }
    }

    function sweepDocumentStylesForEsriLeak() {
        // 1. Sweep <head> for auto-injected Esri / Calcite <style> or <link> nodes
        const headNodes = Array.from(document.head.querySelectorAll('style, link[rel="stylesheet"]'));
        for (const node of headNodes) {
            if (!isEsriOrCalciteStyleNode(node)) continue;

            if (node.tagName === 'LINK') {
                const href = node.getAttribute('href');
                if (href) quarantinedLinkHrefs.add(href);
                debugLog('Quarantined global Esri/Calcite <link> from document.head:', href);
                node.remove();
            } else if (node.tagName === 'STYLE') {
                const rawCss = node.textContent || '';
                if (rawCss.trim() && !quarantinedCssTexts.includes(rawCss)) {
                    quarantinedCssTexts.push(rawCss);
                }
                // Preserve ONLY @font-face rules in our safe scoped tag if any were present (zero page styling impact)
                const fontFaces = extractFontFacesOnly(rawCss);
                node.remove();
                if (fontFaces) {
                    const scopedEl = document.getElementById('agolPopupScopedStyles');
                    if (scopedEl && !scopedEl.textContent.includes(fontFaces)) {
                        scopedEl.textContent = fontFaces + '\n' + scopedEl.textContent;
                    }
                }
                debugLog(`Quarantined global Esri/Calcite <style> (${rawCss.length} chars) from document.head`);
            }
        }

        // 2. Sweep document.adoptedStyleSheets (Calcite 2.13+ injects global :root / body resets here!)
        if (Array.isArray(document.adoptedStyleSheets) && document.adoptedStyleSheets.length > 0) {
            const kept = [];
            let removedCount = 0;
            for (const sheet of document.adoptedStyleSheets) {
                if (isEsriOrCalciteConstructedSheet(sheet)) {
                    if (!quarantinedAdoptedSheets.includes(sheet)) {
                        quarantinedAdoptedSheets.push(sheet);
                    }
                    removedCount++;
                } else {
                    kept.push(sheet);
                }
            }
            if (removedCount > 0) {
                document.adoptedStyleSheets = kept;
                debugLog(`Quarantined ${removedCount} global Calcite sheet(s) from document.adoptedStyleSheets`);
            }
        }

        // 3. Also strip `calcite-mode-light` / `calcite-mode-dark` if Calcite added them to <html> or <body>
        document.documentElement.classList.remove('calcite-mode-light', 'calcite-mode-dark');
        document.body?.classList.remove('calcite-mode-light', 'calcite-mode-dark');

        // Forward any newly captured Calcite sheets into active popup ShadowRoots
        activeShadowRoots.forEach((sr) => forwardQuarantinedStylesToShadow(sr));
    }

    function installEsriStyleQuarantine() {
        if (styleQuarantineInstalled) return;
        styleQuarantineInstalled = true;

        sweepDocumentStylesForEsriLeak();

        // Intercept <style>/<link> insertions into document.head synchronously as mutations fire
        const headObserver = new MutationObserver(() => {
            sweepDocumentStylesForEsriLeak();
        });
        headObserver.observe(document.head, { childList: true });

        // Intercept direct `document.adoptedStyleSheets = ...` assignments by Calcite Stencil/Lit runtime
        try {
            const proto = Document.prototype;
            const desc =
                Object.getOwnPropertyDescriptor(document, 'adoptedStyleSheets') ||
                Object.getOwnPropertyDescriptor(proto, 'adoptedStyleSheets') ||
                Object.getOwnPropertyDescriptor(ShadowRoot.prototype, 'adoptedStyleSheets');

            if (desc && desc.get && desc.set && desc.configurable) {
                Object.defineProperty(document, 'adoptedStyleSheets', {
                    configurable: true,
                    enumerable: desc.enumerable,
                    get() {
                        return desc.get.call(document);
                    },
                    set(newSheets) {
                        const safeSheets = [];
                        for (const s of newSheets || []) {
                            if (isEsriOrCalciteConstructedSheet(s)) {
                                if (!quarantinedAdoptedSheets.includes(s)) {
                                    quarantinedAdoptedSheets.push(s);
                                }
                                debugLog('Blocked Calcite sheet assignment to document.adoptedStyleSheets');
                            } else {
                                safeSheets.push(s);
                            }
                        }
                        desc.set.call(document, safeSheets);
                        activeShadowRoots.forEach((sr) => forwardQuarantinedStylesToShadow(sr));
                    }
                });
            }
        } catch {}
    }

    function stopMapInteraction(e) {
        e.stopPropagation();
    }

    // ========================================================
    // 1. HEADLESS ARCGIS SDK LOADER & CURRENT-MAP $MAP CONTEXT
    // ========================================================
    function waitForEsriRequire(timeoutMs = 12000) {
        return new Promise((resolve) => {
            if (typeof window.require === 'function') {
                resolve(true);
                return;
            }
            const start = Date.now();
            const timer = setInterval(() => {
                if (typeof window.require === 'function') {
                    clearInterval(timer);
                    resolve(true);
                } else if (Date.now() - start >= timeoutMs) {
                    clearInterval(timer);
                    resolve(false);
                }
            }, 100);
        });
    }

    function loadEsriModules() {
        installEsriStyleQuarantine();
        if (esriModulesPromise) return esriModulesPromise;

        esriModulesPromise = (async () => {
            const ready = await waitForEsriRequire();
            if (!ready) {
                esriModulesPromise = null;
                return null;
            }
            return new Promise((resolve) => {
                try {
                    window.require(
                        [
                            'esri/Map',
                            'esri/layers/FeatureLayer',
                            'esri/widgets/Feature',
                            'esri/PopupTemplate',
                            'esri/Graphic',
                            'esri/core/reactiveUtils'
                        ],
                        (EsriMap, FeatureLayer, Feature, PopupTemplate, Graphic, reactiveUtils) => {
                            // Sweep immediately after Esri + Calcite modules finish executing
                            sweepDocumentStylesForEsriLeak();
                            setTimeout(sweepDocumentStylesForEsriLeak, 0);
                            setTimeout(sweepDocumentStylesForEsriLeak, 150);

                            resolve({
                                EsriMap,
                                FeatureLayer,
                                Feature,
                                PopupTemplate,
                                Graphic,
                                reactiveUtils
                            });
                        }
                    );
                } catch (err) {
                    console.warn('[AGOL] Esri SDK load error:', err);
                    esriModulesPromise = null;
                    resolve(null);
                }
            });
        })();

        return esriModulesPromise;
    }

    function getPopupTemplateElements(popupTemplate) {
        if (!popupTemplate) return [];
        if (Array.isArray(popupTemplate.content)) return popupTemplate.content;
        if (typeof popupTemplate.content?.toArray === 'function') return popupTemplate.content.toArray();
        if (Array.isArray(popupTemplate.popupElements)) return popupTemplate.popupElements;
        return [];
    }

    function getPopupArcadeExpressions(popupTemplate) {
        const exprs = [];
        if (!popupTemplate) return exprs;

        (popupTemplate.expressionInfos || []).forEach((info) => {
            if (typeof info?.expression === 'string') exprs.push(info.expression);
        });

        getPopupTemplateElements(popupTemplate).forEach((el) => {
            if (typeof el?.expressionInfo?.expression === 'string') {
                exprs.push(el.expressionInfo.expression);
            }
        });

        return exprs;
    }

    function extractMapLayerRefsFromTemplate(popupTemplate) {
        const byId = new Map();
        const byName = new Map();

        const parseFieldList = (rawList) => {
            const fields = new Set();
            if (!rawList) return fields;
            const re = /(['"])([^'"]+)\1/g;
            let m;
            while ((m = re.exec(rawList)) !== null) {
                const f = m[2].trim();
                if (f && f !== '*') fields.add(f);
            }
            return fields;
        };

        for (const expr of getPopupArcadeExpressions(popupTemplate)) {
            const idRe = /FeatureSetById\s*\(\s*\$map\s*,\s*(['"])([^'"]+)\1(?:\s*,\s*\[([^\]]*)\])?/g;
            let m;
            while ((m = idRe.exec(expr)) !== null) {
                const id = m[2].trim();
                if (!id) continue;
                const set = byId.get(id) || new Set();
                parseFieldList(m[3]).forEach((f) => set.add(f));
                byId.set(id, set);
            }

            const nameRe = /FeatureSetByName\s*\(\s*\$map\s*,\s*(['"])([^'"]+)\1(?:\s*,\s*\[([^\]]*)\])?/g;
            while ((m = nameRe.exec(expr)) !== null) {
                const title = m[2].trim();
                if (!title) continue;
                const set = byName.get(title) || new Set();
                parseFieldList(m[3]).forEach((f) => set.add(f));
                byName.set(title, set);
            }
        }

        return { byId, byName };
    }

    function createEmptyStubLayer(mods, { id, title, fieldNames, spatialReference }) {
        const fields = [{ name: 'OBJECTID', alias: 'OBJECTID', type: 'oid' }];
        const seen = new Set(['objectid']);

        (fieldNames || []).forEach((fName) => {
            if (!fName || seen.has(fName.toLowerCase())) return;
            seen.add(fName.toLowerCase());
            fields.push({ name: fName, alias: fName, type: 'string' });
        });

        const stub = new mods.FeatureLayer({
            ...(id ? { id } : {}),
            title: title || id || 'EmptyStub',
            source: [],
            objectIdField: 'OBJECTID',
            geometryType: 'polygon',
            spatialReference: spatialReference || { wkid: 3857 },
            fields
        });
        stub._isAgolEmptyStub = true;
        return stub;
    }

    async function ensureSharedMapWithCurrentConfigLayers(mods) {
        if (!sharedEsriMap) {
            sharedEsriMap = new mods.EsriMap();
        }
        return sharedEsriMap;
    }

    function registerRealLayerInSharedMap(map, fl, layerCfg) {
        if (!map || !fl) return;

        const existingConflict = map.layers.find(
            (l) =>
                l !== fl &&
                l._isAgolEmptyStub &&
                ((fl.id && l.id === fl.id) ||
                    (layerCfg?.mapLayerId && l.id === layerCfg.mapLayerId) ||
                    (fl.title && l.title && l.title.toLowerCase() === fl.title.toLowerCase()))
        );
        if (existingConflict) {
            map.remove(existingConflict);
        }

        if (!map.layers.includes(fl)) {
            map.add(fl);
        }
    }

    async function registerEmptyStubsForAbsentMapLayers(mods, map, fl) {
        if (!map || !fl?.popupTemplate) return;

        const { byId, byName } = extractMapLayerRefsFromTemplate(fl.popupTemplate);
        const stubsToLoad = [];

        byId.forEach((fieldSet, targetId) => {
            const exists = map.allLayers.some((l) => l.id === targetId);
            if (!exists) {
                const stub = createEmptyStubLayer(mods, {
                    id: targetId,
                    title: `__stub_${targetId}`,
                    fieldNames: fieldSet,
                    spatialReference: fl.spatialReference
                });
                map.add(stub);
                stubsToLoad.push(stub);
            }
        });

        byName.forEach((fieldSet, targetTitle) => {
            const low = targetTitle.trim().toLowerCase();
            const exists = map.allLayers.some((l) => (l.title || '').trim().toLowerCase() === low);
            if (!exists) {
                const stub = createEmptyStubLayer(mods, {
                    title: targetTitle,
                    fieldNames: fieldSet,
                    spatialReference: fl.spatialReference
                });
                map.add(stub);
                stubsToLoad.push(stub);
            }
        });

        if (stubsToLoad.length > 0) {
            await Promise.allSettled(stubsToLoad.map((s) => s.load()));
            debugLog(`Registered ${stubsToLoad.length} empty 0-feature stubs for absent $map layers`);
        }
    }

    function buildFeatureLayerOptions(layerCfg) {
        const layerIdx = Number.isInteger(layerCfg.layerId) ? layerCfg.layerId : 0;
        const baseOpts = layerCfg.itemId
            ? {
                  portalItem: {
                      id: layerCfg.itemId,
                      ...(layerCfg.portalUrl ? { portal: { url: layerCfg.portalUrl } } : {})
                  },
                  layerId: layerIdx
              }
            : {
                  url: `${layerCfg.url.replace(/\/+$/, '')}/${layerIdx}`
              };

        if (layerCfg.mapLayerId) {
            baseOpts.id = layerCfg.mapLayerId;
        }
        if (layerCfg.name) {
            baseOpts.title = layerCfg.name;
        }
        return baseOpts;
    }

    function prewarmLayer(layerCfg) {
        installEsriStyleQuarantine();
        const key = `${layerCfg.itemId || ''}|${layerCfg.url || ''}|${layerCfg.layerId ?? 0}`;
        if (esriLayerCache.has(key)) return esriLayerCache.get(key);

        const promise = (async () => {
            const t0 = performance.now();
            const mods = await loadEsriModules();
            if (!mods) {
                esriLayerCache.delete(key);
                return null;
            }

            const map = await ensureSharedMapWithCurrentConfigLayers(mods);
            const allCfgLayers = Array.isArray(window.AGOL_CONFIG?.layers) ? window.AGOL_CONFIG.layers : [];

            const fl = new mods.FeatureLayer(buildFeatureLayerOptions(layerCfg));
            await fl.load();
            registerRealLayerInSharedMap(map, fl, layerCfg);

            for (const otherCfg of allCfgLayers) {
                if (!otherCfg || otherCfg.id === layerCfg.id) continue;
                const otherKey = `${otherCfg.itemId || ''}|${otherCfg.url || ''}|${otherCfg.layerId ?? 0}`;
                if (!esriLayerCache.has(otherKey)) {
                    const siblingPromise = (async () => {
                        const sib = new mods.FeatureLayer(buildFeatureLayerOptions(otherCfg));
                        await sib.load();
                        registerRealLayerInSharedMap(map, sib, otherCfg);
                        return sib;
                    })().catch(() => null);
                    esriLayerCache.set(otherKey, siblingPromise);
                }
            }

            await registerEmptyStubsForAbsentMapLayers(mods, map, fl);
            debugLog(
                `Prewarmed layer "${layerCfg.name || layerCfg.id}" in ${(performance.now() - t0).toFixed(1)}ms`,
                { contentElements: getPopupTemplateElements(fl.popupTemplate).length }
            );
            return fl;
        })().catch((err) => {
            console.warn('[AGOL] Headless FeatureLayer load error:', err);
            esriLayerCache.delete(key);
            return null;
        });

        esriLayerCache.set(key, promise);
        return promise;
    }

    // ========================================================
    // 2. STRICTLY SCOPED POPUP STYLES (NO GLOBAL ESRI/CALCITE CSS)
    // ========================================================
    function ensureScopedPopupStylesLoaded() {
        installEsriStyleQuarantine();

        if (!document.getElementById('agolPopupScopedStyles')) {
            const style = document.createElement('style');
            style.id = 'agolPopupScopedStyles';
            style.textContent = `
                @font-face {
                    font-family: "CalciteWebCoreIcons";
                    src: url("${ESRI_BASE_URL}/esri/themes/base/icons/fonts/CalciteWebCoreIcons.ttf?eb321w") format("truetype"),
                         url("${ESRI_BASE_URL}/esri/themes/base/icons/fonts/CalciteWebCoreIcons.woff?eb321w") format("woff");
                    font-weight: normal;
                    font-style: normal;
                    font-display: block;
                }

                @keyframes agolCalciteLoaderRotate {
                    0% { transform: rotate(0deg); }
                    100% { transform: rotate(360deg); }
                }

                #agolDockedPopup .loading-container,
                .agol-light-popup .loading-container {
                    display: flex;
                    align-items: center;
                    justify-content: center;
                    width: 100%;
                    min-height: 36px;
                    padding: 10px 0;
                }
                #agolDockedPopup .calcite-rings,
                .agol-light-popup .calcite-rings {
                    position: relative;
                    width: 16px;
                    height: 16px;
                    display: inline-flex;
                    align-items: center;
                    justify-content: center;
                }
                #agolDockedPopup .calcite-rings .ring,
                .agol-light-popup .calcite-rings .ring {
                    position: absolute;
                    inset: 0;
                    width: 16px;
                    height: 16px;
                    fill: none;
                    stroke-width: 1.6;
                }
                #agolDockedPopup .calcite-rings .ring--track,
                .agol-light-popup .calcite-rings .ring--track {
                    stroke: #eaeaea;
                }
                #agolDockedPopup .calcite-rings .ring--progress,
                .agol-light-popup .calcite-rings .ring--progress {
                    stroke: #6a6a6a;
                    stroke-linecap: round;
                    transform-origin: 50% 50%;
                    animation: agolCalciteLoaderRotate 0.88s linear infinite;
                }

                #agolDockedPopup,
                .agol-light-popup,
                .agol-light-popup .leaflet-popup-content-wrapper,
                .agol-light-popup .leaflet-popup-content {
                    cursor: default !important;
                    user-select: text !important;
                    -webkit-user-select: text !important;
                }
                #agolDockedPopup button,
                #agolDockedPopup a,
                #agolDockedPopup summary,
                .agol-light-popup button,
                .agol-light-popup a,
                .agol-light-popup summary {
                    cursor: pointer !important;
                }
                #agolDockedPopup .content-wrapper td,
                #agolDockedPopup .content-wrapper th,
                #agolDockedPopup .content-wrapper p,
                .agol-light-popup .content-wrapper td,
                .agol-light-popup .content-wrapper th,
                .agol-light-popup .content-wrapper p {
                    cursor: text;
                }
            `;
            document.head.appendChild(style);
        }
    }

    function escapeHtml(val) {
        return String(val ?? '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    function clearSelectionHighlight() {
        if (selectionLayerGroup) {
            selectionLayerGroup.clearLayers();
        }
    }

    function destroyActiveFeatureWidgets() {
        activeShadowRoots.clear();
        while (activeCleanupFns.length) {
            const fn = activeCleanupFns.pop();
            try {
                fn();
            } catch {}
        }
        while (activeFeatureWidgets.length) {
            const w = activeFeatureWidgets.pop();
            try {
                w.destroy();
            } catch {}
        }
    }

    function isolatePopupDomEvents(el) {
        ['pointerdown', 'mousedown', 'click', 'dblclick', 'mousemove'].forEach((evtName) => {
            el.addEventListener(evtName, stopMapInteraction, { passive: false });
        });
        el.addEventListener('mouseenter', () => onClearHoverCursor?.());
        el.addEventListener('wheel', (e) => e.stopPropagation(), { passive: true });
    }

    function ensureDockedContainer() {
        ensureScopedPopupStylesLoaded();
        if (dockedPopupEl && document.body.contains(dockedPopupEl)) {
            return dockedPopupEl;
        }
        const viewport = document.getElementById('mapViewport') || document.body;
        dockedPopupEl = document.createElement('div');
        dockedPopupEl.id = 'agolDockedPopup';
        dockedPopupEl.style.cssText = [
            'position:absolute',
            'bottom:16px',
            'left:16px',
            'z-index:10000',
            'width:460px',
            'max-width:calc(100% - 32px)',
            'background:#ffffff',
            `border:1px solid ${CALCITE_BORDER_COLOR}`,
            'border-radius:4px',
            'box-shadow:0 6px 20px rgba(0,0,0,0.18)',
            'display:none',
            'flex-direction:column',
            'overflow:hidden',
            'cursor:default',
            'user-select:text',
            `font-family:${CALCITE_FONT_FAMILY}`,
            `color:${CALCITE_TEXT_COLOR}`,
            '-webkit-font-smoothing:antialiased'
        ].join(';');

        isolatePopupDomEvents(dockedPopupEl);
        viewport.appendChild(dockedPopupEl);
        return dockedPopupEl;
    }

    function closePopup() {
        renderSeq++;
        destroyActiveFeatureWidgets();
        clearSelectionHighlight();
        activePopupState = null;
        isCollapsed = false;
        showFeatureList = false;

        if (dockedPopupEl) {
            dockedPopupEl.style.display = 'none';
            dockedPopupEl.innerHTML = '';
        }

        if (activePopup && leafletMapRef) {
            isTogglingDock = true;
            leafletMapRef.closePopup(activePopup);
            isTogglingDock = false;
            activePopup = null;
        }
    }

    function closeIfShowingLayer(layerId) {
        if (activePopupState?.hits?.some((h) => h.layerCfg.id === layerId)) {
            closePopup();
        }
    }

    function highlightFeature(feature) {
        clearSelectionHighlight();
        if (!selectionLayerGroup || !feature) return;

        L.geoJSON(feature, {
            pane: 'agolSelectionPane',
            interactive: false,
            style: {
                color: '#00ffff',
                weight: 3.5,
                opacity: 1,
                fillColor: '#00ffff',
                fillOpacity: 0.16
            },
            pointToLayer: (feat, latlng) =>
                L.circleMarker(latlng, {
                    pane: 'agolSelectionPane',
                    radius: 8,
                    color: '#00ffff',
                    weight: 3,
                    fillColor: '#00ffff',
                    fillOpacity: 0.25,
                    interactive: false
                })
        }).addTo(selectionLayerGroup);
    }

    function buildPopupShell() {
        ensureScopedPopupStylesLoaded();
        const container = document.createElement('div');
        container.setAttribute('role', 'dialog');
        container.style.cssText = isDocked
            ? `display:flex;flex-direction:column;width:100%;overflow:hidden;background:#ffffff;color:${CALCITE_TEXT_COLOR};cursor:default;user-select:text;font-family:${CALCITE_FONT_FAMILY};-webkit-font-smoothing:antialiased;`
            : `display:flex;flex-direction:column;width:450px;max-width:85vw;overflow:hidden;background:#ffffff;color:${CALCITE_TEXT_COLOR};cursor:default;user-select:text;font-family:${CALCITE_FONT_FAMILY};-webkit-font-smoothing:antialiased;`;

        isolatePopupDomEvents(container);
        return container;
    }

    function getFeatureListLabel(hit, idx) {
        const props = hit.feature?.properties || {};
        const primary =
            props.account_id ||
            props.map_tax ||
            props.TLID ||
            props.Taxlot ||
            props.ROAD_NAME ||
            props.NAME ||
            props.Name;
        const layerName = hit.layerCfg?.name || hit.layerCfg?.id || 'Feature';
        return primary ? `${layerName} — ${primary}` : `${layerName} #${idx + 1}`;
    }

    // ========================================================
    // 3. PER-ELEMENT STREAMING FEATURE RENDERER + DEBUG LOGGER
    // ========================================================
    function checkSlotTrulySettled(widget, widgetTarget, elementType) {
        const vm = widget?.viewModel;

        if (elementType === 'expression') {
            const exprEl = widgetTarget.querySelector('.esri-feature-expression');
            if (exprEl) {
                const hasLoader = Boolean(
                    exprEl.querySelector(
                        'calcite-loader, .esri-feature-expression__loader, .esri-feature-expression__loader-container, .esri-widget__loader'
                    )
                );
                if (hasLoader) return { ready: false, reason: 'expr-loader-present' };

                const innerFinished = Boolean(
                    exprEl.querySelector(
                        '.esri-feature-content > *, .esri-feature-fields, .esri-feature-media, table'
                    )
                );
                if (innerFinished) return { ready: true, reason: 'expr-dom-populated' };
            }

            if (
                vm &&
                vm.state === 'ready' &&
                vm.updating === false &&
                vm.waitingForContents === false &&
                Array.isArray(vm.formattedAttributes?.content)
            ) {
                return { ready: true, reason: 'expr-vm-empty-result' };
            }

            return {
                ready: false,
                reason: `waiting-on-arcade (vm.state=${vm?.state}, waiting=${vm?.waitingForContents})`
            };
        }

        const hasNonArcadeLeaf = Boolean(
            widgetTarget.querySelector(
                '.esri-feature-fields, .esri-feature__fields, .esri-feature__text, .esri-feature-media, .esri-feature__media, .esri-feature__attachments, .esri-attachments, .esri-feature-content > *'
            )
        );
        if (hasNonArcadeLeaf) {
            return { ready: true, reason: 'standard-element-dom-populated' };
        }

        if (vm && vm.state === 'ready' && vm.updating === false && vm.waitingForContents === false) {
            return { ready: true, reason: 'standard-element-vm-ready' };
        }

        return {
            ready: false,
            reason: `waiting-on-element (type=${elementType || 'default'}, vm.state=${vm?.state})`
        };
    }

    function mountStreamingPopupElements({
        mods,
        shadow,
        baseGraphic,
        fl,
        resolvedTemplate,
        targetSr,
        titleEl,
        seq
    }) {
        const rootStack = document.createElement('div');
        rootStack.className = 'agol-feature-elements-stack calcite-mode-light';
        shadow.appendChild(rootStack);

        const rawElements = getPopupTemplateElements(resolvedTemplate);

        debugLog(`Mounting popup for OID=${baseGraphic?.attributes?.[fl.objectIdField || 'OBJECTID']}`, {
            mode: rawElements.length > 1 ? `per-element-streaming (${rawElements.length} slots)` : 'single-slot',
            elements: rawElements.map((el, i) => ({
                slot: i,
                type: el?.type || 'unknown',
                title: el?.expressionInfo?.title || el?.title || ''
            }))
        });

        const mountSlotWidget = (slotPopupTemplate, slotIdx, slotMeta, isTitleSource = false) => {
            const slotStartMs = performance.now();
            const slotLabel = `Slot #${slotIdx} [${slotMeta.type}${slotMeta.title ? `: ${slotMeta.title}` : ''}]`;

            const slotEl = document.createElement('div');
            slotEl.className = 'agol-element-slot';
            slotEl.setAttribute('data-slot-idx', String(slotIdx));
            slotEl.setAttribute('data-slot-type', slotMeta.type || 'default');
            slotEl.setAttribute('data-slot-status', 'loading');

            const loaderWrap = document.createElement('div');
            loaderWrap.className = 'agol-slot-loader';
            loaderWrap.innerHTML = CALCITE_INLINE_LOADER_HTML;

            const widgetTarget = document.createElement('div');
            widgetTarget.className = 'agol-slot-widget agol-slot-widget--pending';

            slotEl.appendChild(loaderWrap);
            slotEl.appendChild(widgetTarget);
            rootStack.appendChild(slotEl);

            const slotGraphic = baseGraphic.clone
                ? baseGraphic.clone()
                : new mods.Graphic({
                      geometry: baseGraphic.geometry,
                      attributes: { ...baseGraphic.attributes }
                  });
            slotGraphic.sourceLayer = fl;
            slotGraphic.layer = fl;
            slotGraphic.popupTemplate = slotPopupTemplate;

            const widget = new mods.Feature({
                graphic: slotGraphic,
                map: sharedEsriMap || undefined,
                container: widgetTarget,
                spatialReference: slotGraphic.geometry?.spatialReference || targetSr,
                defaultPopupTemplateEnabled: !slotPopupTemplate,
                visibleElements: {
                    title: false
                }
            });
            activeFeatureWidgets.push(widget);

            // Catch any lazy Calcite styles injected when Feature instantiates sub-components (like media/attachments)
            sweepDocumentStylesForEsriLeak();

            debugLog(`${slotLabel} -> spinner mounted`);

            let settled = false;
            let lastLoggedReason = '';

            const revealSlot = (reason) => {
                if (settled || seq !== renderSeq) return;
                settled = true;

                const finishReveal = () => {
                    if (seq !== renderSeq) return;
                    sweepDocumentStylesForEsriLeak();
                    loaderWrap.remove();
                    widgetTarget.classList.remove('agol-slot-widget--pending');

                    const renderedText = widgetTarget.textContent?.trim() || '';
                    const hasVisualNodes = Boolean(
                        widgetTarget.querySelector('img, svg, canvas, table, details, a, input, video')
                    );
                    if (!renderedText && !hasVisualNodes) {
                        slotEl.classList.add('agol-element-slot--empty');
                        slotEl.setAttribute('data-slot-status', 'ready-empty');
                    } else {
                        slotEl.setAttribute('data-slot-status', 'ready');
                    }

                    const elapsed = (performance.now() - slotStartMs).toFixed(1);
                    debugLog(`${slotLabel} -> READY (${reason}) — spinner visible for ${elapsed}ms`, {
                        empty: !renderedText && !hasVisualNodes
                    });
                };

                const extraDelay = Number(window.AGOL_DEBUG_ARTIFICIAL_DELAY_MS) || 0;
                if (extraDelay > 0) {
                    debugLog(`${slotLabel} -> holding spinner for +${extraDelay}ms artificial debug delay`);
                    const t = setTimeout(finishReveal, extraDelay);
                    activeCleanupFns.push(() => clearTimeout(t));
                } else {
                    finishReveal();
                }
            };

            let armed = false;
            requestAnimationFrame(() => {
                armed = true;
                evaluateCheck('initial-raf');
            });

            const evaluateCheck = (triggerSource) => {
                if (settled || !armed || seq !== renderSeq) return;
                const status = checkSlotTrulySettled(widget, widgetTarget, slotMeta.type);
                if (status.ready) {
                    revealSlot(`${status.reason} via ${triggerSource}`);
                } else if (status.reason !== lastLoggedReason) {
                    lastLoggedReason = status.reason;
                    debugLog(`${slotLabel} -> still loading (${status.reason}) [trigger: ${triggerSource}]`);
                }
            };

            const mutObs = new MutationObserver(() => evaluateCheck('dom-mutation'));
            mutObs.observe(widgetTarget, { childList: true, subtree: true });
            activeCleanupFns.push(() => mutObs.disconnect());

            if (mods.reactiveUtils && widget.viewModel) {
                const h = mods.reactiveUtils.watch(
                    () =>
                        [
                            widget.viewModel?.state,
                            widget.viewModel?.updating,
                            widget.viewModel?.waitingForContents,
                            widget.viewModel?.formattedAttributes?.content?.length
                        ].join('|'),
                    (val) => {
                        debugLog(`${slotLabel} -> VM state change: ${val}`);
                        requestAnimationFrame(() => evaluateCheck('vm-watch'));
                    },
                    { initial: true }
                );
                activeCleanupFns.push(() => h.remove());
            }

            let pollCount = 0;
            const pollId = setInterval(() => {
                pollCount++;
                if (settled || seq !== renderSeq || pollCount > 190) {
                    clearInterval(pollId);
                    return;
                }
                evaluateCheck('poll');
            }, 80);
            activeCleanupFns.push(() => clearInterval(pollId));

            if (isTitleSource && titleEl && widget.watch) {
                const th = widget.watch('title', (resolvedTitle) => {
                    if (seq !== renderSeq) {
                        th.remove();
                        return;
                    }
                    if (resolvedTitle && String(resolvedTitle).trim()) {
                        titleEl.textContent = String(resolvedTitle).trim();
                    }
                });
                activeCleanupFns.push(() => th.remove());
            }
        };

        if (resolvedTemplate && rawElements.length > 1) {
            const sharedFieldInfos = Array.isArray(resolvedTemplate.fieldInfos)
                ? resolvedTemplate.fieldInfos.map((fi) => (typeof fi?.clone === 'function' ? fi.clone() : fi))
                : [];
            const sharedExpressionInfos = Array.isArray(resolvedTemplate.expressionInfos)
                ? resolvedTemplate.expressionInfos.map((ei) => (typeof ei?.clone === 'function' ? ei.clone() : ei))
                : [];

            rawElements.forEach((contentElement, idx) => {
                const clonedElement =
                    typeof contentElement?.clone === 'function' ? contentElement.clone() : contentElement;

                const subTemplate = new mods.PopupTemplate({
                    title: idx === 0 ? resolvedTemplate.title : '',
                    outFields: ['*'],
                    fieldInfos: sharedFieldInfos,
                    expressionInfos: sharedExpressionInfos,
                    content: [clonedElement]
                });

                mountSlotWidget(
                    subTemplate,
                    idx,
                    {
                        type: contentElement?.type || 'unknown',
                        title: contentElement?.expressionInfo?.title || contentElement?.title || ''
                    },
                    idx === 0
                );
            });
        } else {
            const singleEl = rawElements[0];
            mountSlotWidget(
                resolvedTemplate,
                0,
                {
                    type: singleEl?.type || (resolvedTemplate ? 'template' : 'default'),
                    title: singleEl?.expressionInfo?.title || resolvedTemplate?.title || ''
                },
                true
            );
        }
    }

    // ========================================================
    // 4. POPUP SHELL & LIFECYCLE
    // ========================================================
    async function populatePopupShell(container) {
        if (!activePopupState || !activePopupState.hits.length) return;

        const seq = ++renderSeq;
        const popupOpenStartMs = performance.now();
        const { hits, currentIdx } = activePopupState;
        const hit = hits[currentIdx];

        highlightFeature(hit.feature);
        destroyActiveFeatureWidgets();

        const layerTitle = escapeHtml(hit.layerCfg.name || hit.layerCfg.id);
        const dockLabel = isDocked ? 'Undock' : 'Dock';
        const dockSvg = isDocked ? CALCITE_UNDOCK_SVG : CALCITE_DOCK_LEFT_SVG;
        const collapseLabel = isCollapsed ? 'Expand popup' : 'Collapse popup';
        const chevronTransform = isCollapsed ? 'transform:rotate(180deg);' : '';
        const contentMaxHeight = isDocked ? 'min(64vh, 580px)' : 'min(54vh, 460px)';

        container.setAttribute('aria-label', layerTitle);

        // A. "SELECT FEATURE" LIST VIEW
        if (showFeatureList && hits.length > 1) {
            const groups = new Map();
            hits.forEach((h, idx) => {
                const gName = h.layerCfg?.name || h.layerCfg?.id || 'Features';
                if (!groups.has(gName)) groups.set(gName, []);
                groups.get(gName).push({ hit: h, idx });
            });

            let listHtml = '';
            groups.forEach((items, groupName) => {
                listHtml += `
                    <div style="border-bottom:1px solid ${CALCITE_BORDER_COLOR};">
                        <div style="padding:8px 14px;font-size:13px;font-weight:600;color:${CALCITE_HEADING_COLOR};background:#f8f9fa;border-bottom:1px solid ${CALCITE_BORDER_COLOR};">
                            ${escapeHtml(groupName)}
                        </div>
                        ${items
                            .map(({ hit: h, idx }, i) => {
                                const selected = idx === currentIdx;
                                const iconSvg = selected ? CALCITE_CIRCLE_INSET_SVG : CALCITE_CIRCLE_SVG;
                                const borderBottom =
                                    i < items.length - 1 ? `border-bottom:1px solid #eceff3;` : '';
                                return `
                                <button type="button" data-agol-pick="${idx}" aria-selected="${selected}"
                                    style="display:flex;align-items:center;gap:12px;width:100%;text-align:left;padding:11px 14px;border:none;${borderBottom}background:${selected ? '#f3f8fa' : '#ffffff'};color:${CALCITE_TEXT_COLOR};font-family:${CALCITE_FONT_FAMILY};font-size:14px;cursor:pointer;">
                                    <span style="display:inline-flex;align-items:center;justify-content:center;color:${selected ? '#007ac2' : CALCITE_ICON_COLOR};flex-shrink:0;">
                                        ${iconSvg}
                                    </span>
                                    <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(getFeatureListLabel(h, idx))}</span>
                                </button>
                            `;
                            })
                            .join('')}
                    </div>
                `;
            });

            container.innerHTML = `
                <header class="header" style="flex-shrink:0;background:#ffffff;cursor:default;">
                    <div style="display:flex;align-items:center;justify-content:space-between;padding:10px 8px 10px 14px;border-bottom:1px solid ${CALCITE_BORDER_COLOR};">
                        <div style="min-width:0;">
                            <h2 style="margin:0;font-size:14px;font-weight:400;color:${CALCITE_HEADING_COLOR};line-height:1.25;">Select feature</h2>
                            <span style="display:block;font-size:12px;color:#6a6a6a;margin-top:2px;">Total: ${hits.length}</span>
                        </div>
                        <div style="display:flex;align-items:center;gap:2px;flex-shrink:0;">
                            <button type="button" data-agol-close title="Close" aria-label="Close"
                                style="width:32px;height:32px;display:inline-flex;align-items:center;justify-content:center;background:transparent;border:none;border-radius:3px;color:${CALCITE_ICON_COLOR};cursor:pointer;">
                                ${CALCITE_CLOSE_SVG}
                            </button>
                        </div>
                    </div>
                </header>

                <div class="content-wrapper" tabindex="0"
                    style="max-height:${contentMaxHeight};overflow-y:auto;overscroll-behavior:contain;background:#ffffff;outline:none;cursor:default;">
                    ${listHtml}
                </div>

                <footer class="footer" style="display:flex;align-items:center;justify-content:flex-start;border-top:1px solid ${CALCITE_BORDER_COLOR};background:#ffffff;flex-shrink:0;height:38px;padding:0 6px;cursor:default;">
                    <button type="button" data-agol-back title="Back"
                        style="display:inline-flex;align-items:center;gap:4px;height:100%;padding:0 8px;background:transparent;border:none;color:${CALCITE_TEXT_COLOR};font-family:${CALCITE_FONT_FAMILY};font-size:12px;cursor:pointer;">
                        ${CALCITE_PREV_SVG}
                        <span>Back</span>
                    </button>
                </footer>
            `;

            container.querySelectorAll('[data-agol-close], [data-agol-back]').forEach((btn) => {
                btn.addEventListener('mouseenter', () => { btn.style.background = '#f3f3f3'; });
                btn.addEventListener('mouseleave', () => { btn.style.background = 'transparent'; });
            });

            container.querySelector('[data-agol-close]')?.addEventListener('click', (e) => {
                e.stopPropagation();
                closePopup();
            });

            container.querySelector('[data-agol-back]')?.addEventListener('click', (e) => {
                e.stopPropagation();
                showFeatureList = false;
                populatePopupShell(container);
            });

            container.querySelectorAll('[data-agol-pick]').forEach((btn) => {
                const idx = Number(btn.getAttribute('data-agol-pick'));
                btn.addEventListener('mouseenter', () => {
                    highlightFeature(hits[idx].feature);
                    if (idx !== currentIdx) btn.style.background = '#f5f5f5';
                });
                btn.addEventListener('mouseleave', () => {
                    highlightFeature(hits[currentIdx].feature);
                    if (idx !== currentIdx) btn.style.background = '#ffffff';
                });
                btn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    activePopupState.currentIdx = idx;
                    showFeatureList = false;
                    populatePopupShell(container);
                });
            });
            return;
        }

        // B. FEATURE DETAIL VIEW
        container.innerHTML = `
            <header class="header" style="flex-shrink:0;background:#ffffff;cursor:default;">
                <div class="header-container" style="display:flex;align-items:center;justify-content:space-between;padding:9px 8px 9px 16px;border-bottom:${isCollapsed ? 'none' : `1px solid ${CALCITE_BORDER_COLOR}`};">
                    <div class="header-content" style="min-width:0;flex:1;">
                        <h2 data-agol-header-title style="margin:0;font-size:15px;font-weight:400;color:${CALCITE_HEADING_COLOR};line-height:1.3;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;cursor:text;">${layerTitle}</h2>
                    </div>
                    <div class="header-actions" style="display:flex;align-items:center;gap:2px;flex-shrink:0;">
                        <button type="button" data-agol-dock title="${dockLabel}" aria-label="${dockLabel}"
                            style="width:32px;height:32px;display:inline-flex;align-items:center;justify-content:center;background:transparent;border:none;border-radius:3px;color:${CALCITE_ICON_COLOR};cursor:pointer;">
                            ${dockSvg}
                        </button>
                        <button type="button" data-agol-collapse title="${collapseLabel}" aria-label="${collapseLabel}" aria-expanded="${!isCollapsed}"
                            style="width:32px;height:32px;display:inline-flex;align-items:center;justify-content:center;background:transparent;border:none;border-radius:3px;color:${CALCITE_ICON_COLOR};cursor:pointer;${chevronTransform}">
                            ${CALCITE_CHEVRON_DOWN_SVG}
                        </button>
                        <button type="button" data-agol-close title="Close" aria-label="Close"
                            style="width:32px;height:32px;display:inline-flex;align-items:center;justify-content:center;background:transparent;border:none;border-radius:3px;color:${CALCITE_ICON_COLOR};cursor:pointer;">
                            ${CALCITE_CLOSE_SVG}
                        </button>
                    </div>
                </div>

                <div class="action-bar-container" role="toolbar" aria-orientation="horizontal"
                    style="display:${isCollapsed ? 'none' : 'flex'};align-items:center;justify-content:flex-start;padding:5px 12px;border-bottom:1px solid ${CALCITE_BORDER_COLOR};background:#ffffff;font-size:12px;">
                    <button type="button" data-agol-zoom title="Zoom to: ${layerTitle}"
                        style="display:inline-flex;align-items:center;gap:6px;background:transparent;border:none;border-radius:3px;padding:4px 8px;color:${CALCITE_TEXT_COLOR};font-family:${CALCITE_FONT_FAMILY};font-size:12px;font-weight:400;cursor:pointer;">
                        <span style="display:inline-flex;color:${CALCITE_ICON_COLOR};">${CALCITE_ZOOM_SVG}</span>
                        <span>Zoom to</span>
                    </button>
                </div>
            </header>

            <div class="content-wrapper" tabindex="0" data-agol-widget-host
                style="display:${isCollapsed ? 'none' : 'block'};max-height:${contentMaxHeight};overflow-y:auto;overscroll-behavior:contain;padding:14px 18px;background:#ffffff;font-family:${CALCITE_FONT_FAMILY};font-size:14px;color:${CALCITE_TEXT_COLOR};outline:none;cursor:default;user-select:text;">
                ${CALCITE_INLINE_LOADER_HTML}
            </div>

            ${
                hits.length > 1
                    ? `
                <footer class="footer" style="display:flex;align-items:center;justify-content:space-between;border-top:${isCollapsed ? 'none' : `1px solid ${CALCITE_BORDER_COLOR}`};background:#ffffff;flex-shrink:0;height:38px;padding-bottom:${isCollapsed ? '2px' : '0'};cursor:default;">
                    <div style="display:flex;align-items:center;height:100%;">
                        <button type="button" data-agol-prev title="Show previous feature" aria-label="Show previous feature"
                            style="width:36px;height:100%;display:inline-flex;align-items:center;justify-content:center;background:transparent;border:none;color:${CALCITE_ICON_COLOR};cursor:pointer;">
                            ${CALCITE_PREV_SVG}
                        </button>
                        <button type="button" data-agol-next title="Show next feature" aria-label="Show next feature"
                            style="width:36px;height:100%;display:inline-flex;align-items:center;justify-content:center;background:transparent;border:none;color:${CALCITE_ICON_COLOR};cursor:pointer;">
                            ${CALCITE_NEXT_SVG}
                        </button>
                    </div>
                    <button type="button" data-agol-list title="Show all features" aria-label="Show all features"
                        style="display:inline-flex;align-items:center;gap:8px;height:${isCollapsed ? '26px' : '100%'};padding:0 12px;background:transparent;border:none;border-left:1px solid ${CALCITE_BORDER_COLOR};color:${CALCITE_TEXT_COLOR};font-family:${CALCITE_FONT_FAMILY};font-size:12px;font-weight:400;cursor:pointer;font-variant-numeric:tabular-nums;">
                        <span style="display:inline-flex;color:${CALCITE_ICON_COLOR};">${CALCITE_LIST_SVG}</span>
                        <span>${currentIdx + 1} of ${hits.length}</span>
                    </button>
                </footer>
            `
                    : ''
            }
        `;

        container
            .querySelectorAll(
                '[data-agol-dock], [data-agol-collapse], [data-agol-close], [data-agol-zoom], [data-agol-prev], [data-agol-next], [data-agol-list]'
            )
            .forEach((btn) => {
                btn.addEventListener('mouseenter', () => { btn.style.background = '#f3f3f3'; });
                btn.addEventListener('mouseleave', () => { btn.style.background = 'transparent'; });
            });

        container.querySelector('[data-agol-close]')?.addEventListener('click', (e) => {
            e.stopPropagation();
            closePopup();
        });

        container.querySelector('[data-agol-dock]')?.addEventListener('click', (e) => {
            e.stopPropagation();
            isDocked = !isDocked;
            renderActivePopup();
        });

        container.querySelector('[data-agol-collapse]')?.addEventListener('click', (e) => {
            e.stopPropagation();
            isCollapsed = !isCollapsed;
            populatePopupShell(container);
        });

        container.querySelector('[data-agol-zoom]')?.addEventListener('click', (e) => {
            e.stopPropagation();
            const bounds = hit.leafletLayer?.getBounds?.();
            if (bounds && bounds.isValid()) {
                leafletMapRef.fitBounds(bounds, { padding: [60, 60], maxZoom: 4, animate: false });
            } else if (hit.leafletLayer?.getLatLng) {
                leafletMapRef.setView(
                    hit.leafletLayer.getLatLng(),
                    Math.max(leafletMapRef.getZoom(), 2),
                    { animate: false }
                );
            }
        });

        container.querySelector('[data-agol-prev]')?.addEventListener('click', (e) => {
            e.stopPropagation();
            showFeatureList = false;
            activePopupState.currentIdx = (currentIdx - 1 + hits.length) % hits.length;
            populatePopupShell(container);
        });

        container.querySelector('[data-agol-next]')?.addEventListener('click', (e) => {
            e.stopPropagation();
            showFeatureList = false;
            activePopupState.currentIdx = (currentIdx + 1) % hits.length;
            populatePopupShell(container);
        });

        container.querySelector('[data-agol-list]')?.addEventListener('click', (e) => {
            e.stopPropagation();
            isCollapsed = false;
            showFeatureList = true;
            populatePopupShell(container);
        });

        if (isCollapsed) return;

        const host = container.querySelector('[data-agol-widget-host]');
        const titleEl = container.querySelector('[data-agol-header-title]');
        if (!host) return;

        const mods = await loadEsriModules();
        const fl = await prewarmLayer(hit.layerCfg);

        if (seq !== renderSeq || !host) return;

        if (mods && fl) {
            const props = hit.feature.properties || {};
            const oidField = fl.objectIdField || hit.meta?.objectIdField || 'OBJECTID';
            const ciKey = Object.keys(props).find((k) => k.toLowerCase() === oidField.toLowerCase());
            const oid =
                props[oidField] ??
                (ciKey ? props[ciKey] : undefined) ??
                props.OBJECTID ??
                props.OBJECTID_1 ??
                props.FID ??
                hit.feature.id;

            const targetSr =
                fl.spatialReference && !fl.spatialReference.isGeographic
                    ? fl.spatialReference
                    : { wkid: 3857 };

            try {
                const qStartMs = performance.now();
                let qRes = null;

                if (oid !== undefined && oid !== null && !Number.isNaN(Number(oid))) {
                    qRes = await fl.queryFeatures({
                        objectIds: [Number(oid)],
                        outFields: ['*'],
                        returnGeometry: true,
                        outSpatialReference: targetSr
                    });

                    if (!qRes?.features?.length) {
                        qRes = await fl.queryFeatures({
                            where: `${oidField} = ${Number(oid)}`,
                            outFields: ['*'],
                            returnGeometry: true,
                            outSpatialReference: targetSr
                        });
                    }
                }

                debugLog(
                    `Feature queryFeatures(OID=${oid}) finished in ${(performance.now() - qStartMs).toFixed(1)}ms (total since click: ${(performance.now() - popupOpenStartMs).toFixed(1)}ms)`
                );

                if (seq !== renderSeq) return;

                let graphic = qRes?.features?.[0];
                if (!graphic && mods.Graphic) {
                    graphic = new mods.Graphic({ attributes: { ...props } });
                }

                if (graphic) {
                    graphic.sourceLayer = fl;
                    graphic.layer = fl;
                    const resolvedTemplate =
                        fl.popupTemplate ||
                        (typeof fl.createPopupTemplate === 'function' ? fl.createPopupTemplate() : null);

                    host.innerHTML = '';
                    const shadowHost = document.createElement('div');
                    host.appendChild(shadowHost);
                    const shadow = shadowHost.attachShadow({ mode: 'open' });
                    activeShadowRoots.add(shadow);

                    // Forward any quarantined Calcite sheets + load Esri light theme ONLY inside ShadowRoot
                    forwardQuarantinedStylesToShadow(shadow);

                    const cssLink = document.createElement('link');
                    cssLink.rel = 'stylesheet';
                    cssLink.href = `${ESRI_BASE_URL}/esri/themes/light/main.css`;
                    shadow.appendChild(cssLink);

                    const themeStyle = document.createElement('style');
                    themeStyle.textContent = `
                        ${CALCITE_SCOPED_LOADER_CSS}

                        :host {
                            display: block;
                            --calcite-font-family: ${CALCITE_FONT_FAMILY};
                            --calcite-sans-family: ${CALCITE_FONT_FAMILY};
                            --calcite-color-text-1: ${CALCITE_TEXT_COLOR};
                            --calcite-color-text-2: ${CALCITE_TEXT_COLOR};
                            --calcite-color-text-3: #6a6a6a;
                            --calcite-color-brand: #6a6a6a;
                            --calcite-font-weight-bold: 600;
                            font-family: ${CALCITE_FONT_FAMILY};
                            color: ${CALCITE_TEXT_COLOR};
                            cursor: default;
                            user-select: text;
                            -webkit-user-select: text;
                            -webkit-font-smoothing: antialiased;
                        }

                        .agol-feature-elements-stack {
                            display: flex;
                            flex-direction: column;
                            gap: 12px;
                            width: 100%;
                        }
                        .agol-element-slot {
                            position: relative;
                            width: 100%;
                        }
                        .agol-element-slot--empty {
                            display: none !important;
                        }
                        .agol-slot-widget--pending {
                            position: absolute !important;
                            width: 1px !important;
                            height: 1px !important;
                            overflow: hidden !important;
                            opacity: 0 !important;
                            pointer-events: none !important;
                        }

                        .esri-widget,
                        .esri-feature,
                        arcgis-feature-next {
                            width: 100%;
                            background: transparent !important;
                            font-family: ${CALCITE_FONT_FAMILY} !important;
                            color: ${CALCITE_TEXT_COLOR} !important;
                            cursor: default;
                            user-select: text !important;
                            -webkit-user-select: text !important;
                        }
                        .esri-feature {
                            padding: 0 !important;
                        }
                        .esri-feature__content-element {
                            margin-bottom: 0 !important;
                        }

                        details {
                            display: block;
                        }
                        details > summary {
                            display: list-item;
                            cursor: pointer !important;
                            user-select: none;
                            -webkit-user-select: none;
                        }
                        .esri-feature-media__item img,
                        .esri-feature-content img {
                            max-width: 100%;
                            height: auto;
                        }
                        p, span, strong, b, i, td, th, div {
                            user-select: text;
                            -webkit-user-select: text;
                        }
                        p, td, th, strong, b, i {
                            cursor: text;
                        }
                        a, button, summary, [role="button"] {
                            cursor: pointer !important;
                        }
                    `;
                    shadow.appendChild(themeStyle);

                    mountStreamingPopupElements({
                        mods,
                        shadow,
                        baseGraphic: graphic,
                        fl,
                        resolvedTemplate,
                        targetSr,
                        titleEl,
                        seq
                    });

                    return;
                }
            } catch (err) {
                console.warn('[AGOL] Esri Feature widget query failed:', err);
            }
        }

        const entries = Object.entries(hit.feature.properties || {}).slice(0, 25);
        host.innerHTML = entries.length
            ? `<table style="width:100%;border-collapse:collapse;font-size:12px;color:${CALCITE_TEXT_COLOR};">${entries
                  .map(
                      ([k, v]) => `
                <tr style="border-bottom:1px solid #e5e7eb;">
                    <td style="padding:4px 8px 4px 0;font-weight:600;cursor:text;">${escapeHtml(k)}</td>
                    <td style="padding:4px 0;cursor:text;">${escapeHtml(v)}</td>
                </tr>`
                  )
                  .join('')}</table>`
            : '<div style="font-size:12px;color:#6b7280;">No attributes available.</div>';
    }

    function renderActivePopup() {
        if (!leafletMapRef || !activePopupState) return;

        const container = buildPopupShell();

        if (isDocked) {
            if (activePopup) {
                isTogglingDock = true;
                leafletMapRef.closePopup(activePopup);
                isTogglingDock = false;
                activePopup = null;
            }
            const dockEl = ensureDockedContainer();
            dockEl.innerHTML = '';
            dockEl.appendChild(container);
            dockEl.style.display = 'flex';
            populatePopupShell(container);
        } else {
            if (dockedPopupEl) {
                dockedPopupEl.style.display = 'none';
                dockedPopupEl.innerHTML = '';
            }

            activePopup = L.popup({
                maxWidth: 480,
                closeButton: false,
                className: 'agol-light-popup',
                autoPanPadding: [40, 40]
            })
                .setLatLng(activePopupState.latlng)
                .setContent(container)
                .openOn(leafletMapRef);

            const popupRoot = activePopup.getElement();
            if (popupRoot) {
                isolatePopupDomEvents(popupRoot);
                popupRoot.style.cursor = 'default';
            }

            const wrapper = popupRoot?.querySelector('.leaflet-popup-content-wrapper');
            const contentEl = popupRoot?.querySelector('.leaflet-popup-content');
            if (wrapper) {
                wrapper.style.padding = '0';
                wrapper.style.borderRadius = '4px';
                wrapper.style.overflow = 'hidden';
                wrapper.style.boxShadow = '0 6px 20px rgba(0,0,0,0.18)';
                wrapper.style.cursor = 'default';
            }
            if (contentEl) {
                contentEl.style.margin = '0';
                contentEl.style.width = 'auto';
                contentEl.style.cursor = 'default';
            }

            populatePopupShell(container);

            leafletMapRef.once('popupclose', (evt) => {
                if (evt.popup === activePopup && !isTogglingDock) {
                    destroyActiveFeatureWidgets();
                    clearSelectionHighlight();
                    activePopup = null;
                    activePopupState = null;
                }
            });
        }
    }

    function openPopup(hits, latlng) {
        if (!leafletMapRef || hits.length === 0) return;
        isCollapsed = false;
        showFeatureList = false;
        activePopupState = { hits, latlng, currentIdx: 0 };
        renderActivePopup();
    }

    // ========================================================
    // 5. MAP ATTACHMENT LIFECYCLE
    // ========================================================
    function attachMap(map, { clearHoverCursor } = {}) {
        installEsriStyleQuarantine();
        detachMap();
        leafletMapRef = map;
        onClearHoverCursor = clearHoverCursor || null;

        if (!leafletMapRef.getPane('agolSelectionPane')) {
            leafletMapRef.createPane('agolSelectionPane');
        }
        leafletMapRef.getPane('agolSelectionPane').style.zIndex = 310;
        leafletMapRef.getPane('agolSelectionPane').style.pointerEvents = 'none';

        selectionLayerGroup = L.layerGroup().addTo(leafletMapRef);
    }

    function detachMap() {
        closePopup();
        if (leafletMapRef && selectionLayerGroup && leafletMapRef.hasLayer(selectionLayerGroup)) {
            leafletMapRef.removeLayer(selectionLayerGroup);
        }
        selectionLayerGroup = null;
        leafletMapRef = null;
        onClearHoverCursor = null;
    }

    // Install quarantine immediately on script parse so even early Esri/Calcite global injections are caught
    installEsriStyleQuarantine();

    window.AgolPopupManager = {
        attachMap,
        detachMap,
        prewarmLayer,
        openPopup,
        closePopup,
        closeIfShowingLayer
    };
})();