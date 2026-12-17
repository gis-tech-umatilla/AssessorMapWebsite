/**
 * comparisontools.js
 * Stage 2 Comparison engines (Slider, Opacity, Transparency, Synced Side-by-Side)
 * + Unified High-DPI Vector (PDF) & High-Res Raster (TIFF) Viewport Patch Renderer
 * across Stage 1 (Calibration) and Stage 2 (Comparison).
 */
(() => {
    'use strict';

    // Ensure PDF.js Web Worker is active
    if (typeof pdfjsLib !== 'undefined' && !pdfjsLib.GlobalWorkerOptions.workerSrc) {
        const pdfVer = pdfjsLib.version || '3.4.120';
        pdfjsLib.GlobalWorkerOptions.workerSrc = `https://cdnjs.cloudflare.com/ajax/libs/pdf.js/${pdfVer}/pdf.worker.min.js`;
    }

    // Comparison State
    let activeComparisonMode = 'swipe';
    let primaryMap = null;
    let overlayOld = null;
    let overlayNew = null;
    let compBounds = null;
    let fullOldBounds = null;
    let initialCompZoom = null;
    let sliderMapPercentX = 50;

    // Side-by-Side Dual Leaflet Instances & Base Overlays
    let sideMapNew = null;
    let sideMapOld = null;
    let sideBaseNew = null;
    let sideBaseOld = null;
    let isSyncing = false;

    // ========================================================
    // VIEWPORT PATCH RENDERING STATE (Matches mapViewer.js)
    // ========================================================
    let calibPatchContext = null; // Active during Stage 1 Calibration
    let compPatchContext = null;  // Active during Stage 2 Comparison

    let calibPatchOverlay = null;
    let calibPatchUrl = null;

    let patchCompOld = null;
    let patchCompOldUrl = null;
    let patchCompNew = null;
    let patchCompNewUrl = null;
    let patchCompNewHasAlpha = false;

    let patchSideOld = null;
    let patchSideOldUrl = null;
    let patchSideNew = null;
    let patchSideNewUrl = null;

    let activePatchBounds = null;
    let activeOldPatchCoords = null; // { south, west, north, east } clamped to dimOld
    let activeNewPatchCoords = null; // { south, west, north, east } full viewport patch
    let activePatchTarget = null;    // 'calib' | 'primary' | 'sidebyside'
    let lastPatchZoom = null;

    let patchDebounceTimer = null;
    let activePatchTaskId = 0;
    let activeRenderTask = null;
    let isPatchRendering = false;
    let pendingSettledPatch = false;

    // DOM Elements
    let elements = {};

    function init(domElements) {
        elements = domElements;

        // Mode Switch Buttons
        elements.modeBtnOpacity?.addEventListener('click', () => setComparisonMode('opacity'));
        elements.modeBtnTransparency?.addEventListener('click', () => setComparisonMode('transparency'));
        elements.modeBtnSwipe?.addEventListener('click', () => setComparisonMode('swipe'));
        elements.modeBtnSideBySide?.addEventListener('click', () => setComparisonMode('sidebyside'));

        // Opacity Sliders
        elements.sliderOldOpacity?.addEventListener('input', (e) => {
            if (elements.valOldOpacity) elements.valOldOpacity.innerText = `${e.target.value}%`;
            if (activeComparisonMode === 'opacity') syncLayerVisualStates();
        });
        elements.sliderNewOpacity?.addEventListener('input', (e) => {
            if (elements.valNewOpacity) elements.valNewOpacity.innerText = `${e.target.value}%`;
            if (activeComparisonMode === 'opacity') syncLayerVisualStates();
        });

        // Transparency Sliders
        elements.sliderOldTransparency?.addEventListener('input', (e) => {
            if (elements.valOldTransparency) elements.valOldTransparency.innerText = `${e.target.value}%`;
            if (activeComparisonMode === 'transparency') syncLayerVisualStates();
        });
        elements.sliderNewTransparency?.addEventListener('input', (e) => {
            if (elements.valNewTransparency) elements.valNewTransparency.innerText = `${e.target.value}%`;
            if (activeComparisonMode === 'transparency') syncLayerVisualStates();
        });

        // Map-Locked Slider Drag & Wheel Passthrough
        if (elements.swipeHandle) {
            elements.swipeHandle.addEventListener('wheel', (e) => {
                if (!primaryMap) return;
                primaryMap.getContainer().dispatchEvent(new WheelEvent('wheel', {
                    clientX: e.clientX,
                    clientY: e.clientY,
                    deltaY: e.deltaY,
                    deltaX: e.deltaX,
                    deltaMode: e.deltaMode,
                    bubbles: true,
                    cancelable: true
                }));
            }, { passive: false });

            elements.swipeHandle.addEventListener('pointerdown', (e) => {
                if (activeComparisonMode !== 'swipe' || !compBounds || !primaryMap || e.button !== 0) return;
                e.preventDefault();
                e.stopPropagation();
                elements.swipeHandle.setPointerCapture(e.pointerId);

                const cropW = compBounds[1][1];

                const onMove = (moveEvt) => {
                    const containerPt = primaryMap.mouseEventToContainerPoint(moveEvt);
                    const mapLatLng = primaryMap.containerPointToLatLng(containerPt);
                    sliderMapPercentX = Math.max(0, Math.min(100, (mapLatLng.lng / cropW) * 100));
                    updateSwipePosition();
                };

                const onUp = (upEvt) => {
                    elements.swipeHandle.releasePointerCapture(upEvt.pointerId);
                    elements.swipeHandle.removeEventListener('pointermove', onMove);
                    elements.swipeHandle.removeEventListener('pointerup', onUp);
                };

                elements.swipeHandle.addEventListener('pointermove', onMove);
                elements.swipeHandle.addEventListener('pointerup', onUp);
            });
        }
    }

    // ========================================================
    // VISIBLE SHEET HIT-TEST (PREVENTS ZOOMING INTO EMPTY VOID)
    // ========================================================
    function isLatLngOnVisibleMap(latLng, targetPane = 'primary') {
        if (!compPatchContext || !compBounds || !latLng) return true;

        const { dimOld, dimNew, matrix, offsetX, offsetY, cropH } = compPatchContext;
        const ox = offsetX + latLng.lng;
        const oy = offsetY + (cropH - latLng.lat);

        const onOld = (ox >= 0 && ox <= dimOld.w && oy >= 0 && oy <= dimOld.h);
        const nx = matrix[0] * ox + matrix[1] * oy + matrix[2];
        const ny = matrix[3] * ox + matrix[4] * oy + matrix[5];
        const onNew = (nx >= 0 && nx <= dimNew.w && ny >= 0 && ny <= dimNew.h);

        if (activeComparisonMode === 'sidebyside') {
            return targetPane === 'old' ? onOld : onNew;
        }

        if (activeComparisonMode === 'swipe') {
            const splitLng = (sliderMapPercentX / 100) * compBounds[1][1];
            return latLng.lng <= splitLng ? (onNew || onOld) : onOld;
        }

        return onOld || onNew;
    }

    // ========================================================
    // LAYER OPACITY & CLIP-PATH SYNCHRONIZATION
    // ========================================================
    function getModeOpacities() {
        if (activeComparisonMode === 'opacity') {
            return {
                oldOp: Number(elements.sliderOldOpacity?.value ?? 100) / 100,
                newOp: Number(elements.sliderNewOpacity?.value ?? 50) / 100
            };
        }
        if (activeComparisonMode === 'transparency') {
            return {
                oldOp: (100 - Number(elements.sliderOldTransparency?.value ?? 0)) / 100,
                newOp: (100 - Number(elements.sliderNewTransparency?.value ?? 50)) / 100
            };
        }
        return { oldOp: 1.0, newOp: 1.0 };
    }

    function buildBaseClipPath(outerRightPct, cutHole, holeCoords) {
        const right = Math.max(0, Math.min(100, outerRightPct));

        if (!cutHole || !holeCoords || !compBounds) {
            return right >= 100
                ? 'none'
                : `polygon(0% 0%, ${right}% 0%, ${right}% 100%, 0% 100%)`;
        }

        const cropH = compBounds[1][0];
        const cropW = compBounds[1][1];

        const hL = Math.max(0, Math.min(right, (holeCoords.west / cropW) * 100));
        const hR = Math.max(0, Math.min(right, (holeCoords.east / cropW) * 100));
        const hT = Math.max(0, Math.min(100, ((cropH - holeCoords.north) / cropH) * 100));
        const hB = Math.max(0, Math.min(100, ((cropH - holeCoords.south) / cropH) * 100));

        if (hR <= hL || hB <= hT) {
            return right >= 100
                ? 'none'
                : `polygon(0% 0%, ${right}% 0%, ${right}% 100%, 0% 100%)`;
        }

        return `polygon(evenodd, 0% 0%, ${right}% 0%, ${right}% 100%, 0% 100%, 0% 0%, ${hL}% ${hT}%, ${hL}% ${hB}%, ${hR}% ${hB}%, ${hR}% ${hT}%, ${hL}% ${hT}%, 0% 0%)`;
    }

    function applyPatchNewSwipeClip(patchOverlay, coords) {
        if (!patchOverlay) return;
        const patchEl = patchOverlay.getElement();
        if (!patchEl) return;

        if (activeComparisonMode !== 'swipe' || !coords || !compBounds) {
            patchEl.style.clipPath = 'none';
            return;
        }

        const cropW = compBounds[1][1];
        const splitLng = (sliderMapPercentX / 100) * cropW;
        const patchSpanW = coords.east - coords.west;
        const patchPctX = patchSpanW > 0
            ? Math.max(0, Math.min(100, ((splitLng - coords.west) / patchSpanW) * 100))
            : 0;

        patchEl.style.clipPath = `polygon(0% 0%, ${patchPctX}% 0%, ${patchPctX}% 100%, 0% 100%)`;
    }

    function syncLayerVisualStates() {
        if (!overlayOld || !overlayNew) return;

        const { oldOp, newOp } = getModeOpacities();

        overlayOld.setOpacity(oldOp);
        overlayNew.setOpacity(newOp);
        if (patchCompOld) patchCompOld.setOpacity(oldOp);
        if (patchCompNew) patchCompNew.setOpacity(newOp);

        const oldImg = overlayOld.getElement();
        const newImg = overlayNew.getElement();

        if (oldImg) {
            const needOldHole = Boolean(patchCompOld && activeOldPatchCoords && oldOp < 0.999);
            oldImg.style.clipPath = buildBaseClipPath(100, needOldHole, activeOldPatchCoords);
        }

        if (newImg) {
            const outerRight = (activeComparisonMode === 'swipe') ? sliderMapPercentX : 100;
            const needNewHole = Boolean(
                patchCompNew &&
                activeNewPatchCoords &&
                (newOp < 0.999 || patchCompNewHasAlpha)
            );
            newImg.style.clipPath = buildBaseClipPath(outerRight, needNewHole, activeNewPatchCoords);
        }

        if (patchCompNew) {
            applyPatchNewSwipeClip(patchCompNew, activeNewPatchCoords);
        }
    }

    // ========================================================
    // STAGE 2 COMPARISON LIFECYCLE
    // ========================================================
    function startComparison({ urlOld, urlNew, bounds, fullOldBounds: fullBounds, map, initialZoom, patchContext }) {
        destroy();

        calibPatchContext = null;
        compPatchContext = patchContext || null;

        primaryMap = map;
        compBounds = bounds;
        fullOldBounds = fullBounds || bounds;
        initialCompZoom = initialZoom;

        overlayOld = L.imageOverlay(urlOld, compBounds, { pane: 'tilePane', zIndex: 100 }).addTo(primaryMap);
        overlayNew = L.imageOverlay(urlNew, compBounds, { pane: 'tilePane', zIndex: 200 }).addTo(primaryMap);

        setupSideBySide(urlNew, urlOld, compBounds);
        setComparisonMode(activeComparisonMode);
    }

    function setComparisonMode(mode) {
        const previousMode = activeComparisonMode;
        activeComparisonMode = mode;

        hidePatchOverlay();

        const defaultClass = "w-full py-2 px-3 text-xs font-bold rounded bg-black/20 hover:bg-black/30 text-slate-300 flex justify-between items-center cursor-pointer transition";
        const activeClass = "w-full py-2 px-3 text-xs font-bold rounded bg-[#1985a1] text-white flex justify-between items-center cursor-pointer transition shadow-md";

        if (elements.modeBtnOpacity) elements.modeBtnOpacity.className = (mode === 'opacity') ? activeClass : defaultClass;
        if (elements.modeBtnTransparency) elements.modeBtnTransparency.className = (mode === 'transparency') ? activeClass : defaultClass;
        if (elements.modeBtnSwipe) elements.modeBtnSwipe.className = (mode === 'swipe') ? activeClass : defaultClass;
        if (elements.modeBtnSideBySide) elements.modeBtnSideBySide.className = (mode === 'sidebyside') ? activeClass : defaultClass;

        elements.panelOpacityControl?.classList.toggle('hidden', mode !== 'opacity');
        elements.panelTransparencyControl?.classList.toggle('hidden', mode !== 'transparency');
        elements.swipeHandle?.classList.toggle('hidden', mode !== 'swipe');

        if (mode === 'sidebyside') {
            let targetCenter = compBounds ? L.latLngBounds(compBounds).getCenter() : null;
            let targetZoom = null;

            if (primaryMap && elements.primaryMapEl && elements.primaryMapEl.clientWidth > 0 && previousMode !== 'sidebyside') {
                targetCenter = primaryMap.getCenter();
                targetZoom = primaryMap.getZoom();
            }

            elements.primaryMapEl?.classList.add('hidden');
            if (elements.primaryMapEl) elements.primaryMapEl.style.display = 'none';

            elements.sideBySideContainer?.classList.remove('hidden');

            requestAnimationFrame(() => {
                if (sideMapNew && sideMapOld && compBounds) {
                    sideMapNew.invalidateSize();
                    sideMapOld.invalidateSize();

                    sideMapNew.setMaxBounds(null);
                    sideMapOld.setMaxBounds(null);

                    sideMapNew.setMinZoom(-20);
                    sideMapOld.setMinZoom(-20);

                    const sideFitZoom = sideMapNew.getBoundsZoom(compBounds, false, [10, 10]);
                    sideMapNew.setMinZoom(sideFitZoom);
                    sideMapOld.setMinZoom(sideFitZoom);

                    if (targetCenter && targetZoom != null && !isNaN(targetZoom)) {
                        const clampedZoom = Math.max(sideFitZoom, targetZoom);
                        sideMapNew.setView(targetCenter, clampedZoom, { animate: false });
                        sideMapOld.setView(targetCenter, clampedZoom, { animate: false });
                    } else {
                        sideMapNew.fitBounds(compBounds, { padding: [10, 10], animate: false });
                        sideMapOld.fitBounds(compBounds, { padding: [10, 10], animate: false });
                    }

                    scheduleViewportPatch(false);
                }
            });
        } else {
            let transferCenter = null;
            let transferZoom = null;

            if (previousMode === 'sidebyside' && sideMapNew && sideMapNew.getContainer().clientWidth > 0) {
                transferCenter = sideMapNew.getCenter();
                transferZoom = sideMapNew.getZoom();
            }

            elements.sideBySideContainer?.classList.add('hidden');

            elements.primaryMapEl?.classList.remove('hidden');
            if (elements.primaryMapEl) elements.primaryMapEl.style.display = 'block';

            if (primaryMap && compBounds) {
                primaryMap.invalidateSize();
                primaryMap.setMaxBounds(null);

                primaryMap.setMinZoom(-20);
                const primaryFitZoom = primaryMap.getBoundsZoom(compBounds, false, [10, 10]);
                initialCompZoom = primaryFitZoom;
                primaryMap.setMinZoom(primaryFitZoom);

                if (transferCenter && transferZoom != null && !isNaN(transferZoom)) {
                    primaryMap.setView(transferCenter, Math.max(primaryFitZoom, transferZoom), { animate: false });
                } else if (primaryMap.getZoom() < primaryFitZoom) {
                    primaryMap.fitBounds(compBounds, { padding: [10, 10], animate: false });
                }
            }

            if (!overlayNew || !overlayOld) return;

            syncLayerVisualStates();
            if (mode === 'swipe') {
                requestAnimationFrame(() => updateSwipePosition());
            }

            scheduleViewportPatch(false);
        }
    }

    function updateSwipePosition() {
        if (activeComparisonMode !== 'swipe' || !overlayNew || !compBounds || !primaryMap) return;
        const img = overlayNew.getElement();
        if (!img) return;

        const cropW = compBounds[1][1];
        const cropH = compBounds[1][0];

        const mapLng = (sliderMapPercentX / 100) * cropW;
        const pTop = primaryMap.latLngToContainerPoint(L.latLng(cropH, mapLng));
        const pBottom = primaryMap.latLngToContainerPoint(L.latLng(0, mapLng));
        const mapScreenHeight = pBottom.y - pTop.y;

        const fitZoom = initialCompZoom != null ? initialCompZoom : primaryMap.getZoom();
        const zoomScale = Math.max(1.0, primaryMap.getZoomScale(primaryMap.getZoom(), fitZoom));

        const lineWidth = Math.round(5 * zoomScale);
        const pillWidth = Math.round(22 * zoomScale);
        const pillHeight = Math.round(48 * zoomScale);
        const hitWidth = Math.max(36, pillWidth + 16);

        elements.swipeHandle.style.left = `${pTop.x - (hitWidth / 2)}px`;
        elements.swipeHandle.style.top = `${pTop.y}px`;
        elements.swipeHandle.style.width = `${hitWidth}px`;
        elements.swipeHandle.style.height = `${mapScreenHeight}px`;

        if (elements.swipeHandleLine) elements.swipeHandleLine.style.width = `${lineWidth}px`;
        if (elements.swipeHandleButton) {
            elements.swipeHandleButton.style.top = '50%';
            elements.swipeHandleButton.style.left = '50%';
            elements.swipeHandleButton.style.width = `${pillWidth}px`;
            elements.swipeHandleButton.style.height = `${pillHeight}px`;
            elements.swipeHandleButton.style.fontSize = `${Math.round(13 * zoomScale)}px`;
        }

        syncLayerVisualStates();
    }

    function setupSideBySide(urlNew, urlOld, bounds) {
        const mapOptions = {
            crs: L.CRS.Simple,
            minZoom: -10,
            maxZoom: 7,
            zoomSnap: 0.05,
            zoomDelta: 0.2,
            wheelPxPerZoomLevel: 80,
            wheelDebounceTime: 0,
            zoomAnimation: false,
            fadeAnimation: false,
            markerZoomAnimation: false,
            attributionControl: false,
            zoomControl: false
        };

        const syncMaps = (source, target) => {
            source.on('move', () => {
                if (isSyncing) return;
                isSyncing = true;
                target.setView(source.getCenter(), source.getZoom(), { animate: false });
                isSyncing = false;
            });
        };

        if (!sideMapNew) {
            sideMapNew = L.map('sideMapNew', mapOptions);

            sideMapNew.on('zoomstart', () => {
                if (activeComparisonMode === 'sidebyside') handleZoomStart();
            });
            sideMapNew.on('move', () => {
                if (activeComparisonMode === 'sidebyside') scheduleViewportPatch(true);
            });
            sideMapNew.on('zoomend moveend', () => {
                if (activeComparisonMode === 'sidebyside') scheduleViewportPatch(false);
            });
        }

        if (!sideMapOld) {
            sideMapOld = L.map('sideMapOld', mapOptions);
            syncMaps(sideMapNew, sideMapOld);
            syncMaps(sideMapOld, sideMapNew);
        }

        if (sideBaseNew) sideMapNew.removeLayer(sideBaseNew);
        if (sideBaseOld) sideMapOld.removeLayer(sideBaseOld);

        sideBaseNew = L.imageOverlay(urlNew, bounds, { pane: 'tilePane', zIndex: 100 }).addTo(sideMapNew);
        sideBaseOld = L.imageOverlay(urlOld, bounds, { pane: 'tilePane', zIndex: 100 }).addTo(sideMapOld);
    }

    // ========================================================
    // UNIFIED VIEWPORT PATCH ENGINE (PDF VECTOR + TIFF RASTER)
    // ========================================================
    function setCalibrationPatchContext({ map, page, tiffHighRes, bounds, initialFitZoom }) {
        hidePatchOverlay();
        compPatchContext = null;
        calibPatchContext = { map, page: page || null, tiffHighRes: tiffHighRes || null, bounds, initialFitZoom };
    }

    function clearCalibrationPatchContext() {
        hidePatchOverlay();
        calibPatchContext = null;
    }

    function handleZoomStart() {
        activePatchBounds = null;
        if (activeRenderTask) {
            try { activeRenderTask.cancel(); } catch (e) {}
            activeRenderTask = null;
        }
    }

    function removeOverlayAndRevoke(mapInstance, overlayRef, urlRef) {
        if (overlayRef && mapInstance) {
            try { mapInstance.removeLayer(overlayRef); } catch (e) {}
        }
        if (urlRef) {
            URL.revokeObjectURL(urlRef);
        }
    }

    function hidePatchOverlay() {
        ++activePatchTaskId;
        clearTimeout(patchDebounceTimer);
        pendingSettledPatch = false;

        if (activeRenderTask) {
            try { activeRenderTask.cancel(); } catch (e) {}
            activeRenderTask = null;
        }

        const calibMap = calibPatchContext?.map || primaryMap;
        removeOverlayAndRevoke(calibMap, calibPatchOverlay, calibPatchUrl);
        calibPatchOverlay = null;
        calibPatchUrl = null;

        removeOverlayAndRevoke(primaryMap, patchCompOld, patchCompOldUrl);
        patchCompOld = null;
        patchCompOldUrl = null;

        removeOverlayAndRevoke(primaryMap, patchCompNew, patchCompNewUrl);
        patchCompNew = null;
        patchCompNewUrl = null;
        patchCompNewHasAlpha = false;

        removeOverlayAndRevoke(sideMapOld, patchSideOld, patchSideOldUrl);
        patchSideOld = null;
        patchSideOldUrl = null;

        removeOverlayAndRevoke(sideMapNew, patchSideNew, patchSideNewUrl);
        patchSideNew = null;
        patchSideNewUrl = null;

        activePatchBounds = null;
        activeOldPatchCoords = null;
        activeNewPatchCoords = null;
        activePatchTarget = null;
        lastPatchZoom = null;

        if (overlayOld && overlayNew) {
            syncLayerVisualStates();
        }
    }

    async function preDecodeBlobUrl(url) {
        if (!url) return;
        try {
            const img = new Image();
            img.src = url;
            if (typeof img.decode === 'function') {
                await img.decode();
            }
        } catch (e) {}
    }

    /**
     * Renders an unwarped rectangular PDF crop (Stage 1 Calibration & Stage 2 Old Map).
     */
    async function renderAxisAlignedPdfPatch({ page, baseW, baseH, subX, subY, subW, subH, screenPixelW, taskId }) {
        const pdfViewport = page.getViewport({ scale: 1.0 });
        const pdfW = pdfViewport.width;
        const pdfH = pdfViewport.height;

        const cropPdfX = (subX / baseW) * pdfW;
        const cropPdfY = (subY / baseH) * pdfH;
        const cropPdfW = (subW / baseW) * pdfW;
        const cropPdfH = (subH / baseH) * pdfH;

        if (cropPdfW <= 0 || cropPdfH <= 0) return null;

        const dpr = window.devicePixelRatio || 1;
        let targetScale = Math.max(1.8, (screenPixelW / cropPdfW) * dpr * 1.15);

        let patchPixelW = Math.max(1, Math.round(cropPdfW * targetScale));
        let patchPixelH = Math.max(1, Math.round(cropPdfH * targetScale));

        const MAX_DIM = 1800;
        if (patchPixelW > MAX_DIM || patchPixelH > MAX_DIM) {
            const clampRatio = Math.min(MAX_DIM / patchPixelW, MAX_DIM / patchPixelH);
            targetScale *= clampRatio;
            patchPixelW = Math.max(1, Math.round(cropPdfW * targetScale));
            patchPixelH = Math.max(1, Math.round(cropPdfH * targetScale));
        }

        const patchCanvas = document.createElement('canvas');
        patchCanvas.width = patchPixelW;
        patchCanvas.height = patchPixelH;

        const ctx = patchCanvas.getContext('2d');
        const renderViewport = page.getViewport({ scale: targetScale });
        const transformMatrix = [1, 0, 0, 1, -cropPdfX * targetScale, -cropPdfY * targetScale];

        activeRenderTask = page.render({
            canvasContext: ctx,
            viewport: renderViewport,
            transform: transformMatrix
        });

        await activeRenderTask.promise;
        activeRenderTask = null;

        if (taskId !== activePatchTaskId) return null;

        const patchBlob = await new Promise(resolve => patchCanvas.toBlob(resolve, 'image/jpeg', 0.85));
        if (!patchBlob || taskId !== activePatchTaskId) return null;

        return URL.createObjectURL(patchBlob);
    }

    /**
     * Renders a high-resolution crop from a full-resolution TIFF RGBA buffer
     * (Stage 1 Calibration & Stage 2 Old Map) without holding a huge full-sheet texture in VRAM.
     */
    async function renderAxisAlignedTiffPatch({ tiffHighRes, baseW, baseH, subX, subY, subW, subH, screenPixelW, taskId }) {
        if (!tiffHighRes || !tiffHighRes.rgba || !tiffHighRes.w || !tiffHighRes.h) return null;

        const scaleX = tiffHighRes.w / baseW;
        const scaleY = tiffHighRes.h / baseH;

        const srcX = Math.max(0, Math.floor(subX * scaleX));
        const srcY = Math.max(0, Math.floor(subY * scaleY));
        const srcW = Math.min(tiffHighRes.w - srcX, Math.max(1, Math.ceil(subW * scaleX)));
        const srcH = Math.min(tiffHighRes.h - srcY, Math.max(1, Math.ceil(subH * scaleY)));

        if (srcW <= 0 || srcH <= 0) return null;

        const srcCanvas = document.createElement('canvas');
        srcCanvas.width = srcW;
        srcCanvas.height = srcH;
        const srcCtx = srcCanvas.getContext('2d');
        const subImgData = srcCtx.createImageData(srcW, srcH);
        const dstData = subImgData.data;
        const fullData = tiffHighRes.rgba;
        const fullStride = tiffHighRes.w * 4;
        const rowBytes = srcW * 4;

        for (let r = 0; r < srcH; r++) {
            const srcOff = (srcY + r) * fullStride + srcX * 4;
            const dstOff = r * rowBytes;
            dstData.set(fullData.subarray(srcOff, srcOff + rowBytes), dstOff);
        }
        srcCtx.putImageData(subImgData, 0, 0);

        const dpr = window.devicePixelRatio || 1;
        const desiredW = Math.max(1, Math.round(screenPixelW * dpr * 1.15));
        const aspect = srcH / srcW;
        let outW = Math.min(srcW, desiredW);
        let outH = Math.max(1, Math.round(outW * aspect));

        const MAX_DIM = 1600;
        if (outW > MAX_DIM || outH > MAX_DIM) {
            const clamp = Math.min(MAX_DIM / outW, MAX_DIM / outH);
            outW = Math.max(1, Math.round(outW * clamp));
            outH = Math.max(1, Math.round(outH * clamp));
        }

        if (taskId !== activePatchTaskId) return null;

        const outCanvas = document.createElement('canvas');
        outCanvas.width = outW;
        outCanvas.height = outH;
        const outCtx = outCanvas.getContext('2d');
        outCtx.imageSmoothingEnabled = true;
        outCtx.imageSmoothingQuality = 'high';
        outCtx.drawImage(srcCanvas, 0, 0, outW, outH);

        if (taskId !== activePatchTaskId) return null;

        const patchBlob = await new Promise(resolve => outCanvas.toBlob(resolve, 'image/jpeg', 0.88));
        if (!patchBlob || taskId !== activePatchTaskId) return null;

        return URL.createObjectURL(patchBlob);
    }

    /**
     * Directly renders pageNew from vector PDF operators through the exact inverse affine
     * alignment matrix (M_old_to_new^-1) onto the Stage 2 patch canvas.
     */
    async function renderWarpedPdfPatch({ pageNew, dimNew, matrix, oldX0, oldY0, oldSpanW, oldSpanH, screenPixelW, taskId }) {
        const pdfNewVp1 = pageNew.getViewport({ scale: 1.0 });
        const pdfNewW = pdfNewVp1.width;
        const pdfNewH = pdfNewVp1.height;

        const m00 = matrix[0], m01 = matrix[1], m02 = matrix[2];
        const m10 = matrix[3], m11 = matrix[4], m12 = matrix[5];

        const pdfPtsPerOldPxX = Math.hypot(m00 * (pdfNewW / dimNew.w), m10 * (pdfNewH / dimNew.h));
        const pdfPtsPerOldPxY = Math.hypot(m01 * (pdfNewW / dimNew.w), m11 * (pdfNewH / dimNew.h));
        const approxNewPdfW = Math.max(1, oldSpanW * (pdfPtsPerOldPxX || 1));

        const dpr = window.devicePixelRatio || 1;
        const desiredW = Math.max(approxNewPdfW * 1.8, screenPixelW * dpr * 1.15);

        let patchPixelW = Math.max(1, Math.round(desiredW));
        let patchPixelH = Math.max(1, Math.round(patchPixelW * (oldSpanH / oldSpanW)));

        const MAX_DIM = 1800;
        if (patchPixelW > MAX_DIM || patchPixelH > MAX_DIM) {
            const clampRatio = Math.min(MAX_DIM / patchPixelW, MAX_DIM / patchPixelH);
            patchPixelW = Math.max(1, Math.round(patchPixelW * clampRatio));
            patchPixelH = Math.max(1, Math.round(patchPixelH * clampRatio));
        }

        const sxOld = oldSpanW / patchPixelW;
        const syOld = oldSpanH / patchPixelH;
        const stepPdfMin = Math.min(
            sxOld * (pdfPtsPerOldPxX || 1),
            syOld * (pdfPtsPerOldPxY || 1)
        );
        const newRenderScale = Math.max(1.8, 1 / Math.max(1e-4, stepPdfMin));
        const renderViewport = pageNew.getViewport({ scale: newRenderScale });

        const kx = renderViewport.width / dimNew.w;
        const ky = renderViewport.height / dimNew.h;

        // Forward affine matrix F: patchCanvas (cx, cy) -> renderViewport (vx, vy)
        const f_a = kx * m00 * sxOld;
        const f_c = kx * m01 * syOld;
        const f_e = kx * (m00 * oldX0 + m01 * oldY0 + m02);

        const f_b = ky * m10 * sxOld;
        const f_d = ky * m11 * syOld;
        const f_f = ky * (m10 * oldX0 + m11 * oldY0 + m12);

        const det = f_a * f_d - f_b * f_c;
        if (Math.abs(det) < 1e-12) return null;

        const vpW = renderViewport.width;
        const vpH = renderViewport.height;
        const corners = [
            { vx: f_e, vy: f_f },
            { vx: f_a * patchPixelW + f_e, vy: f_b * patchPixelW + f_f },
            { vx: f_a * patchPixelW + f_c * patchPixelH + f_e, vy: f_b * patchPixelW + f_d * patchPixelH + f_f },
            { vx: f_c * patchPixelH + f_e, vy: f_d * patchPixelH + f_f }
        ];

        const minVx = Math.min(...corners.map(c => c.vx));
        const maxVx = Math.max(...corners.map(c => c.vx));
        const minVy = Math.min(...corners.map(c => c.vy));
        const maxVy = Math.max(...corners.map(c => c.vy));

        if (maxVx < 0 || minVx > vpW || maxVy < 0 || minVy > vpH) {
            return { url: null, hasAlpha: false };
        }

        const allCornersInside = corners.every(
            c => c.vx >= 0 && c.vx <= vpW && c.vy >= 0 && c.vy <= vpH
        );

        // Inverse affine matrix T = F^-1: renderViewport (vx, vy) -> patchCanvas (cx, cy)
        const a =  f_d / det;
        const b = -f_b / det;
        const c = -f_c / det;
        const d =  f_a / det;
        const e = (f_c * f_f - f_d * f_e) / det;
        const f = (f_b * f_e - f_a * f_f) / det;

        const patchCanvas = document.createElement('canvas');
        patchCanvas.width = patchPixelW;
        patchCanvas.height = patchPixelH;
        const ctx = patchCanvas.getContext('2d');

        if (!allCornersInside) {
            ctx.save();
            ctx.transform(a, b, c, d, e, f);
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(0, 0, vpW, vpH);
            ctx.restore();
        }

        activeRenderTask = pageNew.render({
            canvasContext: ctx,
            viewport: renderViewport,
            transform: [a, b, c, d, e, f],
            background: allCornersInside ? 'rgb(255,255,255)' : 'rgba(0,0,0,0)'
        });

        await activeRenderTask.promise;
        activeRenderTask = null;

        if (taskId !== activePatchTaskId) return null;

        const mime = allCornersInside ? 'image/jpeg' : 'image/png';
        const quality = allCornersInside ? 0.85 : undefined;
        const patchBlob = await new Promise(resolve => patchCanvas.toBlob(resolve, mime, quality));
        if (!patchBlob || taskId !== activePatchTaskId) return null;

        return {
            url: URL.createObjectURL(patchBlob),
            hasAlpha: !allCornersInside
        };
    }

    /**
     * Renders a warped/aligned high-res patch from a full-resolution TIFF RGBA buffer
     * using the inverse affine alignment matrix M_old_to_new^-1, keeping out-of-sheet
     * areas transparent via PNG alpha so no black border ever appears.
     */
    async function renderWarpedTiffPatch({ tiffHighResNew, dimNew, matrix, oldX0, oldY0, oldSpanW, oldSpanH, screenPixelW, taskId }) {
        if (!tiffHighResNew || !tiffHighResNew.rgba || !tiffHighResNew.w || !tiffHighResNew.h) return null;

        const m00 = matrix[0], m01 = matrix[1], m02 = matrix[2];
        const m10 = matrix[3], m11 = matrix[4], m12 = matrix[5];

        const dpr = window.devicePixelRatio || 1;
        const desiredW = Math.max(1, Math.round(screenPixelW * dpr * 1.15));
        let patchW = Math.min(1600, desiredW);
        let patchH = Math.max(1, Math.round(patchW * (oldSpanH / oldSpanW)));

        const MAX_DIM = 1600;
        if (patchW > MAX_DIM || patchH > MAX_DIM) {
            const clamp = Math.min(MAX_DIM / patchW, MAX_DIM / patchH);
            patchW = Math.max(1, Math.round(patchW * clamp));
            patchH = Math.max(1, Math.round(patchH * clamp));
        }

        const sxOld = oldSpanW / patchW;
        const syOld = oldSpanH / patchH;

        const f_a = m00 * sxOld;
        const f_c = m01 * syOld;
        const f_e = m00 * oldX0 + m01 * oldY0 + m02;

        const f_b = m10 * sxOld;
        const f_d = m11 * syOld;
        const f_f = m10 * oldX0 + m11 * oldY0 + m12;

        const det = f_a * f_d - f_b * f_c;
        if (Math.abs(det) < 1e-12) return null;

        const corners = [
            { nx: f_e, ny: f_f },
            { nx: f_a * patchW + f_e, ny: f_b * patchW + f_f },
            { nx: f_a * patchW + f_c * patchH + f_e, ny: f_b * patchW + f_d * patchH + f_f },
            { nx: f_c * patchH + f_e, ny: f_d * patchH + f_f }
        ];

        const minNx = Math.min(...corners.map(p => p.nx));
        const maxNx = Math.max(...corners.map(p => p.nx));
        const minNy = Math.min(...corners.map(p => p.ny));
        const maxNy = Math.max(...corners.map(p => p.ny));

        if (maxNx < 0 || minNx > dimNew.w || maxNy < 0 || minNy > dimNew.h) {
            return { url: null, hasAlpha: true };
        }

        const fullScaleX = tiffHighResNew.w / dimNew.w;
        const fullScaleY = tiffHighResNew.h / dimNew.h;

        const clipMinX = Math.max(0, Math.floor(minNx * fullScaleX));
        const clipMaxX = Math.min(tiffHighResNew.w, Math.ceil(maxNx * fullScaleX));
        const clipMinY = Math.max(0, Math.floor(minNy * fullScaleY));
        const clipMaxY = Math.min(tiffHighResNew.h, Math.ceil(maxNy * fullScaleY));

        const subW = clipMaxX - clipMinX;
        const subH = clipMaxY - clipMinY;
        if (subW <= 0 || subH <= 0) {
            return { url: null, hasAlpha: true };
        }

        const srcCanvas = document.createElement('canvas');
        srcCanvas.width = subW;
        srcCanvas.height = subH;
        const srcCtx = srcCanvas.getContext('2d');
        const subImg = srcCtx.createImageData(subW, subH);
        const subData = subImg.data;
        const fullData = tiffHighResNew.rgba;
        const fullStride = tiffHighResNew.w * 4;
        const rowBytes = subW * 4;

        for (let r = 0; r < subH; r++) {
            const srcOff = (clipMinY + r) * fullStride + clipMinX * 4;
            const dstOff = r * rowBytes;
            subData.set(fullData.subarray(srcOff, srcOff + rowBytes), dstOff);
        }
        srcCtx.putImageData(subImg, 0, 0);

        if (taskId !== activePatchTaskId) return null;

        const invA =  f_d / det;
        const invB = -f_b / det;
        const invC = -f_c / det;
        const invD =  f_a / det;
        const invE = (f_c * f_f - f_d * f_e) / det;
        const invF = (f_b * f_e - f_a * f_f) / det;

        const baseOffX = clipMinX / fullScaleX;
        const baseOffY = clipMinY / fullScaleY;
        const ksx = 1 / fullScaleX;
        const ksy = 1 / fullScaleY;

        const m_a = invA * ksx;
        const m_c = invC * ksy;
        const m_e = invA * baseOffX + invC * baseOffY + invE;

        const m_b = invB * ksx;
        const m_d = invD * ksy;
        const m_f = invB * baseOffX + invD * baseOffY + invF;

        const patchCanvas = document.createElement('canvas');
        patchCanvas.width = patchW;
        patchCanvas.height = patchH;
        const ctx = patchCanvas.getContext('2d');
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';

        ctx.save();
        ctx.transform(m_a, m_b, m_c, m_d, m_e, m_f);
        ctx.drawImage(srcCanvas, 0, 0);
        ctx.restore();

        if (taskId !== activePatchTaskId) return null;

        const patchBlob = await new Promise(resolve => patchCanvas.toBlob(resolve, 'image/png'));
        if (!patchBlob || taskId !== activePatchTaskId) return null;

        return {
            url: URL.createObjectURL(patchBlob),
            hasAlpha: true
        };
    }

    function scheduleViewportPatch(isMoving = false) {
        // --------------------------------------------------------
        // MODE 1: STAGE 1 CALIBRATION PATCHING (PDF OR TIFF)
        // --------------------------------------------------------
        if (calibPatchContext) {
            const { map, page, tiffHighRes, bounds, initialFitZoom } = calibPatchContext;
            if (!map || (!page && !tiffHighRes) || !bounds) {
                hidePatchOverlay();
                return;
            }

            const currentZoom = map.getZoom();
            if (currentZoom <= initialFitZoom + 0.15) {
                hidePatchOverlay();
                return;
            }

            const visibleBounds = map.getBounds();
            if (calibPatchOverlay && activePatchTarget === 'calib' && activePatchBounds) {
                const zoomDiff = Math.abs(currentZoom - (lastPatchZoom || 0));
                if (zoomDiff < 0.12 && activePatchBounds.contains(visibleBounds)) {
                    return;
                }
            }

            if (isPatchRendering) {
                if (!isMoving) pendingSettledPatch = true;
                return;
            }

            clearTimeout(patchDebounceTimer);
            const delay = isMoving ? 100 : 30;

            patchDebounceTimer = setTimeout(async () => {
                if (isPatchRendering || !calibPatchContext) return;
                const taskId = ++activePatchTaskId;

                const boundSouth = bounds[0][0];
                const boundWest = bounds[0][1];
                const boundNorth = bounds[1][0];
                const boundEast = bounds[1][1];
                const targetW = boundEast - boundWest;
                const targetH = boundNorth - boundSouth;

                const curVisible = map.getBounds();
                const south = Math.max(boundSouth, Math.min(boundNorth, curVisible.getSouth()));
                const north = Math.max(boundSouth, Math.min(boundNorth, curVisible.getNorth()));
                const west = Math.max(boundWest, Math.min(boundEast, curVisible.getWest()));
                const east = Math.max(boundWest, Math.min(boundEast, curVisible.getEast()));

                if (east <= west || north <= south) {
                    hidePatchOverlay();
                    return;
                }

                const padLng = (east - west) * 0.40;
                const padLat = (north - south) * 0.40;

                const cropWest = Math.max(boundWest, west - padLng);
                const cropEast = Math.min(boundEast, east + padLng);
                const cropSouth = Math.max(boundSouth, south - padLat);
                const cropNorth = Math.min(boundNorth, north + padLat);

                const swPt = map.latLngToContainerPoint(L.latLng(cropSouth, cropWest));
                const nePt = map.latLngToContainerPoint(L.latLng(cropNorth, cropEast));
                const cropScreenPixelW = Math.abs(nePt.x - swPt.x);
                if (cropScreenPixelW < 2) return;

                const subX = cropWest - boundWest;
                const subY = targetH - (cropNorth - boundSouth);
                const subW = cropEast - cropWest;
                const subH = cropNorth - cropSouth;

                isPatchRendering = true;
                try {
                    const newObjUrl = page
                        ? await renderAxisAlignedPdfPatch({
                            page,
                            baseW: targetW,
                            baseH: targetH,
                            subX,
                            subY,
                            subW,
                            subH,
                            screenPixelW: cropScreenPixelW,
                            taskId
                        })
                        : await renderAxisAlignedTiffPatch({
                            tiffHighRes,
                            baseW: targetW,
                            baseH: targetH,
                            subX,
                            subY,
                            subW,
                            subH,
                            screenPixelW: cropScreenPixelW,
                            taskId
                        });

                    if (newObjUrl && taskId === activePatchTaskId) {
                        const patchBounds = [[cropSouth, cropWest], [cropNorth, cropEast]];
                        const newOverlay = L.imageOverlay(newObjUrl, patchBounds, { pane: 'tilePane', zIndex: 205 });

                        newOverlay.once('load', () => {
                            if (taskId === activePatchTaskId && calibPatchContext) {
                                removeOverlayAndRevoke(map, calibPatchOverlay, calibPatchUrl);
                                calibPatchOverlay = newOverlay;
                                calibPatchOverlay.setZIndex(200);
                                calibPatchUrl = newObjUrl;

                                activePatchBounds = L.latLngBounds(patchBounds);
                                activePatchTarget = 'calib';
                                lastPatchZoom = map.getZoom();
                            } else {
                                removeOverlayAndRevoke(map, newOverlay, newObjUrl);
                            }
                        });

                        newOverlay.addTo(map);
                    }
                } catch (err) {
                    // Handled silently if cancelled mid-flight
                } finally {
                    isPatchRendering = false;
                    if (pendingSettledPatch) {
                        pendingSettledPatch = false;
                        scheduleViewportPatch(false);
                    }
                }
            }, delay);
            return;
        }

        // --------------------------------------------------------
        // MODE 2: STAGE 2 COMPARISON PATCHING (PDF OR TIFF)
        // --------------------------------------------------------
        const hasAnyPatchSource = Boolean(
            compPatchContext && (
                compPatchContext.pageOld ||
                compPatchContext.pageNew ||
                compPatchContext.tiffHighResOld ||
                compPatchContext.tiffHighResNew
            )
        );
        if (!hasAnyPatchSource || !compBounds) {
            return;
        }

        const isSideBySide = (activeComparisonMode === 'sidebyside');
        const activeMap = isSideBySide ? sideMapNew : primaryMap;
        if (!activeMap || !activeMap.getContainer() || activeMap.getContainer().clientWidth === 0) return;

        const compFitZoom = activeMap.getBoundsZoom(compBounds, false, [10, 10]);
        const currentZoom = activeMap.getZoom();

        // Check actual displayed screen pixel density vs base composite bitmap width
        const compSwPt = activeMap.latLngToContainerPoint(L.latLng(compBounds[0][0], compBounds[0][1]));
        const compNePt = activeMap.latLngToContainerPoint(L.latLng(compBounds[1][0], compBounds[1][1]));
        const compScreenPxW = Math.abs(compNePt.x - compSwPt.x) * (window.devicePixelRatio || 1);
        const baseBitmapW = compPatchContext.baseCanvasW || compBounds[1][1];

        if (currentZoom <= compFitZoom + 0.12 && compScreenPxW <= baseBitmapW * 1.05) {
            hidePatchOverlay();
            return;
        }

        const targetKey = isSideBySide ? 'sidebyside' : 'primary';
        const hasActivePatch = isSideBySide
            ? Boolean(patchSideOld || patchSideNew)
            : Boolean(patchCompOld || patchCompNew);

        const visibleBounds = activeMap.getBounds();
        if (hasActivePatch && activePatchTarget === targetKey && activePatchBounds) {
            const zoomDiff = Math.abs(currentZoom - (lastPatchZoom || 0));
            if (zoomDiff < 0.12 && activePatchBounds.contains(visibleBounds)) {
                return;
            }
        }

        if (isPatchRendering) {
            if (!isMoving) pendingSettledPatch = true;
            return;
        }

        clearTimeout(patchDebounceTimer);
        const delay = isMoving ? 100 : 30;

        patchDebounceTimer = setTimeout(async () => {
            if (isPatchRendering || !compPatchContext || !compBounds) return;
            const taskId = ++activePatchTaskId;

            const curIsSide = (activeComparisonMode === 'sidebyside');
            const curMap = curIsSide ? sideMapNew : primaryMap;
            if (!curMap || curMap.getContainer().clientWidth === 0) return;

            const boundSouth = compBounds[0][0];
            const boundWest = compBounds[0][1];
            const boundNorth = compBounds[1][0];
            const boundEast = compBounds[1][1];

            const curVisible = curMap.getBounds();
            const south = Math.max(boundSouth, Math.min(boundNorth, curVisible.getSouth()));
            const north = Math.max(boundSouth, Math.min(boundNorth, curVisible.getNorth()));
            const west = Math.max(boundWest, Math.min(boundEast, curVisible.getWest()));
            const east = Math.max(boundWest, Math.min(boundEast, curVisible.getEast()));

            if (east <= west || north <= south) {
                hidePatchOverlay();
                return;
            }

            const padLng = (east - west) * 0.40;
            const padLat = (north - south) * 0.40;

            const cropWest = Math.max(boundWest, west - padLng);
            const cropEast = Math.min(boundEast, east + padLng);
            const cropSouth = Math.max(boundSouth, south - padLat);
            const cropNorth = Math.min(boundNorth, north + padLat);

            const swPt = curMap.latLngToContainerPoint(L.latLng(cropSouth, cropWest));
            const nePt = curMap.latLngToContainerPoint(L.latLng(cropNorth, cropEast));
            const cropScreenPixelW = Math.abs(nePt.x - swPt.x);
            if (cropScreenPixelW < 2) return;

            const {
                pageOld,
                pageNew,
                tiffHighResOld,
                tiffHighResNew,
                dimOld,
                dimNew,
                matrix,
                offsetX,
                offsetY,
                cropH
            } = compPatchContext;

            const oldSpanW = cropEast - cropWest;
            const oldSpanH = cropNorth - cropSouth;

            // Clamp Old Map patch strictly to dimOld's sheet pixels [0..dimOld.w, 0..dimOld.h]
            const oldRawX0 = offsetX + cropWest;
            const oldRawY0 = offsetY + (cropH - cropNorth);
            const oldRawX1 = oldRawX0 + oldSpanW;
            const oldRawY1 = oldRawY0 + oldSpanH;

            const clampedOldX0 = Math.max(0, Math.min(dimOld.w, oldRawX0));
            const clampedOldY0 = Math.max(0, Math.min(dimOld.h, oldRawY0));
            const clampedOldX1 = Math.max(clampedOldX0, Math.min(dimOld.w, oldRawX1));
            const clampedOldY1 = Math.max(clampedOldY0, Math.min(dimOld.h, oldRawY1));

            const clampedOldW = clampedOldX1 - clampedOldX0;
            const clampedOldH = clampedOldY1 - clampedOldY0;

            let oldPatchBounds = null;
            let oldCoords = null;
            if (clampedOldW > 0.5 && clampedOldH > 0.5) {
                const oSouth = cropH - (clampedOldY1 - offsetY);
                const oNorth = cropH - (clampedOldY0 - offsetY);
                const oWest = clampedOldX0 - offsetX;
                const oEast = clampedOldX1 - offsetX;
                oldPatchBounds = [[oSouth, oWest], [oNorth, oEast]];
                oldCoords = { south: oSouth, west: oWest, north: oNorth, east: oEast };
            }

            const oldScreenPixelW = Math.max(2, cropScreenPixelW * (clampedOldW / Math.max(1, oldSpanW)));

            isPatchRendering = true;
            let nextOldUrl = null;
            let nextNewUrl = null;
            let nextNewHasAlpha = false;

            try {
                // 1. Render Old Map high-res patch within dimOld
                if (oldPatchBounds) {
                    if (pageOld) {
                        nextOldUrl = await renderAxisAlignedPdfPatch({
                            page: pageOld,
                            baseW: dimOld.w,
                            baseH: dimOld.h,
                            subX: clampedOldX0,
                            subY: clampedOldY0,
                            subW: clampedOldW,
                            subH: clampedOldH,
                            screenPixelW: oldScreenPixelW,
                            taskId
                        });
                    } else if (tiffHighResOld) {
                        nextOldUrl = await renderAxisAlignedTiffPatch({
                            tiffHighRes: tiffHighResOld,
                            baseW: dimOld.w,
                            baseH: dimOld.h,
                            subX: clampedOldX0,
                            subY: clampedOldY0,
                            subW: clampedOldW,
                            subH: clampedOldH,
                            screenPixelW: oldScreenPixelW,
                            taskId
                        });
                    }
                }

                if (taskId !== activePatchTaskId) {
                    if (nextOldUrl) URL.revokeObjectURL(nextOldUrl);
                    return;
                }

                // 2. Render aligned/warped New Map high-res patch
                if (pageNew) {
                    const warpedRes = await renderWarpedPdfPatch({
                        pageNew,
                        dimNew,
                        matrix,
                        oldX0: oldRawX0,
                        oldY0: oldRawY0,
                        oldSpanW,
                        oldSpanH,
                        screenPixelW: cropScreenPixelW,
                        taskId
                    });
                    if (warpedRes) {
                        nextNewUrl = warpedRes.url;
                        nextNewHasAlpha = warpedRes.hasAlpha;
                    }
                } else if (tiffHighResNew) {
                    const warpedTiffRes = await renderWarpedTiffPatch({
                        tiffHighResNew,
                        dimNew,
                        matrix,
                        oldX0: oldRawX0,
                        oldY0: oldRawY0,
                        oldSpanW,
                        oldSpanH,
                        screenPixelW: cropScreenPixelW,
                        taskId
                    });
                    if (warpedTiffRes) {
                        nextNewUrl = warpedTiffRes.url;
                        nextNewHasAlpha = warpedTiffRes.hasAlpha;
                    }
                }

                if (taskId !== activePatchTaskId) {
                    if (nextOldUrl) URL.revokeObjectURL(nextOldUrl);
                    if (nextNewUrl) URL.revokeObjectURL(nextNewUrl);
                    return;
                }

                await Promise.all([
                    preDecodeBlobUrl(nextOldUrl),
                    preDecodeBlobUrl(nextNewUrl)
                ]);

                if (taskId !== activePatchTaskId || !compPatchContext) {
                    if (nextOldUrl) URL.revokeObjectURL(nextOldUrl);
                    if (nextNewUrl) URL.revokeObjectURL(nextNewUrl);
                    return;
                }

                const newPatchBounds = [[cropSouth, cropWest], [cropNorth, cropEast]];
                const newCoords = { south: cropSouth, west: cropWest, north: cropNorth, east: cropEast };

                if (curIsSide) {
                    if (nextOldUrl && oldPatchBounds && sideMapOld) {
                        const newSideOldOverlay = L.imageOverlay(nextOldUrl, oldPatchBounds, { pane: 'tilePane', zIndex: 200 }).addTo(sideMapOld);
                        removeOverlayAndRevoke(sideMapOld, patchSideOld, patchSideOldUrl);
                        patchSideOld = newSideOldOverlay;
                        patchSideOldUrl = nextOldUrl;
                    } else {
                        if (nextOldUrl) URL.revokeObjectURL(nextOldUrl);
                        removeOverlayAndRevoke(sideMapOld, patchSideOld, patchSideOldUrl);
                        patchSideOld = null;
                        patchSideOldUrl = null;
                    }

                    if (nextNewUrl && sideMapNew) {
                        const newSideNewOverlay = L.imageOverlay(nextNewUrl, newPatchBounds, { pane: 'tilePane', zIndex: 200 }).addTo(sideMapNew);
                        removeOverlayAndRevoke(sideMapNew, patchSideNew, patchSideNewUrl);
                        patchSideNew = newSideNewOverlay;
                        patchSideNewUrl = nextNewUrl;
                    } else {
                        if (nextNewUrl) URL.revokeObjectURL(nextNewUrl);
                        removeOverlayAndRevoke(sideMapNew, patchSideNew, patchSideNewUrl);
                        patchSideNew = null;
                        patchSideNewUrl = null;
                    }

                    activeOldPatchCoords = oldCoords;
                    activeNewPatchCoords = newCoords;
                    activePatchBounds = L.latLngBounds(newPatchBounds);
                    activePatchTarget = 'sidebyside';
                    lastPatchZoom = curMap.getZoom();
                } else if (primaryMap) {
                    const { oldOp, newOp } = getModeOpacities();

                    if (nextOldUrl && oldPatchBounds) {
                        const newOldOverlay = L.imageOverlay(nextOldUrl, oldPatchBounds, {
                            pane: 'tilePane',
                            zIndex: 150,
                            opacity: oldOp
                        }).addTo(primaryMap);
                        removeOverlayAndRevoke(primaryMap, patchCompOld, patchCompOldUrl);
                        patchCompOld = newOldOverlay;
                        patchCompOldUrl = nextOldUrl;
                    } else {
                        if (nextOldUrl) URL.revokeObjectURL(nextOldUrl);
                        removeOverlayAndRevoke(primaryMap, patchCompOld, patchCompOldUrl);
                        patchCompOld = null;
                        patchCompOldUrl = null;
                    }

                    if (nextNewUrl) {
                        const newNewOverlay = L.imageOverlay(nextNewUrl, newPatchBounds, {
                            pane: 'tilePane',
                            zIndex: 250,
                            opacity: newOp
                        }).addTo(primaryMap);
                        applyPatchNewSwipeClip(newNewOverlay, newCoords);
                        removeOverlayAndRevoke(primaryMap, patchCompNew, patchCompNewUrl);
                        patchCompNew = newNewOverlay;
                        patchCompNewUrl = nextNewUrl;
                        patchCompNewHasAlpha = nextNewHasAlpha;
                    } else {
                        if (nextNewUrl) URL.revokeObjectURL(nextNewUrl);
                        removeOverlayAndRevoke(primaryMap, patchCompNew, patchCompNewUrl);
                        patchCompNew = null;
                        patchCompNewUrl = null;
                        patchCompNewHasAlpha = false;
                    }

                    activeOldPatchCoords = oldCoords;
                    activeNewPatchCoords = newCoords;
                    activePatchBounds = L.latLngBounds(newPatchBounds);
                    activePatchTarget = 'primary';
                    lastPatchZoom = curMap.getZoom();

                    syncLayerVisualStates();
                }
            } catch (err) {
                if (nextOldUrl && nextOldUrl !== patchCompOldUrl && nextOldUrl !== patchSideOldUrl) {
                    URL.revokeObjectURL(nextOldUrl);
                }
                if (nextNewUrl && nextNewUrl !== patchCompNewUrl && nextNewUrl !== patchSideNewUrl) {
                    URL.revokeObjectURL(nextNewUrl);
                }
            } finally {
                isPatchRendering = false;
                if (pendingSettledPatch) {
                    pendingSettledPatch = false;
                    scheduleViewportPatch(false);
                }
            }
        }, delay);
    }

    function destroy() {
        hidePatchOverlay();
        compPatchContext = null;

        if (primaryMap) {
            if (overlayOld) primaryMap.removeLayer(overlayOld);
            if (overlayNew) primaryMap.removeLayer(overlayNew);
            overlayOld = null;
            overlayNew = null;
        }
        if (sideMapNew && sideBaseNew) {
            sideMapNew.removeLayer(sideBaseNew);
            sideBaseNew = null;
        }
        if (sideMapOld && sideBaseOld) {
            sideMapOld.removeLayer(sideBaseOld);
            sideBaseOld = null;
        }

        compBounds = null;
        fullOldBounds = null;
        initialCompZoom = null;
        elements.swipeHandle?.classList.add('hidden');
        elements.sideBySideContainer?.classList.add('hidden');
    }

    function getActiveLeaflet() {
        if (calibPatchContext?.map) return calibPatchContext.map;
        return (activeComparisonMode === 'sidebyside') ? sideMapNew : primaryMap;
    }

    function getMode() {
        return activeComparisonMode;
    }

    function getCompBounds() {
        return compBounds;
    }

    window.scheduleViewportPatch = scheduleViewportPatch;
    window.hidePatchOverlay = hidePatchOverlay;

    window.ComparisonTools = {
        init,
        startComparison,
        setComparisonMode,
        updateSwipePosition,
        setupSideBySide,
        destroy,
        getActiveLeaflet,
        getMode,
        getCompBounds,
        isLatLngOnVisibleMap,
        setCalibrationPatchContext,
        clearCalibrationPatchContext,
        scheduleViewportPatch,
        hidePatchOverlay,
        handleZoomStart
    };
})();