/**
 * agolPopupManager.js
 * - Loads headless ArcGIS Maps SDK modules (FeatureLayer, Feature, Graphic)
 * - Renders Shadow-DOM isolated Calcite/AGOL popups with real Arcade evaluation
 * - Manages bottom-left docked / floating undocked state, collapse, pagination, feature list, and cyan selection halo
 */
(() => {
    'use strict';

    // Suppress noisy Esri Arcade $map execution errors in console
    if (!console._agolErrorFiltered) {
        console._agolErrorFiltered = true;
        const origConsoleError = console.error.bind(console);
        console.error = (...args) => {
            const first = typeof args[0] === 'string' ? args[0] : '';
            if (first.includes('arcadeFeatureUtils') || first.includes('arcade-execution-error')) {
                return;
            }
            origConsoleError(...args);
        };
    }

    const CALCITE_FONT_FAMILY = `"Avenir Next", "Avenir", "Helvetica Neue", sans-serif`;
    const CALCITE_TEXT_COLOR = '#4a5568';
    const CALCITE_HEADING_COLOR = '#4a5568';
    const CALCITE_ICON_COLOR = '#6a6a6a';
    const CALCITE_BORDER_COLOR = '#e2e5ea';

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

    let esriLayerCache = new Map();
    let esriModulesPromise = null;

    let activePopup = null;
    let dockedPopupEl = null;
    let activeFeatureWidget = null;
    let activePopupState = null; // { hits, latlng, currentIdx }
    let isDocked = true;
    let isCollapsed = false;
    let showFeatureList = false;
    let isTogglingDock = false;
    let renderSeq = 0;

    function stopMapInteraction(e) {
        e.stopPropagation();
    }

    // ========================================================
    // 1. HEADLESS ARCGIS SDK LOADER
    // ========================================================
    function waitForEsriRequire(timeoutMs = 10000) {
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
        if (esriModulesPromise) return esriModulesPromise;

        esriModulesPromise = (async () => {
            const ready = await waitForEsriRequire();
            if (!ready) {
                esriModulesPromise = null;
                return null;
            }
            return new Promise((resolve) => {
                try {
                    window.require(['esri/layers/FeatureLayer', 'esri/widgets/Feature', 'esri/Graphic'], (FeatureLayer, Feature, Graphic) => {
                        resolve({ FeatureLayer, Feature, Graphic });
                    });
                } catch (err) {
                    console.warn('[AGOL] Esri SDK load error:', err);
                    esriModulesPromise = null;
                    resolve(null);
                }
            });
        })();

        return esriModulesPromise;
    }

    function prewarmLayer(layerCfg) {
        const key = `${layerCfg.itemId || ''}|${layerCfg.url}|${layerCfg.layerId ?? 0}`;
        if (esriLayerCache.has(key)) return esriLayerCache.get(key);

        const promise = (async () => {
            const mods = await loadEsriModules();
            if (!mods) {
                esriLayerCache.delete(key);
                return null;
            }

            const opts = layerCfg.itemId
                ? {
                    portalItem: {
                        id: layerCfg.itemId,
                        ...(layerCfg.portalUrl ? { portal: { url: layerCfg.portalUrl } } : {})
                    },
                    layerId: Number.isInteger(layerCfg.layerId) ? layerCfg.layerId : 0
                }
                : {
                    url: `${layerCfg.url.replace(/\/+$/, '')}/${Number.isInteger(layerCfg.layerId) ? layerCfg.layerId : 0}`
                };

            const fl = new mods.FeatureLayer(opts);
            await fl.load();
            return fl;
        })().catch(err => {
            console.warn('[AGOL] Headless FeatureLayer load error:', err);
            esriLayerCache.delete(key);
            return null;
        });

        esriLayerCache.set(key, promise);
        return promise;
    }

    // ========================================================
    // 2. SCOPED FONTS, SELECTION HALO & POPUP DOM
    // ========================================================
    function ensureEsriAvenirFontLoaded() {
        if (document.getElementById('agolAvenirFontFaces')) return;
        const style = document.createElement('style');
        style.id = 'agolAvenirFontFaces';
        style.textContent = `
            @font-face {
                font-family: "Avenir Next";
                src: url("https://js.arcgis.com/4.31/esri/themes/base/fonts/avenir-next/Avenir_Next_W00_400.woff2") format("woff2");
                font-weight: 400;
                font-style: normal;
                font-display: swap;
            }
            @font-face {
                font-family: "Avenir Next";
                src: url("https://js.arcgis.com/4.31/esri/themes/base/fonts/avenir-next/Avenir_Next_W00_400_It.woff2") format("woff2");
                font-weight: 400;
                font-style: italic;
                font-display: swap;
            }
            @font-face {
                font-family: "Avenir Next";
                src: url("https://js.arcgis.com/4.31/esri/themes/base/fonts/avenir-next/Avenir_Next_W00_600.woff2") format("woff2");
                font-weight: 500;
                font-style: normal;
                font-display: swap;
            }
            @font-face {
                font-family: "Avenir Next";
                src: url("https://js.arcgis.com/4.31/esri/themes/base/fonts/avenir-next/Avenir_Next_W00_600.woff2") format("woff2");
                font-weight: 600;
                font-style: normal;
                font-display: swap;
            }
            @font-face {
                font-family: "Avenir Next";
                src: url("https://js.arcgis.com/4.31/esri/themes/base/fonts/avenir-next/Avenir_Next_W00_600.woff2") format("woff2");
                font-weight: 700;
                font-style: normal;
                font-display: swap;
            }
            @font-face {
                font-family: "Avenir Next";
                src: url("https://js.arcgis.com/4.31/esri/themes/base/fonts/avenir-next/Avenir_Next_W00_600_It.woff2") format("woff2");
                font-weight: 600;
                font-style: italic;
                font-display: swap;
            }
            @font-face {
                font-family: "Avenir Next";
                src: url("https://js.arcgis.com/4.31/esri/themes/base/fonts/avenir-next/Avenir_Next_W00_600_It.woff2") format("woff2");
                font-weight: 700;
                font-style: italic;
                font-display: swap;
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
            .agol-light-popup button,
            .agol-light-popup a {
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

    function destroyActiveFeatureWidget() {
        if (activeFeatureWidget) {
            try { activeFeatureWidget.destroy(); } catch {}
            activeFeatureWidget = null;
        }
    }

    function isolatePopupDomEvents(el) {
        ['pointerdown', 'mousedown', 'click', 'dblclick', 'mousemove'].forEach(evtName => {
            el.addEventListener(evtName, stopMapInteraction, { passive: false });
        });
        el.addEventListener('mouseenter', () => onClearHoverCursor?.());
        el.addEventListener('wheel', (e) => {
            e.stopPropagation();
        }, { passive: true });
    }

    function ensureDockedContainer() {
        ensureEsriAvenirFontLoaded();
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
        destroyActiveFeatureWidget();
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
        if (activePopupState?.hits?.some(h => h.layerCfg.id === layerId)) {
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
            pointToLayer: (feat, latlng) => L.circleMarker(latlng, {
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
        ensureEsriAvenirFontLoaded();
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
        const primary = props.account_id || props.map_tax || props.TLID || props.Taxlot || props.NAME || props.Name;
        const layerName = hit.layerCfg?.name || hit.layerCfg?.id || 'Feature';
        return primary ? `${layerName} — ${primary}` : `${layerName} #${idx + 1}`;
    }

    // ========================================================
    // 3. POPUP SHELL & ARCADE RENDERING
    // ========================================================
    async function populatePopupShell(container) {
        if (!activePopupState || !activePopupState.hits.length) return;

        const seq = ++renderSeq;
        const { hits, currentIdx } = activePopupState;
        const hit = hits[currentIdx];

        highlightFeature(hit.feature);
        destroyActiveFeatureWidget();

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
                        ${items.map(({ hit: h, idx }, i) => {
                            const selected = idx === currentIdx;
                            const iconSvg = selected ? CALCITE_CIRCLE_INSET_SVG : CALCITE_CIRCLE_SVG;
                            const borderBottom = i < items.length - 1 ? `border-bottom:1px solid #eceff3;` : '';
                            return `
                                <button type="button" data-agol-pick="${idx}" aria-selected="${selected}"
                                    style="display:flex;align-items:center;gap:12px;width:100%;text-align:left;padding:11px 14px;border:none;${borderBottom}background:${selected ? '#f3f8fa' : '#ffffff'};color:${CALCITE_TEXT_COLOR};font-family:${CALCITE_FONT_FAMILY};font-size:14px;cursor:pointer;">
                                    <span style="display:inline-flex;align-items:center;justify-content:center;color:${selected ? '#007ac2' : CALCITE_ICON_COLOR};flex-shrink:0;">
                                        ${iconSvg}
                                    </span>
                                    <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(getFeatureListLabel(h, idx))}</span>
                                </button>
                            `;
                        }).join('')}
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

            container.querySelectorAll('[data-agol-close], [data-agol-back]').forEach(btn => {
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

            container.querySelectorAll('[data-agol-pick]').forEach(btn => {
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
                        <h2 style="margin:0;font-size:15px;font-weight:400;color:${CALCITE_HEADING_COLOR};line-height:1.3;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;cursor:text;">${layerTitle}</h2>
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
                <div style="padding:12px 0;font-size:12px;color:#6b7280;">Loading popup...</div>
            </div>

            ${hits.length > 1 ? `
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
            ` : ''}
        `;

        container.querySelectorAll('[data-agol-dock], [data-agol-collapse], [data-agol-close], [data-agol-zoom], [data-agol-prev], [data-agol-next], [data-agol-list]').forEach(btn => {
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
                leafletMapRef.setView(hit.leafletLayer.getLatLng(), Math.max(leafletMapRef.getZoom(), 2), { animate: false });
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
        if (!host) return;

        const mods = await loadEsriModules();
        const fl = await prewarmLayer(hit.layerCfg);

        if (seq !== renderSeq || !host) return;

        if (mods && fl) {
            const props = hit.feature.properties || {};
            const oidField = fl.objectIdField || hit.meta?.objectIdField || 'OBJECTID';
            const oid = props[oidField] ?? props.OBJECTID ?? props.OBJECTID_1 ?? props.FID ?? hit.feature.id;

            try {
                let qRes = await fl.queryFeatures({
                    objectIds: [Number(oid)],
                    outFields: ['*'],
                    returnGeometry: true,
                    outSpatialReference: { wkid: 3857 }
                });

                if (!qRes?.features?.length && oid !== undefined && oid !== null) {
                    qRes = await fl.queryFeatures({
                        where: `${oidField} = ${Number(oid)}`,
                        outFields: ['*'],
                        returnGeometry: true,
                        outSpatialReference: { wkid: 3857 }
                    });
                }

                if (seq !== renderSeq) return;

                let graphic = qRes?.features?.[0];
                if (!graphic && mods.Graphic) {
                    graphic = new mods.Graphic({ attributes: { ...props } });
                }

                if (graphic) {
                    graphic.sourceLayer = fl;
                    graphic.layer = fl;
                    graphic.popupTemplate = fl.popupTemplate;

                    host.innerHTML = '';
                    const shadowHost = document.createElement('div');
                    host.appendChild(shadowHost);
                    const shadow = shadowHost.attachShadow({ mode: 'open' });

                    const cssLink = document.createElement('link');
                    cssLink.rel = 'stylesheet';
                    cssLink.href = 'https://js.arcgis.com/4.31/esri/themes/light/main.css';
                    shadow.appendChild(cssLink);

                    const themeStyle = document.createElement('style');
                    themeStyle.textContent = `
                        :host {
                            --calcite-font-family: ${CALCITE_FONT_FAMILY};
                            --calcite-sans-family: ${CALCITE_FONT_FAMILY};
                            --calcite-color-text-1: ${CALCITE_TEXT_COLOR};
                            --calcite-color-text-2: ${CALCITE_TEXT_COLOR};
                            --calcite-color-text-3: #6a6a6a;
                            --calcite-font-weight-bold: 600;
                            font-family: ${CALCITE_FONT_FAMILY};
                            color: ${CALCITE_TEXT_COLOR};
                            cursor: default;
                            user-select: text;
                            -webkit-user-select: text;
                            -webkit-font-smoothing: antialiased;
                        }
                        .esri-widget,
                        arcgis-feature-next {
                            font-family: ${CALCITE_FONT_FAMILY} !important;
                            color: ${CALCITE_TEXT_COLOR} !important;
                            cursor: default;
                            user-select: text !important;
                            -webkit-user-select: text !important;
                        }
                        p, span, strong, b, i, td, th, div {
                            user-select: text;
                            -webkit-user-select: text;
                        }
                        p, td, th, strong, b, i {
                            cursor: text;
                        }
                        a, button, summary {
                            cursor: pointer !important;
                        }
                    `;
                    shadow.appendChild(themeStyle);

                    const widgetDiv = document.createElement('div');
                    shadow.appendChild(widgetDiv);

                    activeFeatureWidget = new mods.Feature({
                        graphic,
                        container: widgetDiv,
                        spatialReference: graphic.geometry?.spatialReference || { wkid: 3857 },
                        visibleElements: { title: false }
                    });
                    return;
                }
            } catch (err) {
                console.warn('[AGOL] Esri Feature widget query failed:', err);
            }
        }

        const entries = Object.entries(hit.feature.properties || {}).slice(0, 15);
        host.innerHTML = entries.length
            ? `<table style="width:100%;border-collapse:collapse;font-size:12px;color:${CALCITE_TEXT_COLOR};">${entries.map(([k, v]) => `
                <tr style="border-bottom:1px solid #e5e7eb;">
                    <td style="padding:4px 8px 4px 0;font-weight:600;cursor:text;">${escapeHtml(k)}</td>
                    <td style="padding:4px 0;cursor:text;">${escapeHtml(v)}</td>
                </tr>`).join('')}</table>`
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
                    destroyActiveFeatureWidget();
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
    // 4. MAP ATTACHMENT LIFECYCLE
    // ========================================================
    function attachMap(map, { clearHoverCursor } = {}) {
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

    window.AgolPopupManager = {
        attachMap,
        detachMap,
        prewarmLayer,
        openPopup,
        closePopup,
        closeIfShowingLayer
    };
})();