/**
 * agolBasemapManager.js
 * - Orchestrates AGOL GIS overlay layers, CIM/legacy symbology, pane clipping, and layer toggle UI
 * - Fetches static sheet extent once per map/toggle (eliminates pan/zoom layer-rebuild flashing)
 * - Uses dedicated padded SVG renderer + zoomanim clip sync for flicker-free polyline rendering
 */
(() => {
    'use strict';

    let leafletMapRef = null;
    let mapBoundsRef = null;
    let rawPdfBuffer = null;
    let geoRef = null;
    let pdfVectorDataPromise = null;
    let agolLayerIndexMap = new Map();
    let agolLayerRenderers = new Map();

    let agolLayerGroups = new Map();
    let agolRenderedFeatures = new Map();
    let layerLoadedState = new Map(); // layerId -> boolean (already fetched & rendered for active map)
    let layerFetchSeq = new Map();    // layerId -> sequence counter to discard stale async fetches
    let layerMetaCache = new Map();

    let isHoveringPopupFeature = false;
    let panelOpen = false;

    let state = {
        layerToggles: {}
    };

    const els = {};

    function cacheDom() {
        els.control = document.getElementById('agolLayerControl');
        els.toggleBtn = document.getElementById('agolLayerToggleBtn');
        els.panel = document.getElementById('agolLayerPanel');
        els.layerList = document.getElementById('agolLayerList');
    }

    function getConfig() {
        const cfg = window.AGOL_CONFIG || {};
        return {
            enabled: cfg.enabled !== false,
            layers: Array.isArray(cfg.layers) ? cfg.layers : []
        };
    }

    function isLayerPopupEnabled(layerCfg) {
        return layerCfg?.popupEnabled === true;
    }

    function isVectorDerivedEnabled(layerCfg) {
        return layerCfg?.vectorDerivedCoordinates === true;
    }

    function getPdfVectorDataForCurrentMap() {
        if (!rawPdfBuffer || !mapBoundsRef || !window.AgolVectorSnapEngine) {
            return Promise.resolve({ isVector: false, points: [] });
        }
        if (!pdfVectorDataPromise) {
            pdfVectorDataPromise = window.AgolVectorSnapEngine.extractPdfVectorData(
                rawPdfBuffer,
                mapBoundsRef,
                geoRef?.bboxSimple
            );
        }
        return pdfVectorDataPromise;
    }

    function isViewToolActive() {
        const viewBtn = document.getElementById('tool-view');
        if (!viewBtn) return true;
        return viewBtn.classList.contains('bg-[#1985a1]');
    }

    function setFeatureHoverCursor(hovering) {
        if (isHoveringPopupFeature === hovering) return;
        isHoveringPopupFeature = hovering;

        const container = leafletMapRef?.getContainer?.();
        const svgOverlay = document.getElementById('vectorDrawingOverlay');

        if (container) {
            container.style.cursor = hovering ? 'pointer' : '';
        }
        if (svgOverlay) {
            if (hovering && isViewToolActive()) {
                svgOverlay.style.cursor = 'pointer';
            } else if (svgOverlay.style.cursor === 'pointer') {
                svgOverlay.style.cursor = '';
            }
        }
    }

    function stopMapInteraction(e) {
        e.stopPropagation();
    }

    function bindUiEvents() {
        cacheDom();
        if (!els.control || els.control._agolBound) return;
        els.control._agolBound = true;

        ['pointerdown', 'mousedown', 'click', 'dblclick'].forEach(evtName => {
            els.control.addEventListener(evtName, stopMapInteraction, { passive: false });
        });
        els.control.addEventListener('wheel', stopMapInteraction, { passive: true });

        els.toggleBtn?.addEventListener('click', () => {
            setPanelOpen(!panelOpen);
        });

        document.addEventListener('click', (e) => {
            if (panelOpen && els.control && !els.control.contains(e.target)) {
                setPanelOpen(false);
            }
            if (!isViewToolActive() && isHoveringPopupFeature) {
                setFeatureHoverCursor(false);
            }
        });
    }

    function setPanelOpen(open) {
        panelOpen = Boolean(open);
        els.panel?.classList.toggle('hidden', !panelOpen);
    }

    // ========================================================
    // 1. FLICKER-FREE PANE CLIPPING (INCLUDING ZOOM ANIMATIONS)
    // ========================================================
    function getLayerPaneName(layerIndex) {
        return `agolLayerPane_${layerIndex}`;
    }
    function ensureLayerPane(layerIndex) {
        if (!leafletMapRef) return null;
        const paneName = getLayerPaneName(layerIndex);
        let pane = leafletMapRef.getPane(paneName);
        if (!pane) {
            pane = leafletMapRef.createPane(paneName);
        }
        const totalLayers = getConfig().layers.length || 1;
        pane.style.zIndex = String(300 + (totalLayers - 1 - layerIndex));
        pane.style.pointerEvents = 'none';
        return pane;
    }
    function clipPaneToCorners(paneEl, sw, ne) {
        if (!paneEl || !sw || !ne) return;
        const left = Math.min(sw.x, ne.x);
        const right = Math.max(sw.x, ne.x);
        const top = Math.min(sw.y, ne.y);
        const bottom = Math.max(sw.y, ne.y);

        paneEl.style.clipPath = `polygon(${left}px ${top}px, ${right}px ${top}px, ${right}px ${bottom}px, ${left}px ${bottom}px)`;
    }

    function syncLayerClipping() {
        if (!leafletMapRef) return;
        const bounds = geoRef?.bboxSimple || mapBoundsRef;
        if (!bounds) return;

        const sw = leafletMapRef.latLngToLayerPoint(L.latLng(bounds[0][0], bounds[0][1]));
        const ne = leafletMapRef.latLngToLayerPoint(L.latLng(bounds[1][0], bounds[1][1]));

        agolLayerGroups.forEach((_, layerId) => {
            const idx = agolLayerIndexMap.get(layerId);
            if (typeof idx === 'number') {
                clipPaneToCorners(leafletMapRef.getPane(getLayerPaneName(idx)), sw, ne);
            }
        });
        clipPaneToCorners(leafletMapRef.getPane('agolSelectionPane'), sw, ne);
    }

    function handleZoomAnimClipping(e) {
        if (!leafletMapRef || typeof leafletMapRef._latLngToNewLayerPoint !== 'function') return;
        const bounds = geoRef?.bboxSimple || mapBoundsRef;
        if (!bounds) return;

        const sw = leafletMapRef._latLngToNewLayerPoint(L.latLng(bounds[0][0], bounds[0][1]), e.zoom, e.center);
        const ne = leafletMapRef._latLngToNewLayerPoint(L.latLng(bounds[1][0], bounds[1][1]), e.zoom, e.center);

        agolLayerGroups.forEach((_, layerId) => {
            const idx = agolLayerIndexMap.get(layerId);
            if (typeof idx === 'number') {
                clipPaneToCorners(leafletMapRef.getPane(getLayerPaneName(idx)), sw, ne);
            }
        });
        clipPaneToBounds(leafletMapRef.getPane('agolSelectionPane'), sw, ne);
    }

    // ========================================================
    // 2. AGOL ITEM METADATA & SYMBOLOGY (CIM + LEGACY ESRI)
    // ========================================================
    async function fetchLayerMetadata(layerCfg) {
        const baseServiceUrl = layerCfg.url.replace(/\/+$/, '');
        const layerIdx = Number.isInteger(layerCfg.layerId) ? layerCfg.layerId : 0;
        const cacheKey = `${layerCfg.itemId || ''}|${baseServiceUrl}/${layerIdx}`;

        if (layerMetaCache.has(cacheKey)) {
            return layerMetaCache.get(cacheKey);
        }

        const result = {
            renderer: null,
            transparency: 0,
            objectIdField: 'OBJECTID',
            geometryType: null,
            fields: []
        };

        const requests = [
            fetch(`${baseServiceUrl}/${layerIdx}?f=json`).then(r => r.ok ? r.json() : null).catch(() => null)
        ];

        if (layerCfg.itemId) {
            const portalUrl = (layerCfg.portalUrl || 'https://www.arcgis.com').replace(/\/+$/, '');
            requests.push(
                fetch(`${portalUrl}/sharing/rest/content/items/${layerCfg.itemId}/data?f=json`)
                    .then(r => r.ok ? r.json() : null)
                    .catch(() => null)
            );
        }

        const [serviceMeta, itemData] = await Promise.all(requests);

        if (serviceMeta) {
            result.renderer = serviceMeta?.drawingInfo?.renderer || null;
            result.transparency = Number(serviceMeta?.drawingInfo?.transparency || 0);
            result.objectIdField = serviceMeta.objectIdField || 'OBJECTID';
            result.geometryType = serviceMeta.geometryType || null;
            result.fields = Array.isArray(serviceMeta.fields) ? serviceMeta.fields : [];
        }

        if (itemData) {
            const itemLayers = Array.isArray(itemData.layers)
                ? itemData.layers
                : (Array.isArray(itemData.operationalLayers) ? itemData.operationalLayers : []);

            const matchedLayer =
                itemLayers.find(l => Number(l.id) === layerIdx) ||
                itemLayers[0] ||
                null;

            const itemDrawingInfo = matchedLayer?.layerDefinition?.drawingInfo;
            if (itemDrawingInfo?.renderer) {
                result.renderer = itemDrawingInfo.renderer;
            }
            if (typeof itemDrawingInfo?.transparency === 'number') {
                result.transparency = itemDrawingInfo.transparency;
            }
        }

        layerMetaCache.set(cacheKey, result);
        return result;
    }

    function esriColorToCss(esriColor, fallbackHex = '#f59e0b', fallbackAlpha = 1) {
        if (!Array.isArray(esriColor) || esriColor.length < 3) {
            return { color: fallbackHex, opacity: fallbackAlpha };
        }
        const [r, g, b, a = 255] = esriColor;
        const hex = `#${[r, g, b].map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('')}`;
        const opacity = Math.max(0, Math.min(1, (Number(a) / 255) * fallbackAlpha));
        return { color: hex, opacity };
    }

    function extractCimStyle(cimRef, layerOpacityMult = 1) {
        const cim = cimRef?.symbol || cimRef;
        const isLineSymbol = cim?.type === 'CIMLineSymbol';
        const layers = Array.isArray(cim?.symbolLayers) ? cim.symbolLayers : [];

        const style = {
            color: '#000000',
            weight: 0,
            opacity: 0,
            fill: !isLineSymbol,
            fillColor: '#000000',
            fillOpacity: 0
        };

        // In CIM JSON, index 0 is top-most visual layer; iterate bottom-up so index 0 wins
        for (let i = layers.length - 1; i >= 0; i--) {
            const sl = layers[i];
            if (!sl || sl.enable === false) continue;

            if (sl.type === 'CIMSolidStroke') {
                const c = esriColorToCss(sl.color, '#000000', layerOpacityMult);
                // Ignore completely transparent strokes so underlying visible strokes aren't wiped out
                if (c.opacity <= 0 && style.opacity > 0) continue;
                style.color = c.color;
                style.opacity = c.opacity;
                style.weight = Math.max(0.75, Number(sl.width || 1) * 1.33);

                const dashEffect = (sl.effects || []).find(e => e?.type === 'CIMGeometricEffectDashes');
                if (Array.isArray(dashEffect?.dashTemplate) && dashEffect.dashTemplate.length > 0) {
                    style.dashArray = dashEffect.dashTemplate.map(v => Math.max(1, Number(v) * 1.33)).join(', ');
                } else {
                    delete style.dashArray;
                }
            } else if (sl.type === 'CIMSolidFill' && !isLineSymbol) {
                const c = esriColorToCss(sl.color, '#000000', layerOpacityMult);
                style.fillColor = c.color;
                style.fillOpacity = c.opacity;
                style.fill = c.opacity > 0;
            }
        }

        return style;
    }

    function esriSymbolToLeafletStyle(symbol, fallbackStyle = {}, layerTransparency = 0, isLineGeometry = false) {
        const opacityMult = Math.max(0, Math.min(1, 1 - layerTransparency / 100));

        if (symbol?.type === 'CIMSymbolReference') {
            const cimStyle = extractCimStyle(symbol, opacityMult);
            if (isLineGeometry) {
                cimStyle.fill = false;
                cimStyle.fillOpacity = 0;
            }
            return cimStyle;
        }

        const isLineSym = isLineGeometry || symbol?.type === 'esriSLS';
        const base = {
            color: fallbackStyle.color || '#f59e0b',
            weight: fallbackStyle.weight ?? 1.5,
            opacity: (fallbackStyle.opacity ?? 0.95) * opacityMult,
            fill: !isLineSym,
            fillColor: fallbackStyle.fillColor || fallbackStyle.color || '#f59e0b',
            fillOpacity: isLineSym ? 0 : (fallbackStyle.fillOpacity ?? 0.08) * opacityMult
        };

        if (!symbol) return base;

        if (symbol.color) {
            const mainCol = esriColorToCss(symbol.color, base.color, opacityMult);
            if (isLineSym || symbol.type === 'esriSMS') {
                base.color = mainCol.color;
                base.opacity = mainCol.opacity;
            } else {
                base.fillColor = mainCol.color;
                base.fillOpacity = mainCol.opacity;
                base.fill = mainCol.opacity > 0;
            }
        }

        if (symbol.style === 'esriSFSNull' || symbol.style === 'none') {
            base.fill = false;
            base.fillOpacity = 0;
        }
        if (symbol.style === 'esriSLSDash') base.dashArray = '6, 4';
        else if (symbol.style === 'esriSLSDot') base.dashArray = '2, 4';
        else if (symbol.style === 'esriSLSDashDot') base.dashArray = '8, 4, 2, 4';

        if (typeof symbol.width === 'number') {
            base.weight = Math.max(0.75, symbol.width * 1.33);
        } else if (typeof symbol.size === 'number') {
            base.radius = Math.max(3, symbol.size * 0.5);
        }

        if (symbol.outline && !isLineSym) {
            const outCol = esriColorToCss(symbol.outline.color, base.color, opacityMult);
            base.color = outCol.color;
            base.opacity = outCol.opacity;
            if (typeof symbol.outline.width === 'number') {
                base.weight = Math.max(0.5, symbol.outline.width * 1.33);
            }
            if (symbol.outline.style === 'esriSLSNull' || symbol.outline.style === 'none') {
                base.opacity = 0;
                base.weight = 0;
            }
        }

        return base;
    }

    function resolveFeatureStyle(feature, meta, fallbackStyle) {
        const renderer = meta?.renderer;
        const trans = meta?.transparency || 0;
        const geomType = feature?.geometry?.type || '';
        const isLineGeom = geomType === 'LineString' || geomType === 'MultiLineString' || meta?.geometryType === 'esriGeometryPolyline';

        const base = esriSymbolToLeafletStyle(null, fallbackStyle, trans, isLineGeom);
        if (!renderer || !feature?.properties) return base;

        if (renderer.type === 'simple' && renderer.symbol) {
            return esriSymbolToLeafletStyle(renderer.symbol, fallbackStyle, trans, isLineGeom);
        }

        if (renderer.type === 'uniqueValue' && Array.isArray(renderer.uniqueValueInfos)) {
            const f1 = renderer.field1 ? feature.properties[renderer.field1] : undefined;
            const f2 = renderer.field2 ? feature.properties[renderer.field2] : undefined;
            const f3 = renderer.field3 ? feature.properties[renderer.field3] : undefined;
            const delim = renderer.fieldDelimiter || ', ';

            const targetKey = renderer.field2
                ? [f1, f2, f3].filter(v => v !== undefined && v !== null).join(delim)
                : String(f1 ?? '');

            const matched = renderer.uniqueValueInfos.find(info => String(info.value) === targetKey);
            if (matched?.symbol) {
                return esriSymbolToLeafletStyle(matched.symbol, fallbackStyle, trans, isLineGeom);
            }
            if (renderer.defaultSymbol) {
                return esriSymbolToLeafletStyle(renderer.defaultSymbol, fallbackStyle, trans, isLineGeom);
            }
        }

        if (renderer.type === 'classBreaks' && Array.isArray(renderer.classBreakInfos)) {
            const val = Number(feature.properties[renderer.field]);
            if (!Number.isNaN(val)) {
                const matched = renderer.classBreakInfos.find(
                    b => val >= Number(b.classMinValue ?? -Infinity) && val <= Number(b.classMaxValue ?? Infinity)
                );
                if (matched?.symbol) {
                    return esriSymbolToLeafletStyle(matched.symbol, fallbackStyle, trans, isLineGeom);
                }
            }
            if (renderer.defaultSymbol) {
                return esriSymbolToLeafletStyle(renderer.defaultSymbol, fallbackStyle, trans, isLineGeom);
            }
        }

        return base;
    }

    // ========================================================
    // 3. MAP INTERACTION (HIT-TEST, HOVER CURSOR, CLICK POPUP)
    // ========================================================
    function getPopupEnabledHitsAtLatLng(latlng, stopAtFirst = false) {
        if (!leafletMapRef || !geoRef || !window.AgolGeoEngine) return [];

        const b = geoRef.bboxSimple;
        if (b && (latlng.lat < b[0][0] || latlng.lat > b[1][0] || latlng.lng < b[0][1] || latlng.lng > b[1][1])) {
            return [];
        }

        const p1 = leafletMapRef.latLngToContainerPoint(latlng);
        const p2 = leafletMapRef.containerPointToLatLng(L.point(p1.x + 8, p1.y));
        const tol = Math.abs(p2.lng - latlng.lng);

        const hits = [];
        for (const layerCfg of getConfig().layers) {
            const layerId = layerCfg.id;
            const items = agolRenderedFeatures.get(layerId) || [];
            if (!state.layerToggles[layerId] || !items.length) continue;
            if (!isLayerPopupEnabled(items[0].layerCfg)) continue;

            for (let i = 0; i < items.length; i++) {
                const item = items[i];
                if (window.AgolGeoEngine.featureContainsPoint(item.feature, latlng.lng, latlng.lat, tol)) {
                    hits.push(item);
                    if (stopAtFirst) return hits;
                }
            }
        }
        return hits;
    }

    function handleMapMouseMoveForCursor(e) {
        if (!leafletMapRef || !geoRef || !isViewToolActive()) {
            setFeatureHoverCursor(false);
            return;
        }
        const hasHit = getPopupEnabledHitsAtLatLng(e.latlng, true).length > 0;
        setFeatureHoverCursor(hasHit);
    }

    function handleMapMouseOutForCursor() {
        setFeatureHoverCursor(false);
    }

    function handleMapClickForSelection(e) {
        if (!leafletMapRef || !geoRef || !isViewToolActive()) return;

        const hits = getPopupEnabledHitsAtLatLng(e.latlng, false);
        if (hits.length > 0) {
            window.AgolPopupManager?.openPopup(hits, e.latlng);
        } else {
            window.AgolPopupManager?.closePopup();
        }
    }

    // ========================================================
    // 4. AGOL LAYERS QUERY & RENDER (FETCHED ONCE PER MAP / TOGGLE)
    // ========================================================
    async function fetchAndRenderAgolLayer(layerCfg, { force = false } = {}) {
        if (!leafletMapRef || !geoRef || !window.AgolGeoEngine) return;
        const group = agolLayerGroups.get(layerCfg.id);
        if (!group) return;

        const nextSeq = (layerFetchSeq.get(layerCfg.id) || 0) + 1;

        if (!state.layerToggles[layerCfg.id]) {
            layerFetchSeq.set(layerCfg.id, nextSeq);
            layerLoadedState.set(layerCfg.id, false);
            group.clearLayers();
            agolRenderedFeatures.set(layerCfg.id, []);
            setFeatureHoverCursor(false);
            window.AgolPopupManager?.closeIfShowingLayer(layerCfg.id);
            return;
        }

        // Skip redundant network/SVG rebuilds if already rendered for the active sheet
        if (!force && layerLoadedState.get(layerCfg.id)) {
            return;
        }

        layerFetchSeq.set(layerCfg.id, nextSeq);

        if (isLayerPopupEnabled(layerCfg)) {
            window.AgolPopupManager?.prewarmLayer(layerCfg);
        }

        const [[minLat, minLon], [maxLat, maxLon]] = geoRef.bboxLatLon;
        const layerIdx = Number.isInteger(layerCfg.layerId) ? layerCfg.layerId : 0;
        const baseServiceUrl = layerCfg.url.replace(/\/+$/, '');

        const params = new URLSearchParams({
            f: 'geojson',
            where: layerCfg.where || '1=1',
            geometry: `${minLon},${minLat},${maxLon},${maxLat}`,
            geometryType: 'esriGeometryEnvelope',
            inSR: '4326',
            outSR: '4326',
            spatialRel: 'esriSpatialRelIntersects',
            returnGeometry: 'true',
            outFields: layerCfg.outFields || (isLayerPopupEnabled(layerCfg) ? '*' : 'OBJECTID')
        });

        // Ensure renderer classification fields are requested even when popupEnabled is false
        try {
            const meta = await fetchLayerMetadata(layerCfg);
            if (layerFetchSeq.get(layerCfg.id) !== nextSeq || !leafletMapRef) return;

            if (!layerCfg.outFields && !isLayerPopupEnabled(layerCfg) && meta?.renderer) {
                const neededFields = new Set([meta.objectIdField || 'OBJECTID']);
                ['field', 'field1', 'field2', 'field3'].forEach(k => {
                    if (meta.renderer[k]) neededFields.add(meta.renderer[k]);
                });
                params.set('outFields', Array.from(neededFields).join(','));
            }

            const res = await fetch(`${baseServiceUrl}/${layerIdx}/query?${params.toString()}`);
            if (!res.ok || layerFetchSeq.get(layerCfg.id) !== nextSeq || !leafletMapRef) return;

            const rawGeoJson = await res.json();
            let simpleGeoJson = window.AgolGeoEngine.projectGeoJsonToSimple(rawGeoJson, geoRef);
            if (!simpleGeoJson || !state.layerToggles[layerCfg.id] || layerFetchSeq.get(layerCfg.id) !== nextSeq) return;

            if (isVectorDerivedEnabled(layerCfg) && window.AgolVectorSnapEngine) {
                const pdfVectors = await getPdfVectorDataForCurrentMap();
                if (layerFetchSeq.get(layerCfg.id) !== nextSeq || !leafletMapRef) return;
                if (pdfVectors?.isVector) {
                    simpleGeoJson = window.AgolVectorSnapEngine.alignGeoJsonToPdfVectors(
                        simpleGeoJson,
                        pdfVectors,
                        mapBoundsRef,
                        layerCfg.vectorSnapOptions
                    );
                }
            }

            group.clearLayers();
            const fallbackStyle = layerCfg.style || {};
            const tracked = [];

            const layerIdxOrder = agolLayerIndexMap.get(layerCfg.id) ?? 0;
            const paneName = getLayerPaneName(layerIdxOrder);
            ensureLayerPane(layerIdxOrder);
            const layerRenderer = agolLayerRenderers.get(layerCfg.id);

            const geoJsonLayer = L.geoJSON(simpleGeoJson, {
                pane: paneName,
                renderer: layerRenderer || undefined,
                interactive: false,
                style: (feature) => resolveFeatureStyle(feature, meta, fallbackStyle),
                pointToLayer: (feature, latlng) => {
                    const st = resolveFeatureStyle(feature, meta, fallbackStyle);
                    return L.circleMarker(latlng, {
                        pane: paneName,
                        renderer: layerRenderer || undefined,
                        radius: st.radius || 5,
                        ...st,
                        interactive: false
                    });
                },
                onEachFeature: (feature, layer) => {
                    tracked.push({ feature, layerCfg, meta, leafletLayer: layer });
                }
            });

            geoJsonLayer.addTo(group);
            agolRenderedFeatures.set(layerCfg.id, tracked);
            layerLoadedState.set(layerCfg.id, true);
            syncLayerClipping();
        } catch (err) {
            console.warn(`[AGOL] Query error for ${layerCfg.name}:`, err);
        }
    }

    function refreshAllAgolLayers({ force = false } = {}) {
        if (!leafletMapRef || !geoRef) return;
        const layers = getConfig().layers || [];
        layers.forEach(layerCfg => fetchAndRenderAgolLayer(layerCfg, { force }));
    }

    // ========================================================
    // 5. PANEL UI & LIFECYCLE HOOKS
    // ========================================================
    function renderPanelLists() {
        const cfg = getConfig();

        if (els.layerList) {
            els.layerList.innerHTML = '';
            if (cfg.layers.length === 0) {
                els.layerList.innerHTML = `<div class="text-[11px] text-slate-400 italic py-1">No GIS layers configured.</div>`;
            } else {
                cfg.layers.forEach(layerCfg => {
                    const checked = Boolean(state.layerToggles[layerCfg.id]);
                    const row = document.createElement('label');
                    row.className = 'flex items-center justify-between px-2 py-1.5 rounded bg-black/20 hover:bg-black/35 cursor-pointer transition';

                    row.innerHTML = `
                        <span class="truncate text-slate-200 font-medium pr-2">${layerCfg.name || layerCfg.id}</span>
                        <input type="checkbox" data-agol-layer="${layerCfg.id}" ${checked ? 'checked' : ''} class="accent-[#1985a1] w-3.5 h-3.5 shrink-0 cursor-pointer outline-none">
                    `;

                    const input = row.querySelector('input');
                    input.addEventListener('change', () => {
                        state.layerToggles[layerCfg.id] = Boolean(input.checked);
                        fetchAndRenderAgolLayer(layerCfg);
                    });

                    els.layerList.appendChild(row);
                });
            }
        }
    }

    function init() {
        bindUiEvents();
    }

    async function onMapLoaded({ map, sheet1Bounds, pdfArrayBuffer }) {
        bindUiEvents();
        onMapUnloaded();

        const cfg = getConfig();
        if (!cfg.enabled || !map || !sheet1Bounds || !window.AgolGeoEngine) {
            els.control?.classList.add('hidden');
            return;
        }

        rawPdfBuffer = pdfArrayBuffer || rawPdfBuffer;
        const parsedGeoRef = await window.AgolGeoEngine.extractGeoreferenceFromPdf(rawPdfBuffer, sheet1Bounds);

        if (!parsedGeoRef || map !== window.leafletMap) {
            els.control?.classList.add('hidden');
            return;
        }

        geoRef = parsedGeoRef;
        leafletMapRef = map;
        mapBoundsRef = sheet1Bounds;

        window.AgolPopupManager?.attachMap(leafletMapRef, {
            clearHoverCursor: () => setFeatureHoverCursor(false)
        });

        (cfg.layers || []).forEach((layerCfg, idx) => {
            if (!(layerCfg.id in state.layerToggles)) {
                state.layerToggles[layerCfg.id] = Boolean(layerCfg.enabledByDefault);
            }
            agolLayerIndexMap.set(layerCfg.id, idx);
            layerLoadedState.set(layerCfg.id, false);

            const paneName = getLayerPaneName(idx);
            ensureLayerPane(idx);

            const renderer = L.svg({
                pane: paneName,
                padding: 1.0
            }).addTo(leafletMapRef);
            agolLayerRenderers.set(layerCfg.id, renderer);

            const group = L.layerGroup().addTo(leafletMapRef);
            agolLayerGroups.set(layerCfg.id, group);
        });

        renderPanelLists();
        syncLayerClipping();
        refreshAllAgolLayers({ force: true });

        leafletMapRef.on('move zoom viewreset moveend zoomend', syncLayerClipping);
        leafletMapRef.on('zoomanim', handleZoomAnimClipping);
        leafletMapRef.on('click', handleMapClickForSelection);
        leafletMapRef.on('mousemove', handleMapMouseMoveForCursor);
        leafletMapRef.on('mouseout', handleMapMouseOutForCursor);
        els.control?.classList.remove('hidden');
    }

    function onMapUnloaded() {
        setPanelOpen(false);
        setFeatureHoverCursor(false);
        window.AgolPopupManager?.detachMap();

        if (leafletMapRef) {
            leafletMapRef.off('move zoom viewreset moveend zoomend', syncLayerClipping);
            leafletMapRef.off('zoomanim', handleZoomAnimClipping);
            leafletMapRef.off('click', handleMapClickForSelection);
            leafletMapRef.off('mousemove', handleMapMouseMoveForCursor);
            leafletMapRef.off('mouseout', handleMapMouseOutForCursor);
            agolLayerGroups.forEach(group => {
                if (leafletMapRef.hasLayer(group)) leafletMapRef.removeLayer(group);
            });
            agolLayerRenderers.forEach(renderer => {
                if (leafletMapRef.hasLayer(renderer)) leafletMapRef.removeLayer(renderer);
            });
        }
        agolLayerRenderers.clear();
        agolLayerIndexMap.clear();
        agolLayerGroups.clear();
        agolRenderedFeatures.clear();
        layerLoadedState.clear();
        layerFetchSeq.clear();
        geoRef = null;
        pdfVectorDataPromise = null;
        leafletMapRef = null;
        mapBoundsRef = null;
        els.control?.classList.add('hidden');
    }

    window.AgolBasemapManager = {
        init,
        onMapLoaded,
        onMapUnloaded,
        setRawPdfBuffer(buf) {
            rawPdfBuffer = buf;
        }
    };
})();