/**
 * maincomparison.js
 * Primary Controller: App state, Leaflet lifecycle, directory population,
 * stage orchestration, high-DPI compositing, and vector/TIFF viewport patch wiring.
 */
(() => {
    'use strict';

    // Base raster scale matches mapViewer.js & SharedMapLoader (1.8x) for PDFs,
    // while TIFFs cap base sheet dimensions for fast pan/zoom & stream high-res
    // patches from full-resolution TIFF pixels when zoomed in.
    const BASE_RENDER_SCALE = 1.8;
    const MAX_PDF_BASE_DIM = 11000;
    const MAX_TIFF_BASE_DIM = 3072; // Keeps full-sheet VRAM low (~28 MB per sheet) & warping fast

    // Global State
    let isFullViewMode = true; // Full View ON by default
    let activeNewPageNum = 1;
    let activeOldPageNum = 1;

    let activeNewMapSource = null;
    let activeNewMapName = '';
    let activeOldMapSource = null;
    let activeOldMapName = '';

    let activeNewBlobUrl = null;
    let activeOldBlobUrl = null;
    let activeNewFileObj = null;
    let activeOldFileObj = null;

    // Track generated overlay Object URLs for clean memory revocation
    let activeCalibImgUrl = null;
    let activeCompOldUrl = null;
    let activeCompNewUrl = null;

    let primaryMap = null;
    let calibOverlay = null;
    let svgOverlayLayer = null;
    let currentMapBounds = null;
    let initialCalibZoom = null;
    let lockedComparisonMinZoom = null; // Preserved across Full View / Cropped View toggles

    // Raster + PDFPageProxy / High-Res TIFF references for Stage 1 & Stage 2 patching
    let pdfImageNew = null;
    let pdfImageOld = null;
    let pdfPageNew = null;
    let pdfPageOld = null;
    let tiffHighResNew = null; // { rgba, w, h }
    let tiffHighResOld = null; // { rgba, w, h }
    let dimNew = { w: 0, h: 0 };
    let dimOld = { w: 0, h: 0 };

    // DOM Elements
    const primaryMapEl = document.getElementById('leafletPrimaryMap');
    const vectorDrawingOverlay = document.getElementById('vectorDrawingOverlay');
    const placeholderText = document.getElementById('placeholderText');
    const zoomControls = document.getElementById('zoomControls');
    const customSelectBtn = document.getElementById('customSelectBtn');
    const customSelectMenu = document.getElementById('customSelectMenu');
    const customSelectBtnOld = document.getElementById('customSelectBtnOld');
    const customSelectMenuOld = document.getElementById('customSelectMenuOld');
    const areaConfirmModal = document.getElementById('areaConfirmModal');
    const toggleFullViewBtn = document.getElementById('toggleFullViewBtn');
    const fullViewStatusText = document.getElementById('fullViewStatusText');
    const mapViewport = document.getElementById('mapViewport');

    // Initialize Submodules
    window.CalibrationManager.init({
        vectorDrawingOverlay,
        calibMaskPath: document.getElementById('calibMaskPath'),
        calibPoly: document.getElementById('calibPoly'),
        calibNodesGroup: document.getElementById('calibNodesGroup'),
        snapIndicatorGroup: document.getElementById('snapIndicatorGroup'),
        cursorInstructionBadge: document.getElementById('cursorInstructionBadge'),
        cursorInstructionText: document.getElementById('cursorInstructionText'),
        insetPreviewCard: document.getElementById('insetPreviewCard'),
        insetCanvasWrapper: document.getElementById('insetCanvasWrapper'),
        insetLeafletMap: document.getElementById('insetLeafletMap'),
        insetZoomInBtn: document.getElementById('insetZoomInBtn'),
        insetZoomOutBtn: document.getElementById('insetZoomOutBtn'),
        insetZoomResetBtn: document.getElementById('insetZoomResetBtn')
    });

    window.ComparisonTools.init({
        primaryMapEl,
        swipeHandle: document.getElementById('swipeHandle'),
        swipeHandleLine: document.getElementById('swipeHandleLine'),
        swipeHandleButton: document.getElementById('swipeHandleButton'),
        sideBySideContainer: document.getElementById('sideBySideContainer'),
        modeBtnOpacity: document.getElementById('modeBtnOpacity'),
        modeBtnTransparency: document.getElementById('modeBtnTransparency'),
        modeBtnSwipe: document.getElementById('modeBtnSwipe'),
        modeBtnSideBySide: document.getElementById('modeBtnSideBySide'),
        panelOpacityControl: document.getElementById('panelOpacityControl'),
        sliderNewOpacity: document.getElementById('sliderNewOpacity'),
        sliderOldOpacity: document.getElementById('sliderOldOpacity'),
        valNewOpacity: document.getElementById('valNewOpacity'),
        valOldOpacity: document.getElementById('valOldOpacity'),
        panelTransparencyControl: document.getElementById('panelTransparencyControl'),
        sliderNewTransparency: document.getElementById('sliderNewTransparency'),
        sliderOldTransparency: document.getElementById('sliderOldTransparency'),
        valNewTransparency: document.getElementById('valNewTransparency'),
        valOldTransparency: document.getElementById('valOldTransparency')
    });

    // Bounded Zoom Wheel Filter (supports primaryMap and both Side-by-Side panes)
    if (mapViewport && !mapViewport._wheelFilterBound) {
        mapViewport._wheelFilterBound = true;
        mapViewport.addEventListener('wheel', (e) => {
            const activeMap = window.ComparisonTools.getActiveLeaflet();
            const isCompStage = !document.getElementById('sidebarStageOverlay')?.classList.contains('hidden');
            const bounds = isCompStage ? window.ComparisonTools.getCompBounds() : currentMapBounds;
            if (!activeMap || !bounds) return;

            let containerPoint;
            const sideOldEl = e.target.closest?.('#sideMapOld');
            if (isCompStage && window.ComparisonTools.getMode() === 'sidebyside' && sideOldEl) {
                const rect = sideOldEl.getBoundingClientRect();
                containerPoint = L.point(e.clientX - rect.left, e.clientY - rect.top);
            } else {
                containerPoint = activeMap.mouseEventToContainerPoint(e);
            }

            const latLng = activeMap.containerPointToLatLng(containerPoint);
            const mapBounds = L.latLngBounds(bounds);

            if (!mapBounds.contains(latLng)) {
                e.preventDefault();
                e.stopImmediatePropagation();
            }
        }, { capture: true, passive: false });
    }

    // ========================================================
    // OBJECT URL MEMORY CLEANUP HELPERS
    // ========================================================
    function revokeCalibOverlayUrl() {
        if (activeCalibImgUrl && activeCalibImgUrl !== activeNewBlobUrl && activeCalibImgUrl !== activeOldBlobUrl) {
            URL.revokeObjectURL(activeCalibImgUrl);
        }
        activeCalibImgUrl = null;
    }

    function revokeComparisonBaseUrls() {
        if (activeCompOldUrl) {
            URL.revokeObjectURL(activeCompOldUrl);
            activeCompOldUrl = null;
        }
        if (activeCompNewUrl) {
            URL.revokeObjectURL(activeCompNewUrl);
            activeCompNewUrl = null;
        }
    }

    // ========================================================
    // AUTH & DROPDOWN INTEGRATION
    // ========================================================
    window.addEventListener('auth:success', (e) => {
        populateMapDropdown(e.detail.prefix);
    });

    function wireDropdownToggle(btnEl, menuEl, otherMenuEl) {
        if (!btnEl || !menuEl) return;

        btnEl.onclick = (e) => {
            e.stopPropagation();
            if (otherMenuEl) otherMenuEl.classList.add('hidden');
            menuEl.classList.toggle('hidden');
        };
    }

    wireDropdownToggle(customSelectBtn, customSelectMenu, customSelectMenuOld);
    wireDropdownToggle(customSelectBtnOld, customSelectMenuOld, customSelectMenu);

    window.addEventListener('click', (e) => {
        if (customSelectMenu && !customSelectMenu.contains(e.target) && e.target !== customSelectBtn) {
            customSelectMenu.classList.add('hidden');
        }
        if (customSelectMenuOld && !customSelectMenuOld.contains(e.target) && e.target !== customSelectBtnOld) {
            customSelectMenuOld.classList.add('hidden');
        }
    });

    function applyMapChoiceLock(prefix, mode) {
        const isOld = prefix === 'Old';
        const divider = document.getElementById(isOld ? 'dividerOrOld' : 'dividerOr');
        const containerSelect = document.getElementById(isOld ? 'containerSelectOld' : 'containerSelectNew');
        const containerUpload = document.getElementById(isOld ? 'containerUploadOld' : 'containerUploadNew');

        if (mode === 'dropdown') {
            divider?.classList.add('hidden');
            containerUpload?.classList.add('hidden');
        } else if (mode === 'upload') {
            divider?.classList.add('hidden');
            containerSelect?.classList.add('hidden');
        } else {
            divider?.classList.remove('hidden');
            containerSelect?.classList.remove('hidden');
            containerUpload?.classList.remove('hidden');
        }
    }

    function renderMapDropdownMenu(menuEl, tree, onSelectItem) {
        if (!menuEl) return;

        menuEl.innerHTML = '';
        if (!tree || tree.length === 0) {
            menuEl.innerHTML = `<p class="text-xs text-slate-400 italic p-3">No ${getMapTerm(true).toLowerCase()} available.</p>`;
            return;
        }

        tree.forEach(creatorBranch => {
            const creatorCard = document.createElement('div');
            creatorCard.className = "bg-[#58646e] rounded-xl mb-2.5 border border-black/20 shadow-sm flex flex-col overflow-hidden";

            const creatorHex = window.getUserHexColor
                ? window.getUserHexColor(creatorBranch.creatorPrefix || creatorBranch.creatorName)
                : '#94a3b8';

            const creatorHeader = document.createElement('div');
            creatorHeader.className = "bg-[#36424a] px-3 py-2 flex items-center justify-between border-b border-black/20 select-none";
            creatorHeader.innerHTML = `<h3 class="text-xs font-extrabold tracking-wider" style="color: ${creatorHex}">${creatorBranch.creatorName}</h3>`;
            creatorCard.appendChild(creatorHeader);

            const creatorBody = document.createElement('div');
            creatorBody.className = "p-2 flex flex-col space-y-2";

            creatorBranch.groups.forEach(folder => {
                if (folder.maps.length === 0) return;

                const folderCard = document.createElement('div');
                folderCard.className = "flex flex-col bg-[#44535d] rounded-lg overflow-hidden border border-black/20 text-slate-100 shadow-sm";

                const folderHeader = document.createElement('div');
                folderHeader.className = "w-full flex justify-between items-center bg-[#36424a] px-2.5 py-1.5 text-xs font-bold text-slate-200 border-b border-black/20 select-none";
                folderHeader.innerHTML = `<span class="flex items-center space-x-1.5"><span>📂</span><span class="tracking-wide">${folder.name}</span></span>`;
                folderCard.appendChild(folderHeader);

                const mapsWrapper = document.createElement('div');
                mapsWrapper.className = "p-1.5 space-y-1 bg-[#44535d]";

                folder.maps.forEach(m => {
                    const baseName = m.map_name.replace(/\.(pdf|tif|tiff)$/i, '');
                    const itemBtn = document.createElement('div');
                    itemBtn.className = "w-full text-left px-2.5 py-1.5 bg-[#44535d] hover:bg-[#3d4b54] text-slate-200 hover:text-white rounded-md text-xs flex justify-between items-center cursor-pointer transition select-none shadow-xs";

                    const labelSpan = document.createElement('span');
                    labelSpan.className = "truncate pr-2 font-medium flex items-center space-x-1.5 pointer-events-none";
                    labelSpan.innerHTML = `<span class="opacity-70">📄</span><span>${baseName}</span>`;

                    const badgeWrapper = document.createElement('div');
                    badgeWrapper.className = "flex items-center space-x-1 shrink-0 pointer-events-none";

                    const sortedReviewers = window.MapService.sortReviewers(m.reviewed_by || []);
                    sortedReviewers.forEach(prefix => {
                        const badge = document.createElement('span');
                        const badgeColor = window.getUserHexColor ? window.getUserHexColor(prefix) : '#64748b';
                        const initials = getReviewerInitials(prefix);
                        const reviewerName = window.MapService.getFormattedFirstName(prefix);

                        badge.className = "w-5 h-5 rounded-full text-[9px] font-bold flex items-center justify-center text-white border border-black/20 shadow-xs shrink-0";
                        badge.style.backgroundColor = badgeColor;
                        badge.innerText = initials;
                        badge.title = `Reviewed by ${reviewerName}`;
                        badgeWrapper.appendChild(badge);
                    });

                    itemBtn.appendChild(labelSpan);
                    itemBtn.appendChild(badgeWrapper);

                    itemBtn.onclick = (e) => {
                        e.stopPropagation();
                        onSelectItem(m, baseName);
                    };

                    mapsWrapper.appendChild(itemBtn);
                });

                folderCard.appendChild(mapsWrapper);
                creatorBody.appendChild(folderCard);
            });

            creatorCard.appendChild(creatorBody);
            menuEl.appendChild(creatorCard);
        });
    }

    async function populateMapDropdown(currentUserPrefix) {
        const { tree } = await window.MapService.getOrganizedDirectory(currentUserPrefix);

        renderMapDropdownMenu(customSelectMenu, tree, (m, baseName) => {
            customSelectMenu?.classList.add('hidden');

            const labelElem = document.getElementById('customSelectLabel');
            if (labelElem) {
                labelElem.innerText = baseName;
                labelElem.className = "truncate text-white font-bold";
            }

            applyMapChoiceLock('New', 'dropdown');
            const uploadInput = document.getElementById('uploadNewMap');
            const uploadLabel = document.getElementById('lblNewMap');
            if (uploadInput) uploadInput.value = '';
            if (uploadLabel) uploadLabel.innerText = 'Upload PDF or TIFF';
            if (activeNewBlobUrl) { URL.revokeObjectURL(activeNewBlobUrl); activeNewBlobUrl = null; }
            activeNewFileObj = null;

            loadCalibrationMap(m.file_url, baseName, 'New');
        });

        renderMapDropdownMenu(customSelectMenuOld, tree, (m, baseName) => {
            customSelectMenuOld?.classList.add('hidden');

            const labelElem = document.getElementById('customSelectLabelOld');
            if (labelElem) {
                labelElem.innerText = baseName;
                labelElem.className = "truncate text-white font-bold";
            }

            applyMapChoiceLock('Old', 'dropdown');
            const uploadInput = document.getElementById('uploadOldMap');
            const uploadLabel = document.getElementById('lblOldMap');
            if (uploadInput) uploadInput.value = '';
            if (uploadLabel) uploadLabel.innerText = 'Upload PDF or TIFF';
            if (activeOldBlobUrl) { URL.revokeObjectURL(activeOldBlobUrl); activeOldBlobUrl = null; }
            activeOldFileObj = null;

            loadCalibrationMap(m.file_url, baseName, 'Old');
        });
    }

    // ========================================================
    // PRIMARY LEAFLET MAP LIFECYCLE & PATCH LISTENERS
    // ========================================================
    function getOrCreatePrimaryMap() {
        if (!primaryMap) {
            primaryMap = L.map('leafletPrimaryMap', {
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
            });

            primaryMap.createPane('issuesPane');
            primaryMap.getPane('issuesPane').style.zIndex = 650;

            primaryMap.on('zoomstart', () => {
                if (window.ComparisonTools.getActiveLeaflet() === primaryMap) {
                    window.ComparisonTools.handleZoomStart();
                }
            });

            primaryMap.on('move', () => {
                window.ComparisonTools.updateSwipePosition();
                if (window.ComparisonTools.getActiveLeaflet() === primaryMap) {
                    window.ComparisonTools.scheduleViewportPatch(true);
                }
            });

            primaryMap.on('zoom', () => {
                window.ComparisonTools.updateSwipePosition();
                window.CalibrationManager.drawQuadUI();
            });

            primaryMap.on('zoomend moveend', () => {
                if (window.ComparisonTools.getActiveLeaflet() === primaryMap) {
                    window.ComparisonTools.scheduleViewportPatch(false);
                }
            });

            primaryMap.on('mousemove', (e) => window.CalibrationManager.handleMouseMove(e));
            primaryMap.on('click', (e) => {
                window.CalibrationManager.handleClick(e, () => {
                    areaConfirmModal.classList.remove('hidden');
                });
            });

            primaryMap.getContainer().addEventListener('mouseleave', () => {
                window.CalibrationManager.handleMouseLeave();
            });
        }
        return primaryMap;
    }

    async function loadCalibrationMap(source, baseName, tabType) {
        window.CalibrationManager.setActiveTab(tabType);
        window.CalibrationManager.setCalibrating(true);
        window.ComparisonTools.clearCalibrationPatchContext();

        if (tabType === 'New') {
            activeNewMapSource = source;
            activeNewMapName = baseName;
        } else {
            activeOldMapSource = source;
            activeOldMapName = baseName;
        }

        placeholderText.innerHTML = "<p class='text-[#1985a1] font-semibold animate-pulse'>Rendering Map Sheet...</p>";
        placeholderText.classList.remove('hidden');
        placeholderText.style.display = 'block';
        

        try {
            const pageNum = (tabType === 'New') ? activeNewPageNum : activeOldPageNum;
            const isTiff = window.SharedMapLoader.isTiffSource(source);

            const res = isTiff
                ? await window.SharedMapLoader.loadTiff(source, MAX_TIFF_BASE_DIM)
                : await window.SharedMapLoader.loadPdfPage(source, pageNum, BASE_RENDER_SCALE, MAX_PDF_BASE_DIM);

            const tiffHighRes = isTiff && res.fullRgba && res.fullW && res.fullH
                ? { rgba: res.fullRgba, w: res.fullW, h: res.fullH }
                : null;

            if (tabType === 'New') {
                if (activeNewBlobUrl && activeNewBlobUrl !== res.imgUrl) {
                    URL.revokeObjectURL(activeNewBlobUrl);
                }
                activeNewBlobUrl = res.imgUrl;
                pdfImageNew = res.imgData;
                pdfPageNew = res.page || null;
                tiffHighResNew = tiffHighRes;
                dimNew = { w: res.w, h: res.h };
                window.CalibrationManager.setNewMapImage(
                    res.imgData,
                    res.w,
                    res.h,
                    res.imgUrl,
                    res.page || null,
                    tiffHighRes
                );
                document.getElementById('instructionNewMap')?.classList.remove('hidden');
            } else {
                if (activeOldBlobUrl && activeOldBlobUrl !== res.imgUrl) {
                    URL.revokeObjectURL(activeOldBlobUrl);
                }
                activeOldBlobUrl = res.imgUrl;
                pdfImageOld = res.imgData;
                pdfPageOld = res.page || null;
                tiffHighResOld = tiffHighRes;
                dimOld = { w: res.w, h: res.h };
                document.getElementById('instructionOldMap')?.classList.remove('hidden');
            }

            placeholderText.classList.add('hidden');
            placeholderText.style.display = 'none';

            primaryMapEl.classList.remove('hidden');
            primaryMapEl.style.display = 'block';
            primaryMapEl.classList.add('calib-mode');

            zoomControls.classList.remove('hidden');
            zoomControls.style.display = 'flex';

            const map = getOrCreatePrimaryMap();
            currentMapBounds = [[0, 0], [res.h, res.w]];

            if (calibOverlay) map.removeLayer(calibOverlay);
            revokeCalibOverlayUrl();
            activeCalibImgUrl = res.imgUrl;

            calibOverlay = L.imageOverlay(res.imgUrl, currentMapBounds, {
                pane: 'tilePane',
                zIndex: 100
            }).addTo(map);

            if (vectorDrawingOverlay) {
                vectorDrawingOverlay.setAttribute('viewBox', `0 0 ${res.w} ${res.h}`);
                vectorDrawingOverlay.classList.remove('hidden');

                if (svgOverlayLayer) map.removeLayer(svgOverlayLayer);
                svgOverlayLayer = L.svgOverlay(vectorDrawingOverlay, currentMapBounds, {
                    pane: 'issuesPane',
                    interactive: false
                }).addTo(map);
            }

            map.invalidateSize();
            map.setMinZoom(-20);
            map.fitBounds(currentMapBounds, { padding: [15, 15], animate: false });
            initialCalibZoom = map.getZoom();
            map.setMinZoom(initialCalibZoom);

            // Register Stage 1 patch context for PDFs AND capped TIFFs with high-res backing
            if (res.page || tiffHighRes) {
                window.ComparisonTools.setCalibrationPatchContext({
                    map,
                    page: res.page || null,
                    tiffHighRes,
                    bounds: currentMapBounds,
                    initialFitZoom: initialCalibZoom
                });
            } else {
                window.ComparisonTools.clearCalibrationPatchContext();
            }

            window.CalibrationManager.setPrimaryMap(map, currentMapBounds, initialCalibZoom);
            if (tabType === 'New') {
                updateHeaderTitle(baseName);
            } else {
                updateInsetMapName(activeNewMapName);
            }
            document.getElementById('resetSetupBtnCalib')?.classList.remove('hidden');

            window.CalibrationManager.clearTempPreview();
            window.CalibrationManager.drawQuadUI();

            if (!isTiff) {
                window.MapWarpMath.extractPdfVectorVertices(source, pageNum, res.w, res.h).then(grid => {
                    window.CalibrationManager.setSpatialGrid(tabType, grid);
                });
            } else {
                window.CalibrationManager.setSpatialGrid(tabType, null);
            }

        } catch (err) {
            console.error("Error loading calibration map:", err);
            placeholderText.innerHTML = `<p class='text-red-400'>Error loading map file.</p>`;
        }
    }

    // Modal Confirmation Handlers
    document.getElementById('btnConfirmAreaNo')?.addEventListener('click', () => {
        areaConfirmModal.classList.add('hidden');
        window.CalibrationManager.clearPoints(window.CalibrationManager.getActiveTab());
        window.CalibrationManager.clearTempPreview();
        window.CalibrationManager.drawQuadUI();
    });

    document.getElementById('btnConfirmAreaYes')?.addEventListener('click', async () => {
        areaConfirmModal.classList.add('hidden');
        document.getElementById('redoDrawingsBtnCalib')?.classList.remove('hidden');

        const pointsNew = window.CalibrationManager.getPoints('New');
        const pointsOld = window.CalibrationManager.getPoints('Old');

        if (pointsNew.length === 4 && pointsOld.length < 4) {
            document.getElementById('phaseNewMap').classList.add('hidden');
            document.getElementById('phaseOldMap').classList.remove('hidden');
            window.CalibrationManager.renderNewMapInsetThumbnail();

            const oldSource = activeOldFileObj || activeOldMapSource || activeOldBlobUrl;
            if (oldSource) {
                const baseName = activeOldMapName || (typeof oldSource === 'string' ? 'Database Map' : getCleanFileName(oldSource));
                loadCalibrationMap(oldSource, baseName, 'Old');
            } else {
                window.ComparisonTools.clearCalibrationPatchContext();

                if (calibOverlay && primaryMap) {
                    primaryMap.removeLayer(calibOverlay);
                    calibOverlay = null;
                }
                revokeCalibOverlayUrl();

                if (svgOverlayLayer && primaryMap) {
                    primaryMap.removeLayer(svgOverlayLayer);
                    svgOverlayLayer = null;
                }
                window.CalibrationManager.clearTempPreview();

                primaryMapEl.classList.add('hidden');
                primaryMapEl.style.display = 'none';

                zoomControls.classList.add('hidden');
                zoomControls.style.display = 'none';

                placeholderText.innerHTML = `
                    <p class="text-lg font-bold opacity-80 text-[#4c5c68]">First Map Selection Confirmed</p>
                    <p class="text-sm text-slate-500 font-medium">Select or Upload a Second Map from the Left Sidebar to Continue</p>
                `;
                updateHeaderTitle(activeNewMapName);
                updateInsetMapName(activeNewMapName);
                placeholderText.classList.remove('hidden');
                placeholderText.style.display = 'block';
            }
        } else {
            startComparisonMode();
        }
    });

    // ========================================================
    // COMPARISON PIPELINE & WARPING
    // ========================================================
    function startComparisonMode() {
        window.CalibrationManager.setCalibrating(false);
        window.ComparisonTools.clearCalibrationPatchContext();

        const isSideBySide = window.ComparisonTools.getMode() === 'sidebyside';
        primaryMapEl.classList.remove('calib-mode');
        if (!isSideBySide) {
            primaryMapEl.classList.remove('hidden');
            primaryMapEl.style.display = 'block';
        }

        zoomControls.classList.remove('hidden');
        zoomControls.style.display = 'flex';

        placeholderText.classList.add('hidden');
        placeholderText.style.display = 'none';

        document.getElementById('insetPreviewCard')?.classList.add('hidden');
        document.getElementById('sidebarStageCalib')?.classList.add('hidden');
        document.getElementById('sidebarStageOverlay')?.classList.remove('hidden');

        if (calibOverlay && primaryMap) {
            primaryMap.removeLayer(calibOverlay);
            calibOverlay = null;
        }
        revokeCalibOverlayUrl();

        if (svgOverlayLayer && primaryMap) {
            primaryMap.removeLayer(svgOverlayLayer);
            svgOverlayLayer = null;
        }

        if (vectorDrawingOverlay) {
            vectorDrawingOverlay.classList.add('hidden');
        }
        window.CalibrationManager.clearTempPreview();

        alignAndComposite();
    }

    function alignAndComposite() {
        const rawNew = window.CalibrationManager.getPoints('New');
        const rawOld = window.CalibrationManager.getPoints('Old');

        const orderedNew = window.MapWarpMath.orderQuadPoints(rawNew);
        const orderedOld = window.MapWarpMath.orderQuadPoints(rawOld);

        const pOldPx = orderedOld.map(p => ({ x: (p.x / 100) * dimOld.w, y: (p.y / 100) * dimOld.h }));
        const pNewPx = orderedNew.map(p => ({ x: (p.x / 100) * dimNew.w, y: (p.y / 100) * dimNew.h }));

        const transformResult = window.MapWarpMath.computeSmartTransform(pOldPx, pNewPx);
        const M_old_to_new = transformResult.matrix;

        let cropW, cropH;
        let offsetX = 0;
        let offsetY = 0;

        const cOld = document.createElement('canvas');
        const cNew = document.createElement('canvas');
        const ctxOld = cOld.getContext('2d');
        const ctxNew = cNew.getContext('2d');

        if (isFullViewMode) {
            cropW = dimOld.w;
            cropH = dimOld.h;
            cOld.width = cropW;  cOld.height = cropH;
            cNew.width = cropW;  cNew.height = cropH;

            ctxOld.putImageData(pdfImageOld, 0, 0);

            window.MapWarpMath.warpImageMatrix(
                ctxNew, pdfImageNew, dimNew.w, dimNew.h,
                M_old_to_new, cropW, cropH, 0, 0
            );
        } else {
            const xs = pOldPx.map(p => p.x);
            const ys = pOldPx.map(p => p.y);
            offsetX = Math.floor(Math.min(...xs));
            offsetY = Math.floor(Math.min(...ys));
            cropW = Math.ceil(Math.max(...xs)) - offsetX;
            cropH = Math.ceil(Math.max(...ys)) - offsetY;

            cOld.width = cropW;  cOld.height = cropH;
            cNew.width = cropW;  cNew.height = cropH;

            ctxOld.putImageData(pdfImageOld, -offsetX, -offsetY);

            window.MapWarpMath.warpImageMatrix(
                ctxNew, pdfImageNew, dimNew.w, dimNew.h,
                M_old_to_new, cropW, cropH, offsetX, offsetY
            );
        }

        // Fast JPEG encoding for large capped base bitmaps keeps memory & encode latency low;
        // zoomed views stream crisp high-res patches on demand.
        const useFastOldJpeg = (cropW * cropH) > 2500000;
        const oldMime = useFastOldJpeg ? 'image/jpeg' : 'image/png';
        const oldQuality = useFastOldJpeg ? 0.88 : undefined;

        cOld.toBlob(blobOld => {
            cNew.toBlob(blobNew => {
                revokeComparisonBaseUrls();

                const urlOld = URL.createObjectURL(blobOld);
                const urlNew = URL.createObjectURL(blobNew);
                activeCompOldUrl = urlOld;
                activeCompNewUrl = urlNew;

                const compBounds = [[0, 0], [cropH, cropW]];
                const fullOldBounds = [[0, 0], [dimOld.h, dimOld.w]];
                const fullNewBounds = [[0, 0], [dimNew.h, dimNew.w]];

                const map = getOrCreatePrimaryMap();
                const isPrimaryVisible = primaryMapEl && primaryMapEl.clientWidth > 0;

                if (isPrimaryVisible) {
                    map.invalidateSize();
                    map.setMinZoom(-20);

                    if (lockedComparisonMinZoom === null) {
                        const zoomFitNew = map.getBoundsZoom(fullNewBounds, false, [10, 10]);
                        const zoomFitOld = map.getBoundsZoom(fullOldBounds, false, [10, 10]);
                        const zoomFitComp = map.getBoundsZoom(compBounds, false, [10, 10]);
                        lockedComparisonMinZoom = Math.min(zoomFitNew, zoomFitOld, zoomFitComp);
                    }
                    map.setMinZoom(lockedComparisonMinZoom);
                    map.fitBounds(compBounds, { padding: [10, 10], animate: false });
                } else {
                    const activeSideMap = window.ComparisonTools.getActiveLeaflet();
                    if (activeSideMap) {
                        activeSideMap.fitBounds(compBounds, { padding: [10, 10], animate: false });
                    }
                }

                window.ComparisonTools.startComparison({
                    urlOld,
                    urlNew,
                    bounds: compBounds,
                    fullOldBounds,
                    map,
                    initialZoom: lockedComparisonMinZoom,
                    patchContext: {
                        pageOld: pdfPageOld,
                        pageNew: pdfPageNew,
                        tiffHighResOld,
                        tiffHighResNew,
                        dimOld: { w: dimOld.w, h: dimOld.h },
                        dimNew: { w: dimNew.w, h: dimNew.h },
                        matrix: M_old_to_new,
                        offsetX,
                        offsetY,
                        cropH
                    }
                });
            }, 'image/png');
        }, oldMime, oldQuality);
    }

    // Toggle Full View Button
    if (toggleFullViewBtn) {
        toggleFullViewBtn.onclick = () => {
            isFullViewMode = !isFullViewMode;
            if (isFullViewMode) {
                fullViewStatusText.innerText = 'ON';
                fullViewStatusText.className = 'text-[#8AFF47] font-bold uppercase';
                toggleFullViewBtn.className = 'text-[10px] font-bold px-2 py-1 rounded bg-[#1985a1] text-white border border-[#8AFF47]/50 transition cursor-pointer flex items-center gap-1 shrink-0 shadow-md';
            } else {
                fullViewStatusText.innerText = 'OFF';
                fullViewStatusText.className = 'text-slate-400 uppercase';
                toggleFullViewBtn.className = 'text-[10px] font-bold px-2 py-1 rounded bg-black/30 hover:bg-black/50 text-slate-200 border border-white/10 transition cursor-pointer flex items-center gap-1 shrink-0';
            }
            if (window.CalibrationManager.getPoints('Old').length === 4 && window.CalibrationManager.getPoints('New').length === 4) {
                alignAndComposite();
            }
        };
    }

    // Zoom Controls
    const zReset = document.getElementById('zoomReset');
    const zIn = document.getElementById('zoomIn');
    const zOut = document.getElementById('zoomOut');

    if (zReset) {
        zReset.onclick = () => {
            window.ComparisonTools.hidePatchOverlay();
            const map = window.ComparisonTools.getActiveLeaflet();
            const isCompStage = !document.getElementById('sidebarStageOverlay')?.classList.contains('hidden');
            const b = isCompStage ? window.ComparisonTools.getCompBounds() : currentMapBounds;
            const pad = isCompStage ? [10, 10] : [15, 15];
            if (map && b) {
                map.fitBounds(b, { padding: pad, animate: false });
                window.ComparisonTools.scheduleViewportPatch(false);
            }
        };
    }
    if (zIn) {
        zIn.onclick = () => {
            const map = window.ComparisonTools.getActiveLeaflet();
            if (!map) return;
            map.zoomIn(0.5, { animate: false });
            window.ComparisonTools.scheduleViewportPatch(false);
        };
    }
    if (zOut) {
        zOut.onclick = () => {
            const map = window.ComparisonTools.getActiveLeaflet();
            if (!map) return;
            const minZ = map.getMinZoom();
            const targetZoom = Math.max(minZ, map.getZoom() - 0.5);
            map.setZoom(targetZoom, { animate: false });
            window.ComparisonTools.scheduleViewportPatch(false);
        };
    }

    // Upload Handlers
    document.getElementById('uploadNewMap')?.addEventListener('change', (e) => {
        const file = e.target.files[0];
        if (!file) return;
        applyMapChoiceLock('New', 'upload');
        const baseName = getCleanFileName(file);
        activeNewFileObj = file;
        loadCalibrationMap(file, baseName, 'New');
    });

    document.getElementById('uploadOldMap')?.addEventListener('change', (e) => {
        const file = e.target.files[0];
        if (!file) return;
        applyMapChoiceLock('Old', 'upload');
        const baseName = getCleanFileName(file);
        activeOldFileObj = file;
        loadCalibrationMap(file, baseName, 'Old');
    });

    // Reset & Restart Handlers
    const handleRestartSetup = () => window.location.reload();
    document.getElementById('resetSetupBtnCalib')?.addEventListener('click', handleRestartSetup);
    document.getElementById('resetSetupBtnOverlay')?.addEventListener('click', handleRestartSetup);

    function handleRestartDrawing() {
        window.CalibrationManager.clearPoints('New');
        window.CalibrationManager.clearPoints('Old');
        window.CalibrationManager.setActiveTab('New');
        window.CalibrationManager.setCalibrating(true);
        lockedComparisonMinZoom = null;

        window.ComparisonTools.clearCalibrationPatchContext();
        window.ComparisonTools.destroy();
        revokeComparisonBaseUrls();

        if (calibOverlay && primaryMap) {
            primaryMap.removeLayer(calibOverlay);
            calibOverlay = null;
        }
        revokeCalibOverlayUrl();

        if (svgOverlayLayer && primaryMap) {
            primaryMap.removeLayer(svgOverlayLayer);
            svgOverlayLayer = null;
        }

        document.getElementById('sidebarStageOverlay')?.classList.add('hidden');
        document.getElementById('sidebarStageCalib')?.classList.remove('hidden');
        document.getElementById('phaseNewMap').classList.add('hidden');
            document.getElementById('phaseOldMap').classList.remove('hidden');
            updateInsetMapName(activeNewMapName);
            window.CalibrationManager.renderNewMapInsetThumbnail();
        document.getElementById('instructionOldMap')?.classList.add('hidden');
        document.getElementById('instructionNewMap')?.classList.remove('hidden');
        document.getElementById('redoDrawingsBtnCalib')?.classList.add('hidden');

        primaryMapEl.classList.remove('hidden');
        primaryMapEl.style.display = 'block';

        const source = activeNewMapSource || activeNewFileObj || activeNewBlobUrl;
        const name = activeNewMapName || document.getElementById('customSelectLabel')?.innerText || '';

        if (source) {
            loadCalibrationMap(source, name, 'New');
        } else {
            window.CalibrationManager.clearTempPreview();
            window.CalibrationManager.drawQuadUI();
        }
    }

    document.getElementById('redoDrawingsBtnCalib')?.addEventListener('click', handleRestartDrawing);
    document.getElementById('redoDrawingsBtn')?.addEventListener('click', handleRestartDrawing);

    function getCleanFileName(file) {
        if (!file) return 'Upload';
        return file.name.replace(/\.[^/.]+$/, "");
    }

    function updateInsetMapName(mapName = activeNewMapName) {
        const insetElem = document.getElementById('insetMapName');
        if (insetElem) {
            insetElem.innerText = mapName || '';
        }
    }

    function updateHeaderTitle(mapName) {
        const elems = document.querySelectorAll('#headerMapName');
        const text = mapName ? `${mapName}` : '';
        elems.forEach(el => {
            el.innerText = text;
        });
        updateInsetMapName(activeNewMapName || mapName);
    }

})();