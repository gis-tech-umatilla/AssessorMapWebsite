/**
 * calibrationManager.js
 * Stage 1: Point selection, SVG polygon/mask rendering, OSNAP indicator,
 * floating instruction badges, and Click-to-Focus Leaflet inset preview
 * with independent high-DPI PDF vector patch rendering.
 */
(() => {
    'use strict';

    // Internal State
    let pointsNew = [];
    let pointsOld = [];
    let currentActiveTab = 'New';
    let isCalibrating = false;

    let primaryMap = null;
    let currentMapBounds = null;
    let initialCalibZoom = null;

    let spatialGridNew = null;
    let spatialGridOld = null;
    let activeSnappedPoint = null;
    let lastKnownMousePct = null;
    let lastClickTime = 0;

    // Inset Map & Source State
    let pdfImageNew = null;
    let newMapImgUrl = null;
    let newMapGeneratedUrl = null;
    let newMapPdfPage = null;
    let dimNew = { w: 0, h: 0 };

    // Inset Leaflet Instance State
    let insetMap = null;
    let insetContainerEl = null;
    let insetWrapperEl = null;
    let insetBaseOverlay = null;
    let insetSvgOverlay = null;
    let insetPolyEl = null;
    let insetSheetBounds = null;
    let insetSelectionBounds = null;
    let insetMinZoom = -12;
    let isInsetFocused = false;
    let insetFocusBadgeEl = null;
    let insetResetBtnEl = null;

    // Inset Vector Patch Rendering State
    let insetPatchOverlay = null;
    let insetPatchUrl = null;
    let insetActivePatchBounds = null;
    let insetLastPatchZoom = null;
    let insetPatchTimer = null;
    let insetPatchTaskId = 0;
    let insetRenderTask = null;
    let isInsetPatchRendering = false;
    let pendingInsetPatch = false;

    // DOM Elements
    let elements = {};

    function init(domElements) {
        elements = domElements;
        ensureInsetDomUpgraded();
    }

    /**
     * Upgrades #insetPreviewCard from a static 2D canvas to an interactive
     * Click-to-Focus Leaflet viewport.
     */
    function ensureInsetDomUpgraded() {
        if (!elements.insetPreviewCard) return;

        insetWrapperEl = elements.insetCanvasWrapper || document.getElementById('insetCanvasWrapper');
        if (!insetWrapperEl && elements.insetPreviewCanvas) {
            insetWrapperEl = elements.insetPreviewCanvas.parentElement;
        }
        if (!insetWrapperEl) return;

        insetWrapperEl.classList.remove('pointer-events-none', 'p-1', 'bg-white/10');
        insetWrapperEl.classList.add('bg-[#cbd5e1]', 'border', 'border-black/30', 'rounded-lg');
        insetWrapperEl.style.height = '220px';

        if (elements.insetPreviewCanvas) {
            elements.insetPreviewCanvas.classList.add('hidden');
            elements.insetPreviewCanvas.style.display = 'none';
        }

        insetContainerEl = elements.insetLeafletMap || document.getElementById('insetLeafletMap');
        if (!insetContainerEl) {
            insetContainerEl = document.createElement('div');
            insetContainerEl.id = 'insetLeafletMap';
            insetContainerEl.className = 'w-full h-full';
            insetWrapperEl.appendChild(insetContainerEl);
        }

        insetFocusBadgeEl = elements.insetFocusBadge || document.getElementById('insetFocusBadge');
        if (!insetFocusBadgeEl) {
            const headerRow = elements.insetPreviewCard.querySelector('.border-b');
            const titleSpan = headerRow?.querySelector('span');
            if (headerRow && titleSpan) {
                const titleGroup = document.createElement('div');
                titleGroup.className = 'flex items-center space-x-1.5 min-w-0';
                titleSpan.parentNode.insertBefore(titleGroup, titleSpan);
                titleGroup.appendChild(titleSpan);

                insetFocusBadgeEl = document.createElement('span');
                insetFocusBadgeEl.id = 'insetFocusBadge';
                titleGroup.appendChild(insetFocusBadgeEl);
            }
        }

        if (elements.insetZoomOutBtn) {
            elements.insetZoomOutBtn.disabled = false;
            elements.insetZoomOutBtn.className = 'px-1.5 py-0.5 bg-[#1985a1] hover:bg-[#1985a1]/80 text-white text-[10px] font-bold rounded cursor-pointer transition';
        }

        insetResetBtnEl = elements.insetZoomResetBtn || document.getElementById('insetZoomResetBtn');
        if (!insetResetBtnEl && elements.insetZoomOutBtn?.parentElement) {
            insetResetBtnEl = document.createElement('button');
            insetResetBtnEl.id = 'insetZoomResetBtn';
            insetResetBtnEl.type = 'button';
            insetResetBtnEl.title = 'Reset View';
            insetResetBtnEl.innerText = '↺';
            insetResetBtnEl.className = 'px-1.5 py-0.5 bg-slate-700 hover:bg-slate-600 text-slate-200 text-[10px] font-bold rounded cursor-pointer transition';
            elements.insetZoomOutBtn.parentElement.appendChild(insetResetBtnEl);
        }

        bindInsetInteractionEvents();
        updateFocusVisuals(false);
    }

    function updateFocusVisuals(focused) {
        if (focused) {
            elements.insetPreviewCard?.classList.add('ring-2', 'ring-[#8AFF47]');
            insetWrapperEl?.classList.add('inset-focused');
            if (insetFocusBadgeEl) {
                insetFocusBadgeEl.innerText = 'Active';
                insetFocusBadgeEl.className = 'text-[9px] font-bold px-1.5 py-0.5 rounded bg-[#8AFF47]/20 text-[#8AFF47] shrink-0';
            }
        } else {
            elements.insetPreviewCard?.classList.remove('ring-2', 'ring-[#8AFF47]');
            insetWrapperEl?.classList.remove('inset-focused');
            if (insetFocusBadgeEl) {
                insetFocusBadgeEl.innerText = 'Click to pan/zoom';
                insetFocusBadgeEl.className = 'text-[9px] font-semibold px-1.5 py-0.5 rounded bg-black/30 text-slate-400 shrink-0';
            }
        }
    }

    function setInsetFocus(focused) {
        isInsetFocused = focused;
        updateFocusVisuals(focused);

        if (!insetMap) return;

        if (focused) {
            insetMap.dragging.enable();
            insetMap.scrollWheelZoom.enable();
            insetMap.doubleClickZoom.enable();
            insetMap.touchZoom.enable();
            insetMap.boxZoom.enable();
        } else {
            insetMap.dragging.disable();
            insetMap.scrollWheelZoom.disable();
            insetMap.doubleClickZoom.disable();
            insetMap.touchZoom.disable();
            insetMap.boxZoom.disable();
        }
    }

    function bindInsetInteractionEvents() {
        if (!elements.insetPreviewCard || elements.insetPreviewCard._insetEventsBound) return;
        elements.insetPreviewCard._insetEventsBound = true;

        // Focus inset card when clicked anywhere inside it
        elements.insetPreviewCard.addEventListener('pointerdown', () => {
            if (!isInsetFocused) {
                setInsetFocus(true);
            }
        });

        // Unfocus when clicking anywhere outside #insetPreviewCard
        document.addEventListener('pointerdown', (e) => {
            if (!isInsetFocused || !elements.insetPreviewCard) return;
            if (!elements.insetPreviewCard.contains(e.target)) {
                setInsetFocus(false);
            }
        }, true);

        // Escape key also releases focus
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && isInsetFocused) {
                setInsetFocus(false);
            }
        });

        // 1. CAPTURE-PHASE wheel guard:
        //    - If unfocused: let sidebar scroll naturally (Leaflet scrollWheelZoom is disabled)
        //    - If focused & cursor is outside the map sheet: block out-of-bounds zooming
        //    - Otherwise: do NOT call stopPropagation here so the event reaches #insetLeafletMap!
        insetWrapperEl?.addEventListener('wheel', (e) => {
            if (!isInsetFocused || !insetMap || !insetSheetBounds) return;

            const containerPt = insetMap.mouseEventToContainerPoint(e);
            const latLng = insetMap.containerPointToLatLng(containerPt);
            if (!L.latLngBounds(insetSheetBounds).contains(latLng)) {
                e.preventDefault();
                e.stopImmediatePropagation();
            }
        }, { capture: true, passive: false });

        // 2. BUBBLE-PHASE wheel guard:
        //    - Runs AFTER #insetLeafletMap processes scrollWheelZoom, preventing sidebar scroll
        insetWrapperEl?.addEventListener('wheel', (e) => {
            if (isInsetFocused) {
                e.preventDefault();
                e.stopPropagation();
            }
        }, { capture: false, passive: false });

        // Header +/-/Reset buttons
        if (elements.insetZoomInBtn) {
            elements.insetZoomInBtn.onclick = (e) => {
                e.preventDefault();
                e.stopPropagation();
                if (!insetMap) return;
                setInsetFocus(true);
                const curZ = Number.isFinite(insetMap.getZoom()) ? insetMap.getZoom() : insetMinZoom;
                const targetZ = Math.min(insetMap.getMaxZoom(), curZ + 0.5);
                insetMap.setZoom(targetZ, { animate: false });
                scheduleInsetPatch(false);
            };
        }

        if (elements.insetZoomOutBtn) {
            elements.insetZoomOutBtn.onclick = (e) => {
                e.preventDefault();
                e.stopPropagation();
                if (!insetMap) return;
                setInsetFocus(true);
                const curZ = Number.isFinite(insetMap.getZoom()) ? insetMap.getZoom() : insetMinZoom;
                const targetZ = Math.max(insetMinZoom, curZ - 0.5);
                insetMap.setZoom(targetZ, { animate: false });
                scheduleInsetPatch(false);
            };
        }

        if (insetResetBtnEl) {
            insetResetBtnEl.onclick = (e) => {
                e.preventDefault();
                e.stopPropagation();
                if (!insetMap || !insetSelectionBounds) return;
                hideInsetPatch();
                insetMap.fitBounds(insetSelectionBounds, { padding: [8, 8], animate: false });
                scheduleInsetPatch(false);
            };
        }
    }

    function setPrimaryMap(map, bounds, initialZoom) {
        primaryMap = map;
        currentMapBounds = bounds;
        initialCalibZoom = initialZoom;
    }

    function setCalibrating(flag) {
        isCalibrating = flag;
        if (!flag) {
            if (elements.cursorInstructionBadge) {
                elements.cursorInstructionBadge.classList.add('hidden');
            }
            setInsetFocus(false);
            hideInsetPatch();
        }
    }

    function setActiveTab(tab) {
        currentActiveTab = tab;
    }

    function getActiveTab() {
        return currentActiveTab;
    }

    function setNewMapImage(imgData, w, h, imgUrl = null, pdfPage = null) {
        pdfImageNew = imgData;
        dimNew = { w, h };
        newMapImgUrl = imgUrl;
        newMapPdfPage = pdfPage;

        if (newMapGeneratedUrl) {
            URL.revokeObjectURL(newMapGeneratedUrl);
            newMapGeneratedUrl = null;
        }
    }

    function setSpatialGrid(tab, grid) {
        if (tab === 'New') spatialGridNew = grid;
        else spatialGridOld = grid;
    }

    function getPoints(tab) {
        return (tab === 'New') ? pointsNew : pointsOld;
    }

    function setPoints(tab, pts) {
        if (tab === 'New') pointsNew = pts;
        else pointsOld = pts;
    }

    function clearPoints(tab) {
        if (!tab || tab === 'New') {
            pointsNew = [];
            hideInsetPatch();
            setInsetFocus(false);
        }
        if (!tab || tab === 'Old') {
            pointsOld = [];
        }
    }

    // ========================================================
    // MAIN MAP CALIBRATION QUAD & OSNAP DRAWING
    // ========================================================
    function drawQuadUI(liveMousePos = null) {
        const points = (currentActiveTab === 'New') ? pointsNew : pointsOld;
        if (!currentMapBounds || !elements.calibNodesGroup || !primaryMap) return;

        const canvasHeight = currentMapBounds[1][0];
        const canvasWidth = currentMapBounds[1][1];
        const activeColor = (currentActiveTab === 'New') ? '#8AFF47' : '#FFF547';

        const baseZoom = initialCalibZoom != null ? initialCalibZoom : primaryMap.getZoom();
        const zoomScale = Math.max(0.1, primaryMap.getZoomScale(primaryMap.getZoom(), baseZoom));
        const dampFactor = 1 / Math.sqrt(zoomScale);

        const strokeWidth = Math.max(3, Math.round((canvasWidth / 350) * dampFactor));
        const nodeRadius = Math.round(strokeWidth * 2.2);

        // 1. Draw SVG Corner Nodes
        elements.calibNodesGroup.innerHTML = '';
        points.forEach((pt) => {
            const px = (pt.x / 100) * canvasWidth;
            const py = (pt.y / 100) * canvasHeight;

            const circle = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
            circle.setAttribute('cx', px);
            circle.setAttribute('cy', py);
            circle.setAttribute('r', nodeRadius);
            circle.setAttribute('fill', activeColor);
            circle.setAttribute('stroke', 'none');
            elements.calibNodesGroup.appendChild(circle);
        });

        // 2. Draw Active OSNAP Diamond Badge
        if (elements.snapIndicatorGroup) {
            elements.snapIndicatorGroup.innerHTML = '';
            if (activeSnappedPoint && points.length < 4) {
                const spx = (activeSnappedPoint.xPct / 100) * canvasWidth;
                const spy = (activeSnappedPoint.yPct / 100) * canvasHeight;
                const snapSize = Math.max(8, Math.round(nodeRadius * 1.5));

                const diamond = document.createElementNS('http://www.w3.org/2000/svg', 'polygon');
                diamond.setAttribute('points', `${spx},${spy - snapSize} ${spx + snapSize},${spy} ${spx},${spy + snapSize} ${spx - snapSize},${spy}`);
                diamond.setAttribute('fill', 'rgba(56, 189, 248, 0.35)');
                diamond.setAttribute('stroke', '#38bdf8');
                diamond.setAttribute('stroke-width', Math.max(2, Math.round(strokeWidth * 0.6)));
                elements.snapIndicatorGroup.appendChild(diamond);
            }
        }

        // 3. Build live active polygon and cutout mask (bounded to map dimensions)
        const posToUse = liveMousePos || lastKnownMousePct;
        let activePoints = (posToUse && points.length > 0 && points.length < 4)
            ? [...points, posToUse]
            : points;

        if (activePoints.length === 4 && window.MapWarpMath && window.MapWarpMath.orderQuadPoints) {
            activePoints = window.MapWarpMath.orderQuadPoints(activePoints);
        }

        let ptsStr = '';
        let pathCmds = '';

        activePoints.forEach((pt, i) => {
            const px = Math.max(0, Math.min(canvasWidth, (pt.x / 100) * canvasWidth));
            const py = Math.max(0, Math.min(canvasHeight, (pt.y / 100) * canvasHeight));
            ptsStr += `${px},${py} `;
            pathCmds += (i === 0 ? `M ${px} ${py} ` : `L ${px} ${py} `);
        });

        if (activePoints.length > 0) pathCmds += 'Z';

        if (activePoints.length >= 3) {
            const outerRect = `M 0 0 H ${canvasWidth} V ${canvasHeight} H 0 Z `;
            elements.calibMaskPath.setAttribute('d', outerRect + pathCmds);
        } else {
            elements.calibMaskPath.setAttribute('d', '');
        }

        const dashSize = Math.round(strokeWidth * 1.5);
        elements.calibPoly.setAttribute('points', ptsStr.trim());
        elements.calibPoly.setAttribute('stroke', '#8c8b8b');
        elements.calibPoly.setAttribute('stroke-width', strokeWidth);
        elements.calibPoly.setAttribute('stroke-dasharray', `${dashSize},${dashSize}`);
    }

    function clearTempPreview() {
        lastKnownMousePct = null;
        activeSnappedPoint = null;
        if (elements.cursorInstructionBadge) elements.cursorInstructionBadge.classList.add('hidden');
        if (elements.calibMaskPath) elements.calibMaskPath.setAttribute('d', '');
        if (elements.calibPoly) elements.calibPoly.setAttribute('points', '');
        if (elements.calibNodesGroup) elements.calibNodesGroup.innerHTML = '';
        if (elements.snapIndicatorGroup) elements.snapIndicatorGroup.innerHTML = '';
    }

    // Cursor-Anchored Instruction Tooltip
    function updateCursorInstructionBadge(e, isSnapped = false) {
        if (!elements.cursorInstructionBadge || !isCalibrating) return;

        const points = (currentActiveTab === 'New') ? pointsNew : pointsOld;
        if (points.length >= 4) {
            elements.cursorInstructionBadge.classList.add('hidden');
            return;
        }

        const cornerNumber = points.length + 1;
        let text = "";

        if (isSnapped) {
            text = `🎯 Snap: Corner ${cornerNumber} (Click to place)`;
            elements.cursorInstructionBadge.className = "fixed pointer-events-none z-[9999] px-2.5 py-1 rounded-md text-xs font-bold shadow-2xl border border-[#38bdf8] bg-slate-900/95 text-[#38bdf8] backdrop-blur-md select-none";
        } else {
            if (cornerNumber === 1) text = "Click to set Corner 1";
            else if (cornerNumber === 2) text = "Click to set Corner 2";
            else if (cornerNumber === 3) text = "Click to set Corner 3";
            else if (cornerNumber === 4) text = "Click to set Corner 4 to close box";

            elements.cursorInstructionBadge.className = "fixed pointer-events-none z-[9999] px-2.5 py-1 rounded-md text-xs font-semibold shadow-2xl border border-slate-700 bg-slate-900/90 text-white backdrop-blur-sm select-none";
        }

        elements.cursorInstructionText.innerText = text;
        elements.cursorInstructionBadge.style.left = `${e.clientX + 16}px`;
        elements.cursorInstructionBadge.style.top = `${e.clientY + 16}px`;
        elements.cursorInstructionBadge.classList.remove('hidden');
    }

    // Primary Map Calibration Mouse Handlers
    function handleMouseMove(e) {
        if (!isCalibrating || !currentMapBounds) return;
        const points = (currentActiveTab === 'New') ? pointsNew : pointsOld;
        if (points.length >= 4) return;

        const totalWidth = currentMapBounds[1][1];
        const totalHeight = currentMapBounds[1][0];

        const mousePx = e.latlng.lng;
        const mousePy = totalHeight - e.latlng.lat;

        const activeGrid = (currentActiveTab === 'New') ? spatialGridNew : spatialGridOld;
        let isSnapped = false;
        activeSnappedPoint = null;

        if (activeGrid && primaryMap) {
            const baseZoom = initialCalibZoom != null ? initialCalibZoom : primaryMap.getZoom();
            const currentScale = primaryMap.getZoomScale(primaryMap.getZoom(), baseZoom);
            const mapRadiusTolerance = 16 / Math.max(0.1, currentScale);

            const snapMatch = activeGrid.findNearest(mousePx, mousePy, mapRadiusTolerance);
            if (snapMatch) {
                isSnapped = true;
                activeSnappedPoint = snapMatch;
            }
        }

        let targetPct;
        if (activeSnappedPoint) {
            targetPct = { x: activeSnappedPoint.xPct, y: activeSnappedPoint.yPct };
        } else {
            const xPct = Math.max(0, Math.min(100, (mousePx / totalWidth) * 100));
            const yPct = Math.max(0, Math.min(100, (mousePy / totalHeight) * 100));
            targetPct = { x: xPct, y: yPct };
        }

        lastKnownMousePct = targetPct;
        drawQuadUI(lastKnownMousePct);
        updateCursorInstructionBadge(e.originalEvent, isSnapped);
    }

    function handleClick(e, onComplete) {
        if (!isCalibrating || !currentMapBounds) return;
        const points = (currentActiveTab === 'New') ? pointsNew : pointsOld;
        if (points.length >= 4) return;

        const now = Date.now();
        if (now - lastClickTime < 150) return;
        lastClickTime = now;

        const totalWidth = currentMapBounds[1][1];
        const totalHeight = currentMapBounds[1][0];

        let pointToCommit;
        if (activeSnappedPoint) {
            pointToCommit = { x: activeSnappedPoint.xPct, y: activeSnappedPoint.yPct };
        } else {
            const xPct = Math.max(0, Math.min(100, (e.latlng.lng / totalWidth) * 100));
            const yPct = Math.max(0, Math.min(100, ((totalHeight - e.latlng.lat) / totalHeight) * 100));
            pointToCommit = { x: xPct, y: yPct };
        }

        points.push(pointToCommit);
        activeSnappedPoint = null;
        drawQuadUI();
        updateCursorInstructionBadge(e.originalEvent, false);

        if (points.length === 4) {
            if (elements.cursorInstructionBadge) elements.cursorInstructionBadge.classList.add('hidden');
            if (onComplete) onComplete();
        }
    }

    function handleMouseLeave() {
        if (elements.cursorInstructionBadge) elements.cursorInstructionBadge.classList.add('hidden');
    }

    // ========================================================
    // INSET LEAFLET VIEWPORT + VECTOR PATCH ENGINE
    // ========================================================
    function updateInsetPolyStroke() {
        if (!insetMap || !insetPolyEl || !dimNew.w) return;
        const curZ = insetMap.getZoom();
        if (!Number.isFinite(curZ)) return;
        const zoomScale = Math.max(0.1, insetMap.getZoomScale(curZ, insetMinZoom));
        const dampFactor = 1 / Math.sqrt(zoomScale);
        const strokeW = Math.max(2, Math.round((dimNew.w / 320) * dampFactor));
        const dash = Math.round(strokeW * 1.5);
        insetPolyEl.setAttribute('stroke-width', strokeW);
        insetPolyEl.setAttribute('stroke-dasharray', `${dash},${dash}`);
    }

    function hideInsetPatch() {
        ++insetPatchTaskId;
        clearTimeout(insetPatchTimer);
        pendingInsetPatch = false;

        if (insetRenderTask) {
            try { insetRenderTask.cancel(); } catch (e) {}
            insetRenderTask = null;
        }
        if (insetPatchOverlay && insetMap) {
            try { insetMap.removeLayer(insetPatchOverlay); } catch (e) {}
        }
        if (insetPatchUrl) {
            URL.revokeObjectURL(insetPatchUrl);
        }
        insetPatchOverlay = null;
        insetPatchUrl = null;
        insetActivePatchBounds = null;
        insetLastPatchZoom = null;
    }

    function scheduleInsetPatch(isMoving = false) {
        if (!insetMap || !newMapPdfPage || !dimNew.w || !dimNew.h) return;
        if (!insetContainerEl || insetContainerEl.clientWidth === 0) return;

        const currentZoom = insetMap.getZoom();
        if (!Number.isFinite(currentZoom)) return;

        const pdfVp1 = newMapPdfPage.getViewport({ scale: 1.0 });
        const fullSheetScreenPtSw = insetMap.latLngToContainerPoint(L.latLng(0, 0));
        const fullSheetScreenPtNe = insetMap.latLngToContainerPoint(L.latLng(dimNew.h, dimNew.w));
        const effectiveSheetPxW = Math.abs(fullSheetScreenPtNe.x - fullSheetScreenPtSw.x) * (window.devicePixelRatio || 1);

        if (effectiveSheetPxW <= dimNew.w * 1.05) {
            hideInsetPatch();
            return;
        }

        const visibleBounds = insetMap.getBounds();
        if (insetPatchOverlay && insetActivePatchBounds) {
            const zoomDiff = Math.abs(currentZoom - (insetLastPatchZoom || 0));
            if (zoomDiff < 0.12 && insetActivePatchBounds.contains(visibleBounds)) {
                return;
            }
        }

        if (isInsetPatchRendering) {
            if (!isMoving) pendingInsetPatch = true;
            return;
        }

        clearTimeout(insetPatchTimer);
        const delay = isMoving ? 100 : 35;

        insetPatchTimer = setTimeout(async () => {
            if (isInsetPatchRendering || !insetMap || !newMapPdfPage) return;
            const taskId = ++insetPatchTaskId;

            const boundSouth = 0, boundWest = 0;
            const boundNorth = dimNew.h, boundEast = dimNew.w;

            const curVis = insetMap.getBounds();
            const south = Math.max(boundSouth, Math.min(boundNorth, curVis.getSouth()));
            const north = Math.max(boundSouth, Math.min(boundNorth, curVis.getNorth()));
            const west = Math.max(boundWest, Math.min(boundEast, curVis.getWest()));
            const east = Math.max(boundWest, Math.min(boundEast, curVis.getEast()));

            if (east <= west || north <= south) {
                hideInsetPatch();
                return;
            }

            // 40% pan cushion matching mapViewer.js
            const padLng = (east - west) * 0.40;
            const padLat = (north - south) * 0.40;

            const cropWest = Math.max(boundWest, west - padLng);
            const cropEast = Math.min(boundEast, east + padLng);
            const cropSouth = Math.max(boundSouth, south - padLat);
            const cropNorth = Math.min(boundNorth, north + padLat);

            const swPt = insetMap.latLngToContainerPoint(L.latLng(cropSouth, cropWest));
            const nePt = insetMap.latLngToContainerPoint(L.latLng(cropNorth, cropEast));
            const screenPixelW = Math.abs(nePt.x - swPt.x);
            if (screenPixelW < 2) return;

            const pdfW = pdfVp1.width;
            const pdfH = pdfVp1.height;

            const subX = cropWest;
            const subY = dimNew.h - cropNorth;
            const subW = cropEast - cropWest;
            const subH = cropNorth - cropSouth;

            const cropPdfX = (subX / dimNew.w) * pdfW;
            const cropPdfY = (subY / dimNew.h) * pdfH;
            const cropPdfW = (subW / dimNew.w) * pdfW;
            const cropPdfH = (subH / dimNew.h) * pdfH;

            if (cropPdfW <= 0 || cropPdfH <= 0) return;

            const dpr = window.devicePixelRatio || 1;
            let targetScale = Math.max(1.8, (screenPixelW / cropPdfW) * dpr * 1.15);

            let patchW = Math.max(1, Math.round(cropPdfW * targetScale));
            let patchH = Math.max(1, Math.round(cropPdfH * targetScale));

            const MAX_DIM = 1400;
            if (patchW > MAX_DIM || patchH > MAX_DIM) {
                const clamp = Math.min(MAX_DIM / patchW, MAX_DIM / patchH);
                targetScale *= clamp;
                patchW = Math.max(1, Math.round(cropPdfW * targetScale));
                patchH = Math.max(1, Math.round(cropPdfH * targetScale));
            }

            const patchCanvas = document.createElement('canvas');
            patchCanvas.width = patchW;
            patchCanvas.height = patchH;
            const ctx = patchCanvas.getContext('2d');

            const renderViewport = newMapPdfPage.getViewport({ scale: targetScale });
            const transform = [1, 0, 0, 1, -cropPdfX * targetScale, -cropPdfY * targetScale];

            isInsetPatchRendering = true;
            try {
                insetRenderTask = newMapPdfPage.render({
                    canvasContext: ctx,
                    viewport: renderViewport,
                    transform
                });
                await insetRenderTask.promise;
                insetRenderTask = null;

                if (taskId !== insetPatchTaskId) return;

                const patchBlob = await new Promise(res => patchCanvas.toBlob(res, 'image/jpeg', 0.88));
                if (!patchBlob || taskId !== insetPatchTaskId) return;

                const nextUrl = URL.createObjectURL(patchBlob);
                const patchBounds = [[cropSouth, cropWest], [cropNorth, cropEast]];
                const nextOverlay = L.imageOverlay(nextUrl, patchBounds, {
                    pane: 'tilePane',
                    zIndex: 205
                });

                nextOverlay.once('load', () => {
                    if (taskId === insetPatchTaskId && insetMap) {
                        if (insetPatchOverlay) insetMap.removeLayer(insetPatchOverlay);
                        if (insetPatchUrl) URL.revokeObjectURL(insetPatchUrl);

                        insetPatchOverlay = nextOverlay;
                        insetPatchOverlay.setZIndex(200);
                        insetPatchUrl = nextUrl;

                        insetActivePatchBounds = L.latLngBounds(patchBounds);
                        insetLastPatchZoom = insetMap.getZoom();
                    } else {
                        if (insetMap) insetMap.removeLayer(nextOverlay);
                        URL.revokeObjectURL(nextUrl);
                    }
                });

                nextOverlay.addTo(insetMap);
            } catch (err) {
                // Silent when cancelled mid-zoom
            } finally {
                isInsetPatchRendering = false;
                if (pendingInsetPatch) {
                    pendingInsetPatch = false;
                    scheduleInsetPatch(false);
                }
            }
        }, delay);
    }

    async function ensureNewMapBaseUrl() {
        if (newMapImgUrl) return newMapImgUrl;
        if (newMapGeneratedUrl) return newMapGeneratedUrl;
        if (!pdfImageNew || !dimNew.w || !dimNew.h) return null;

        const c = document.createElement('canvas');
        c.width = dimNew.w;
        c.height = dimNew.h;
        c.getContext('2d').putImageData(pdfImageNew, 0, 0);

        const blob = await new Promise(res => c.toBlob(res, 'image/jpeg', 0.9));
        if (!blob) return null;
        newMapGeneratedUrl = URL.createObjectURL(blob);
        return newMapGeneratedUrl;
    }

    async function renderNewMapInsetThumbnail() {
        ensureInsetDomUpgraded();
        if (!insetContainerEl || pointsNew.length !== 4 || !dimNew.w || !dimNew.h) return;

        const baseUrl = await ensureNewMapBaseUrl();
        if (!baseUrl) return;

        elements.insetPreviewCard?.classList.remove('hidden');
        hideInsetPatch();

        insetSheetBounds = [[0, 0], [dimNew.h, dimNew.w]];

        if (!insetMap) {
            // IMPORTANT: Initialize handlers as TRUE so Leaflet 1.9.4 sets up internal
            // _wheelPxPerZoomLevel math, then immediately disable them via setInsetFocus(false)!
            insetMap = L.map(insetContainerEl, {
                crs: L.CRS.Simple,
                minZoom: -14,
                maxZoom: 10,
                zoomSnap: 0.05,
                zoomDelta: 0.25,
                wheelPxPerZoomLevel: 80,
                wheelDebounceTime: 0,
                zoomAnimation: false,
                fadeAnimation: false,
                markerZoomAnimation: false,
                attributionControl: false,
                zoomControl: false,
                dragging: true,
                scrollWheelZoom: true,
                doubleClickZoom: true,
                touchZoom: true,
                boxZoom: true,
                keyboard: false
            });

            insetMap.createPane('insetMaskPane');
            insetMap.getPane('insetMaskPane').style.zIndex = 450;
            insetMap.getPane('insetMaskPane').style.pointerEvents = 'none';

            insetMap.on('zoomstart', () => {
                insetActivePatchBounds = null;
                if (insetRenderTask) {
                    try { insetRenderTask.cancel(); } catch (e) {}
                    insetRenderTask = null;
                }
            });
            insetMap.on('zoom', () => updateInsetPolyStroke());
            insetMap.on('move', () => scheduleInsetPatch(true));
            insetMap.on('zoomend moveend', () => scheduleInsetPatch(false));
        }

        // Immediately lock pan/zoom until user clicks inside the inset card
        setInsetFocus(false);

        if (insetBaseOverlay) insetMap.removeLayer(insetBaseOverlay);
        insetBaseOverlay = L.imageOverlay(baseUrl, insetSheetBounds, {
            pane: 'tilePane',
            zIndex: 100
        }).addTo(insetMap);

        const orderedNew = window.MapWarpMath?.orderQuadPoints
            ? window.MapWarpMath.orderQuadPoints(pointsNew)
            : (window.MapWarpMath?.sortQuadPoints ? window.MapWarpMath.sortQuadPoints(pointsNew) : pointsNew);

        const pNewPx = orderedNew.map(p => ({
            x: (p.x / 100) * dimNew.w,
            y: (p.y / 100) * dimNew.h
        }));

        const polyPointsStr = pNewPx.map(p => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
        const maskPathD =
            `M 0 0 H ${dimNew.w} V ${dimNew.h} H 0 Z ` +
            pNewPx.map((p, idx) => `${idx === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' ') +
            ' Z';

        if (insetSvgOverlay) insetMap.removeLayer(insetSvgOverlay);
        const svgEl = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svgEl.setAttribute('viewBox', `0 0 ${dimNew.w} ${dimNew.h}`);

        const maskPathEl = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        maskPathEl.setAttribute('d', maskPathD);
        maskPathEl.setAttribute('fill', 'rgba(15, 23, 42, 0.58)');
        maskPathEl.setAttribute('fill-rule', 'evenodd');

        insetPolyEl = document.createElementNS('http://www.w3.org/2000/svg', 'polygon');
        insetPolyEl.setAttribute('points', polyPointsStr);
        insetPolyEl.setAttribute('fill', 'none');
        insetPolyEl.setAttribute('stroke', '#8c8b8b');

        svgEl.appendChild(maskPathEl);
        svgEl.appendChild(insetPolyEl);

        insetSvgOverlay = L.svgOverlay(svgEl, insetSheetBounds, {
            pane: 'insetMaskPane',
            interactive: false
        }).addTo(insetMap);

        // Compute initial framed bounds around the selected box + neighboring streets
        const xs = pNewPx.map(p => p.x);
        const ys = pNewPx.map(p => p.y);
        const minX = Math.min(...xs), maxX = Math.max(...xs);
        const minY = Math.min(...ys), maxY = Math.max(...ys);
        const spanW = Math.max(40, maxX - minX);
        const spanH = Math.max(40, maxY - minY);

        const ctxWest = Math.max(0, minX - spanW * 1.15);
        const ctxEast = Math.min(dimNew.w, maxX + spanW * 1.15);
        const ctxSouth = Math.max(0, dimNew.h - (maxY + spanH * 1.15));
        const ctxNorth = Math.min(dimNew.h, dimNew.h - (minY - spanH * 1.15));

        insetSelectionBounds = [[ctxSouth, ctxWest], [ctxNorth, ctxEast]];

        requestAnimationFrame(() => {
            if (!insetMap) return;
            insetMap.invalidateSize();
            insetMap.setMinZoom(-14);

            // Allow zooming out all the way to the full New Map sheet
            insetMinZoom = insetMap.getBoundsZoom(insetSheetBounds, false, [6, 6]);
            insetMap.setMinZoom(insetMinZoom);

            // Frame the selected cutout + neighboring streets initially, then stream crisp vector patch
            insetMap.fitBounds(insetSelectionBounds, { padding: [8, 8], animate: false });
            updateInsetPolyStroke();
            scheduleInsetPatch(false);
        });
    }

    // Public API
    window.CalibrationManager = {
        init,
        setPrimaryMap,
        setCalibrating,
        setActiveTab,
        getActiveTab,
        setNewMapImage,
        setSpatialGrid,
        getPoints,
        setPoints,
        clearPoints,
        drawQuadUI,
        clearTempPreview,
        handleMouseMove,
        handleClick,
        handleMouseLeave,
        renderNewMapInsetThumbnail
    };
})();