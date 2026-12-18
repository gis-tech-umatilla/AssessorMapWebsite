pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';

const dropZone = document.getElementById('dropZone');
const fileInput = document.getElementById('fileInput');
const summaryPane = document.getElementById('summaryPane');
const rawPane = document.getElementById('rawPane');
const statusBar = document.getElementById('statusBar');
const summaryBadge = document.getElementById('summaryBadge');
const fileMetrics = document.getElementById('fileMetrics');
const copySummaryBtn = document.getElementById('copySummaryBtn');
const copyRawBtn = document.getElementById('copyRawBtn');
const customSelectBtn = document.getElementById('customSelectBtn');
const customSelectMenu = document.getElementById('customSelectMenu');
const customSelectLabel = document.getElementById('customSelectLabel');

let completeRawStreamText = '';
let activePacCategory = 'pdfUa';
let pacAuditResults = null;

// Valid Adobe Accessibility Tags (ISO 32000)
const VALID_PDF_TAGS = new Set([
    'Document', 'Part', 'Art', 'Sect', 'Div', 'BlockQuote', 'Caption', 'TOC', 'TOCI', 'Index', 'NonStruct', 'Private',
    'H', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'P', 'L', 'LI', 'Lbl', 'LBody',
    'Table', 'TR', 'TH', 'TD', 'THead', 'TBody', 'TFoot',
    'Span', 'Quote', 'Note', 'Reference', 'BibEntry', 'Code', 'Link', 'Annot',
    'Ruby', 'RB', 'RT', 'RP', 'WT', 'WP', 'Figure', 'Formula', 'Form', 'Artifact'
]);

// ========================================================
// DATABASE DROPDOWN INTEGRATION (MATCHES COMPARISON TOOL)
// ========================================================
if (customSelectBtn && customSelectMenu) {
    customSelectBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        customSelectMenu.classList.toggle('hidden');
    });

    window.addEventListener('click', (e) => {
        if (!customSelectMenu.contains(e.target) && !customSelectBtn.contains(e.target)) {
            customSelectMenu.classList.add('hidden');
        }
    });
}

window.addEventListener('auth:success', (e) => {
    populateMapDropdown(e.detail?.prefix);
});
function multiplyPdfMatrices(m1, m2) {
    return [
        m1[0] * m2[0] + m1[2] * m2[1],
        m1[1] * m2[0] + m1[3] * m2[1],
        m1[0] * m2[2] + m1[2] * m2[3],
        m1[1] * m2[2] + m1[3] * m2[3],
        m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
        m1[1] * m2[4] + m1[3] * m2[5] + m1[5]
    ];
}

async function detectPdfContentType(pdf) {
    const OPS = pdfjsLib.OPS;

    // TOLERANCES (easy to adjust):
    // Set RASTER_LIGHT_TOLERANCE to 0 if you want even a 1-2% raster County Logo to light up RASTER.
    // Set it to 0.03 (3% of sheet area) to keep tiny logos from lighting up RASTER.
    const RASTER_LIGHT_TOLERANCE = 0.00;
    // Minimum painted vector paths per page to count as real vector linework (ignores 1-3 scan framing rects; OCR text is already ignored)
    const VECTOR_PATH_TOLERANCE = 10;
    // Path count that represents a "full" vector sheet when balancing against a full-page aerial
    const FULL_VECTOR_PATH_REF = 400;

    let totalRasterImages = 0;
    let totalVectorPaints = 0;
    let hasTextOps = false;
    let sumRasterRatio = 0;
    let sumVectorWeight = 0;
    let maxPageRasterRatio = 0;

    for (let p = 1; p <= pdf.numPages; p++) {
        const page = await pdf.getPage(p);
        const view = page.view || [0, 0, 612, 792];
        const pageArea = Math.max(1, Math.abs((view[2] - view[0]) * (view[3] - view[1])));

        const opList = await page.getOperatorList();
        const fns = opList.fnArray || [];
        const args = opList.argsArray || [];

        let ctm = [1, 0, 0, 1, 0, 0];
        const ctmStack = [];
        let pageRasterArea = 0;
        let pageVectorPaints = 0;

        for (let i = 0; i < fns.length; i++) {
            const fn = fns[i];
            const fnArgs = args[i];

            if (fn === OPS.save) {
                ctmStack.push(ctm);
            } else if (fn === OPS.restore) {
                ctm = ctmStack.pop() || [1, 0, 0, 1, 0, 0];
            } else if (fn === OPS.transform && Array.isArray(fnArgs) && fnArgs.length === 6) {
                ctm = multiplyPdfMatrices(ctm, fnArgs);
            } else if (fn === OPS.paintFormXObjectBegin) {
                ctmStack.push(ctm);
                const matrix = fnArgs && fnArgs[0];
                if (Array.isArray(matrix) && matrix.length === 6) {
                    ctm = multiplyPdfMatrices(ctm, matrix);
                }
            } else if (fn === OPS.paintFormXObjectEnd) {
                ctm = ctmStack.pop() || [1, 0, 0, 1, 0, 0];
            } else if (
                fn === OPS.paintImageXObject ||
                fn === OPS.paintJpegXObject ||
                fn === OPS.paintInlineImageXObject ||
                fn === OPS.paintImageMaskXObject ||
                fn === OPS.paintImageXObjectRepeat ||
                fn === OPS.paintImageMaskXObjectRepeat
            ) {
                totalRasterImages++;
                const drawnArea = Math.abs(ctm[0] * ctm[3] - ctm[1] * ctm[2]);
                pageRasterArea += drawnArea > 0 ? drawnArea : pageArea;
            } else if (
                fn === OPS.stroke ||
                fn === OPS.closeStroke ||
                fn === OPS.fill ||
                fn === OPS.eoFill ||
                fn === OPS.fillStroke ||
                fn === OPS.eoFillStroke ||
                fn === OPS.closeFillStroke ||
                fn === OPS.closeEOFillStroke
            ) {
                pageVectorPaints++;
                totalVectorPaints++;
            } else if (fn === OPS.showText || fn === OPS.showSpacedText) {
                hasTextOps = true;
            }
        }

        const pageRasterRatio = Math.min(1, pageRasterArea / pageArea);
        maxPageRasterRatio = Math.max(maxPageRasterRatio, pageRasterRatio);
        sumRasterRatio += pageRasterRatio;

        // Ignore 1-9 framing/clipping rectangles on scanned sheets; otherwise scale up to 1.0
        const effectiveVector = pageVectorPaints >= VECTOR_PATH_TOLERANCE
            ? Math.min(1, pageVectorPaints / FULL_VECTOR_PATH_REF)
            : (pageRasterRatio === 0 && (pageVectorPaints > 0 || hasTextOps) ? 1 : 0);

        sumVectorWeight += effectiveVector;
    }

    const avgRaster = sumRasterRatio / Math.max(1, pdf.numPages);
    const avgVector = sumVectorWeight / Math.max(1, pdf.numPages);

    const hasRaster = totalRasterImages > 0 && maxPageRasterRatio > RASTER_LIGHT_TOLERANCE;
    const hasVector = avgVector > 0 || (!hasRaster && (totalVectorPaints > 0 || hasTextOps));

    let vectorPct = 0;
    let rasterPct = 0;

    if (hasVector && hasRaster) {
        const totalWeight = avgVector + avgRaster;
        rasterPct = Math.round((avgRaster / totalWeight) * 100);
        // Clamp so if both are active, neither displays as "0%" or "100%"
        rasterPct = Math.min(99, Math.max(1, rasterPct));
        vectorPct = 100 - rasterPct;
    } else if (hasVector) {
        vectorPct = 100;
        rasterPct = 0;
    } else if (hasRaster) {
        vectorPct = 0;
        rasterPct = 100;
    }

    return {
        hasVector,
        hasRaster,
        vectorPct,
        rasterPct,
        totalRasterImages,
        totalVectorPaints,
        sheetRasterCoveragePct: (maxPageRasterRatio * 100).toFixed(1)
    };
}

function renderSummaryHeaderBadge(info) {
    if (!summaryBadge || !info) return;

    const {
        hasVector,
        hasRaster,
        vectorPct,
        rasterPct,
        totalRasterImages,
        totalVectorPaints,
        sheetRasterCoveragePct
    } = info;

    const tooltipParts = [
        `Composition split: ${vectorPct}% Vector / ${rasterPct}% Raster`,
        `Painted vector paths: ${totalVectorPaints.toLocaleString()}`,
        `Embedded raster images: ${totalRasterImages} (${sheetRasterCoveragePct}% of sheet area; OCR text ignored)`
    ];
    const tooltip = tooltipParts.join(' | ');

    const vecClass = hasVector ? 'is-active is-vector' : '';
    const rasClass = hasRaster ? 'is-active is-raster' : '';

    const vecPctHtml = (vectorPct > 0 && vectorPct < 100) ? `<span class="seg-pct">${vectorPct}%</span>` : '';
    const rasPctHtml = (rasterPct > 0 && rasterPct < 100) ? `<span class="seg-pct">${rasterPct}%</span>` : '';

    summaryBadge.className = 'seg-status';
    summaryBadge.title = tooltip;
    summaryBadge.setAttribute('role', 'status');
    summaryBadge.setAttribute('aria-label', tooltip);

    summaryBadge.innerHTML = `
        <span class="seg-item ${vecClass}">Vector${vecPctHtml}</span>
        <span class="seg-item ${rasClass}">Raster${rasPctHtml}</span>
    `;
}

function setContentTypeIndicator(type) {
    const container = document.getElementById('contentTypeSeg');
    if (!container) return;

    const labels = {
        vector: 'Vector only (no embedded raster images detected)',
        raster: 'Raster only (bitmap/scanned content)',
        hybrid: 'Hybrid (both vector paths and raster images)',
        unknown: 'Unknown'
    };

    container.setAttribute('aria-label', `PDF content type: ${labels[type] || 'Unknown'}`);
    container.title = labels[type] || 'Unknown';

    container.querySelectorAll('.seg-item').forEach(el => {
        const itemType = el.dataset.type;
        const active = itemType === type;
        el.classList.toggle('is-active', active);
        el.classList.toggle('is-vector', active && type === 'vector');
        el.classList.toggle('is-raster', active && type === 'raster');
        el.classList.toggle('is-hybrid', active && type === 'hybrid');
    });
}

function resetDropdownSelection() {
    if (customSelectLabel) {
        customSelectLabel.innerText = 'Select Map...';
        customSelectLabel.className = 'truncate text-slate-300 font-medium';
    }
    if (customSelectMenu) {
        customSelectMenu.querySelectorAll('[data-selected="true"]').forEach(el => {
            el.dataset.selected = 'false';
            el.classList.remove('bg-[#1985a1]/40', 'text-white', 'font-bold');
        });
    }
}

async function populateMapDropdown(currentUserPrefix) {
    if (!customSelectMenu || !window.MapService) return;

    try {
        const { tree } = await window.MapService.getOrganizedDirectory(currentUserPrefix);
        renderMapDropdownMenu(customSelectMenu, tree, async (m, baseName) => {
            customSelectMenu.classList.add('hidden');

            if (/\.(tif|tiff)$/i.test(m.map_name || '') || /\.(tif|tiff)(\?|$)/i.test(m.file_url || '')) {
                alert('This database record is a TIFF file. PDF Metadata Viewer only inspects PDF files.');
                resetDropdownSelection();
                return;
            }

            if (customSelectLabel) {
                customSelectLabel.innerText = baseName;
                customSelectLabel.className = 'truncate text-white font-bold';
            }
            if (fileInput) fileInput.value = '';

            await loadDatabasePdf(m, baseName);
        });
    } catch (err) {
        console.error('Failed to load maps directory:', err);
        customSelectMenu.innerHTML = `<p class="text-xs text-red-400 italic p-3">Error loading maps database.</p>`;
    }
}

function renderMapDropdownMenu(menuEl, tree, onSelectItem) {
    if (!menuEl) return;

    menuEl.innerHTML = '';
    const mapPluralTerm = typeof getMapTerm === 'function' ? getMapTerm(true).toLowerCase() : 'maps';

    if (!tree || tree.length === 0) {
        menuEl.innerHTML = `<p class="text-xs text-slate-400 italic p-3">No ${mapPluralTerm} available.</p>`;
        return;
    }

    tree.forEach(creatorBranch => {
        const creatorCard = document.createElement('div');
        creatorCard.className = 'bg-[#58646e] rounded-xl mb-2.5 border border-black/20 shadow-sm flex flex-col overflow-hidden';

        const creatorHex = window.getUserHexColor
            ? window.getUserHexColor(creatorBranch.creatorPrefix || creatorBranch.creatorName)
            : '#94a3b8';

        const creatorHeader = document.createElement('div');
        creatorHeader.className = 'bg-[#36424a] px-3 py-2 flex items-center justify-between border-b border-black/20 select-none';
        creatorHeader.innerHTML = `<h3 class="text-xs font-extrabold tracking-wider" style="color: ${creatorHex}">${creatorBranch.creatorName}</h3>`;
        creatorCard.appendChild(creatorHeader);

        const creatorBody = document.createElement('div');
        creatorBody.className = 'p-2 flex flex-col space-y-2';

        creatorBranch.groups.forEach(folder => {
            if (!folder.maps || folder.maps.length === 0) return;

            const folderCard = document.createElement('div');
            folderCard.className = 'flex flex-col bg-[#44535d] rounded-lg overflow-hidden border border-black/20 text-slate-100 shadow-sm';

            const folderHeader = document.createElement('div');
            folderHeader.className = 'w-full flex justify-between items-center bg-[#36424a] px-2.5 py-1.5 text-xs font-bold text-slate-200 border-b border-black/20 select-none';
            folderHeader.innerHTML = `<span class="flex items-center space-x-1.5"><span>📂</span><span class="tracking-wide">${folder.name}</span></span>`;
            folderCard.appendChild(folderHeader);

            const mapsWrapper = document.createElement('div');
            mapsWrapper.className = 'p-1.5 space-y-1 bg-[#44535d]';

            folder.maps.forEach(m => {
                const baseName = m.map_name.replace(/\.(pdf|tif|tiff)$/i, '');
                const itemBtn = document.createElement('div');
                itemBtn.className = 'w-full text-left px-2.5 py-1.5 bg-[#44535d] hover:bg-[#3d4b54] text-slate-200 hover:text-white rounded-md text-xs flex justify-between items-center cursor-pointer transition select-none shadow-xs';

                const labelSpan = document.createElement('span');
                labelSpan.className = 'truncate pr-2 font-medium flex items-center space-x-1.5 pointer-events-none';
                labelSpan.innerHTML = `<span class="opacity-70">📄</span><span>${baseName}</span>`;

                const badgeWrapper = document.createElement('div');
                badgeWrapper.className = 'flex items-center space-x-1 shrink-0 pointer-events-none';

                const sortedReviewers = window.MapService?.sortReviewers
                    ? window.MapService.sortReviewers(m.reviewed_by || [])
                    : (m.reviewed_by || []);

                sortedReviewers.forEach(prefix => {
                    const badge = document.createElement('span');
                    const badgeColor = window.getUserHexColor ? window.getUserHexColor(prefix) : '#64748b';
                    const initials = typeof getReviewerInitials === 'function'
                        ? getReviewerInitials(prefix)
                        : String(prefix).slice(0, 2).toUpperCase();
                    const reviewerName = window.MapService?.getFormattedFirstName
                        ? window.MapService.getFormattedFirstName(prefix)
                        : prefix;

                    badge.className = 'w-5 h-5 rounded-full text-[9px] font-bold flex items-center justify-center text-white border border-black/20 shadow-xs shrink-0';
                    badge.style.backgroundColor = badgeColor;
                    badge.innerText = initials;
                    badge.title = `Reviewed by ${reviewerName}`;
                    badgeWrapper.appendChild(badge);
                });

                itemBtn.appendChild(labelSpan);
                itemBtn.appendChild(badgeWrapper);

                itemBtn.onclick = (e) => {
                    e.stopPropagation();
                    menuEl.querySelectorAll('[data-selected="true"]').forEach(el => {
                        el.dataset.selected = 'false';
                        el.classList.remove('bg-[#1985a1]/40', 'text-white', 'font-bold');
                    });
                    itemBtn.dataset.selected = 'true';
                    itemBtn.classList.add('bg-[#1985a1]/40', 'text-white', 'font-bold');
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

async function loadDatabasePdf(mapRecord, baseName) {
    summaryBadge.className = 'badge badge-blue';
    summaryBadge.innerText = 'Fetching PDF...';
    rawPane.innerHTML = `// Downloading "${escapeHtml(mapRecord.map_name || baseName)}" from database...`;

    try {
        const response = await fetch(mapRecord.file_url);
        if (!response.ok) {
            throw new Error(`HTTP ${response.status} (${response.statusText})`);
        }

        const blob = await response.blob();
        const fileName = /\.pdf$/i.test(mapRecord.map_name || '')
            ? mapRecord.map_name
            : `${baseName}.pdf`;

        const pdfFile = new File([blob], fileName, { type: 'application/pdf' });
        await handleFile(pdfFile);
    } catch (err) {
        console.error('Error loading database PDF:', err);
        summaryBadge.className = 'badge badge-red';
        summaryBadge.innerText = 'Load Failed';
        summaryPane.innerHTML = `<p style="color: #ff6467; font-size: 0.8rem; font-weight: bold;">Error fetching database PDF: ${escapeHtml(err.message)}</p>`;
        rawPane.innerHTML = `// Failed to fetch database PDF: ${escapeHtml(err.message)}`;
    }
}

// ========================================================
// LOCAL BROWSE & FULL-WINDOW DRAG-AND-DROP LISTENERS
// ========================================================
dropZone.addEventListener('click', () => {
    fileInput.value = '';
    fileInput.click();
});

fileInput.addEventListener('change', (e) => {
    if (e.target.files && e.target.files.length > 0) {
        resetDropdownSelection();
        handleFile(e.target.files[0]);
    }
});

function isFileDragEvent(e) {
    if (!e.dataTransfer || !e.dataTransfer.types) return false;
    return Array.from(e.dataTransfer.types).includes('Files');
}

let windowDragDepth = 0;

function clearDragVisuals() {
    windowDragDepth = 0;
    document.body.classList.remove('window-drag-active');
    dropZone.classList.remove('drag-active');
}

window.addEventListener('dragenter', (e) => {
    if (!isFileDragEvent(e)) return;
    e.preventDefault();
    windowDragDepth++;
    document.body.classList.add('window-drag-active');
    dropZone.classList.add('drag-active');
});

window.addEventListener('dragover', (e) => {
    if (!isFileDragEvent(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    document.body.classList.add('window-drag-active');
    dropZone.classList.add('drag-active');
});

window.addEventListener('dragleave', (e) => {
    if (!isFileDragEvent(e)) return;
    e.preventDefault();
    windowDragDepth = Math.max(0, windowDragDepth - 1);
    if (windowDragDepth === 0 || (!e.relatedTarget && e.clientX <= 0 && e.clientY <= 0)) {
        clearDragVisuals();
    }
});

window.addEventListener('drop', (e) => {
    if (!isFileDragEvent(e)) return;
    e.preventDefault();
    e.stopPropagation();
    clearDragVisuals();

    if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length > 0) {
        if (customSelectMenu) customSelectMenu.classList.add('hidden');
        resetDropdownSelection();
        handleFile(e.dataTransfer.files[0]);
    }
});

// Toolbar Copy Buttons
if (copySummaryBtn) copySummaryBtn.addEventListener('click', copySummaryText);
if (copyRawBtn) copyRawBtn.addEventListener('click', copyRawStreamText);

// Delegated Listener for Accessibility Category Tabs
summaryPane.addEventListener('click', (e) => {
    const btn = e.target.closest('.pac-cat-btn');
    if (!btn || !btn.dataset.pacCat) return;
    switchPacCat(btn.dataset.pacCat, btn);
});

async function handleFile(file) {
    if (!file) return;

    const isPdf = file.type === 'application/pdf' || /\.pdf$/i.test(file.name);
    if (!isPdf) {
        alert('Please select or drop a valid PDF file.');
        return;
    }

    rawPane.innerHTML = '// Decompressing object stream tables...';

    try {
        const arrayBuffer = await file.arrayBuffer();
        const localBuffer = arrayBuffer.slice(0);
        const uint8Array = new Uint8Array(localBuffer);

        const loadingTask = pdfjsLib.getDocument({ data: arrayBuffer });
        const pdf = await loadingTask.promise;

        let meta = { info: {}, metadata: null };
        try { meta = await pdf.getMetadata(); } catch (e) { console.warn(e); }

        let markInfo = null;
        try {
            if (typeof pdf.getMarkInfo === 'function') markInfo = await pdf.getMarkInfo();
        } catch (e) { console.warn(e); }

        const decoder = new TextDecoder('latin1');
        const rawPdfText = decoder.decode(uint8Array);

        // Unpack PDF 1.5+ compressed /ObjStm streams so /VP, /Measure, /GCS, and /LGIDict are visible
        const expandedObjStreams = await expandCompressedObjectStreams(uint8Array, rawPdfText);
        const searchablePdfText = expandedObjStreams ? `${expandedObjStreams}\n${rawPdfText}` : rawPdfText;

        // Core Geospatial Inspections
        const geoTiffInfo = scanForGeoTiffTags(uint8Array);
        const geoTiffDetected = Boolean(geoTiffInfo);
        const vpChain = resolveViewportChain(searchablePdfText);
        const lgiChain = resolveLgiChain(searchablePdfText);

        const hasVp = Boolean(vpChain);
        const hasLgi = Boolean(lgiChain) || /\/LGIDict(?=$|[\s[\]()<>{}\/%])/.test(searchablePdfText);
        const hasPtData = /\/PtData(?=$|[\s[\]()<>{}\/%])/.test(searchablePdfText);
        const isGeoreferenced = hasVp || hasLgi || geoTiffDetected || hasPtData;

        const activeGeoChain = vpChain || lgiChain || geoTiffInfo;

        const compactOcr = await extractCompactOcr(pdf);
        const contentType = await detectPdfContentType(pdf);
        const pageGeometries = await extractPageGeometries(pdf, searchablePdfText);
        const fonts = extractDetailedFonts(searchablePdfText);
        const rawXmp = meta.metadata ? meta.metadata.getRaw() : null;

        const streams = extractAllContentStreams(rawPdfText);
        const xobjects = extractFormXObjects(rawPdfText);

        // Extract Complete Adobe Document Properties
        const adobeProps = extractAdobeProperties({
            file,
            pdf,
            docInfo: meta.info || {},
            rawPdfText: searchablePdfText,
            headerPdfText: rawPdfText,
            rawXmp,
            pageGeometries,
            markInfo
        });

        pacAuditResults = await evaluateComprehensivePac({
            rawPdfText: searchablePdfText,
            originalPdfText: rawPdfText,
            markInfo,
            adobeProps,
            fonts,
            compactOcr,
            rawXmp,
            pageGeometries
        }, pdf);

        // Render Left Summary Pane
        buildSummaryPane({
            isGeoreferenced,
            hasVp,
            hasLgi,
            geoTiffDetected,
            hasPtData,
            vpChain: activeGeoChain,
            adobeProps,
            compactOcr,
            fonts,
            pac: pacAuditResults
        });

        // Render Right Unified Stream
        buildUnifiedRawStream({
            rawPdfText: searchablePdfText,
            originalPdfText: rawPdfText,
            metaInfo: meta.info || {},
            adobeProps,
            vpChain: activeGeoChain,
            compactOcr,
            rawXmp,
            fonts,
            streams,
            xobjects
        });

        renderSummaryHeaderBadge(contentType);
        if (fileMetrics) {
            fileMetrics.innerText = `${pdf.numPages} Sheet${pdf.numPages === 1 ? '' : 's'} | ${(file.size / (1024 * 1024)).toFixed(2)} MB`;
        }

    } catch (err) {
        console.error(err);
        if (statusBar) statusBar.innerText = `Parsing Error: ${err.message}`;
        summaryPane.innerHTML = `<p style="color: #ff6467; font-size: 0.8rem; font-weight: bold;">Error reading PDF: ${err.message}</p>`;
    }
}

function extractAdobeProperties({ file, pdf, docInfo, rawPdfText, headerPdfText, rawXmp, pageGeometries, markInfo }) {
    const xmp = rawXmp || '';
    const headerSource = headerPdfText || rawPdfText;

    const title = docInfo.Title || extractRegexValue(rawPdfText, /\/Title\s*\(([^)]+)\)/) || extractXmpTag(xmp, 'dc:title') || 'None';
    const author = docInfo.Author || extractRegexValue(rawPdfText, /\/Author\s*\(([^)]+)\)/) || extractXmpTag(xmp, 'dc:creator') || 'None';
    const subject = docInfo.Subject || extractRegexValue(rawPdfText, /\/Subject\s*\(([^)]+)\)/) || extractXmpTag(xmp, 'dc:description') || 'None';
    const keywords = docInfo.Keywords || extractRegexValue(rawPdfText, /\/Keywords\s*\(([^)]+)\)/) || extractXmpTag(xmp, 'pdf:Keywords') || 'None';

    const application = docInfo.Creator || extractRegexValue(rawPdfText, /\/Creator\s*\(([^)]+)\)/) || extractXmpTag(xmp, 'xmp:CreatorTool') || 'None';
    const producer = docInfo.Producer || extractRegexValue(rawPdfText, /\/Producer\s*\(([^)]+)\)/) || extractXmpTag(xmp, 'pdf:Producer') || 'None';

    const createdRaw = docInfo.CreationDate || extractRegexValue(rawPdfText, /\/CreationDate\s*\(([^)]+)\)/) || extractXmpTag(xmp, 'xmp:CreateDate');
    const modifiedRaw = docInfo.ModDate || extractRegexValue(rawPdfText, /\/ModDate\s*\(([^)]+)\)/) || extractXmpTag(xmp, 'xmp:ModifyDate');
    const created = formatPdfDate(createdRaw);
    const modified = formatPdfDate(modifiedRaw);

    const versionMatch = headerSource.substring(0, 50).match(/%PDF-(\d\.\d)/);
    const rawVer = versionMatch ? versionMatch[1] : '1.5';
    const verMap = {
        '1.0': '1.0 (Acrobat 1.x)', '1.1': '1.1 (Acrobat 2.x)', '1.2': '1.2 (Acrobat 3.x)',
        '1.3': '1.3 (Acrobat 4.x)', '1.4': '1.4 (Acrobat 5.x)', '1.5': '1.5 (Acrobat 6.x)',
        '1.6': '1.6 (Acrobat 7.x)', '1.7': '1.7 (Acrobat 8.x / ISO 32000-1)', '2.0': '2.0 (ISO 32000-2)'
    };
    const pdfVersionStr = verMap[rawVer] || `${rawVer}`;

    const isLinearized = headerSource.substring(0, 1024).includes('/Linearized');

    const p1 = pageGeometries[0] || { mediaBox: [0, 0, 612, 792], rotation: 0, userUnit: 1.0 };
    const ptW = Math.abs(p1.mediaBox[2] - p1.mediaBox[0]) * (p1.userUnit || 1.0);
    const ptH = Math.abs(p1.mediaBox[3] - p1.mediaBox[1]) * (p1.userUnit || 1.0);
    const inW = (ptW / 72).toFixed(2);
    const inH = (ptH / 72).toFixed(2);
    const pageSizeStr = `${inW} x ${inH} in (${ptW.toFixed(2)} x ${ptH.toFixed(2)} pt / px)`;

    const uniqueTagTypes = new Set();
    let totalStructuralTags = 0;
    const sRegex = /\/S\s*\/([A-Za-z0-9]+)/g;
    let tMatch;
    while ((tMatch = sRegex.exec(rawPdfText)) !== null) {
        if (VALID_PDF_TAGS.has(tMatch[1])) {
            uniqueTagTypes.add(tMatch[1]);
            totalStructuralTags++;
        }
    }
    const isMarked = markInfo ? markInfo.Marked : /\/Marked\s+true\b/.test(rawPdfText);
    const hasStructRoot = rawPdfText.includes('/StructTreeRoot');
    const isTagged = (totalStructuralTags > 0 || isMarked) && hasStructRoot;

    const altMatches = [];
    const altKeyRegex = /\/Alt(?=$|[\s[\]()<>{}\/%])\s*/g;
    let m;
    while ((m = altKeyRegex.exec(rawPdfText)) !== null) {
        const rawVal = readPdfValueAt(rawPdfText, m.index + m[0].length, rawPdfText);
        const decoded = decodePdfTextString(rawVal);
        if (decoded) altMatches.push(decoded);
    }

    let copyright = 'None';
    const xmpRightsNotice = extractXmpTag(xmp, 'dc:rights') || extractXmpTag(xmp, 'xmpRights:WebStatement');
    const pdfCopyright = extractRegexValue(rawPdfText, /\/Copyright\s*\(([^)]+)\)/);
    if (pdfCopyright) copyright = pdfCopyright;
    else if (xmpRightsNotice) copyright = xmpRightsNotice;

    return {
        fileName: file.name,
        fileSizeStr: `${(file.size / (1024 * 1024)).toFixed(2)} MB (${file.size.toLocaleString()} Bytes)`,
        title,
        author,
        subject,
        keywords,
        application,
        producer,
        created,
        modified,
        pdfVersionStr,
        pageCount: pdf.numPages,
        pageSizeStr,
        pageGeometries,
        isTagged,
        tagCount: totalStructuralTags,
        tagTypesList: uniqueTagTypes.size > 0 ? Array.from(uniqueTagTypes).join(', ') : 'None',
        isLinearized,
        altMatches,
        altTextCount: altMatches.length,
        copyright
    };
}

// --- EXTRACT DETAILED FONTS (ADOBE FONTS TAB REPLICA) ---
function extractDetailedFonts(rawPdfText) {
    const fontMap = new Map();
    const fontObjRegex = /(\d+)\s+(\d+)\s+obj[\s\S]*?\/Type\s*\/Font\b[\s\S]*?>>/g;
    let match;

    while ((match = fontObjRegex.exec(rawPdfText)) !== null) {
        const block = match[0];
        const baseFontMatch = block.match(/\/BaseFont\s*\/([A-Za-z0-9+\-]+)/);
        if (!baseFontMatch) continue;

        let rawName = baseFontMatch[1];
        let isSubset = /^[A-Z]{6}\+/.test(rawName);
        let cleanName = rawName.replace(/^[A-Z]{6}\+/, '');

        const subtypeMatch = block.match(/\/Subtype\s*\/([A-Za-z0-9]+)/);
        const subtype = subtypeMatch ? subtypeMatch[1] : 'TrueType';

        const encMatch = block.match(/\/Encoding\s*\/([A-Za-z0-9_\-]+)/);
        const encoding = encMatch ? encMatch[1] : (block.includes('Identity-H') ? 'Identity-H' : 'Ansi / Built-in');

        const isEmbedded = isSubset || block.includes('/FontDescriptor') || block.includes('/FontFile');

        if (!fontMap.has(cleanName)) {
            fontMap.set(cleanName, {
                name: cleanName,
                fullName: `${cleanName} ${isEmbedded ? '(Embedded)' : ''}`,
                type: subtype === 'Type0' ? 'TrueType (CID)' : subtype,
                encoding: encoding,
                embedded: isEmbedded
            });
        }
    }

    if (fontMap.size === 0) {
        const baseRegex = /\/BaseFont\s*\/([A-Za-z0-9+\-]+)/g;
        let bm;
        while ((bm = baseRegex.exec(rawPdfText)) !== null) {
            const cleanName = bm[1].replace(/^[A-Z]{6}\+/, '');
            if (!fontMap.has(cleanName)) {
                fontMap.set(cleanName, {
                    name: cleanName,
                    fullName: `${cleanName} (Embedded)`,
                    type: 'TrueType (CID)',
                    encoding: 'Identity-H',
                    embedded: true
                });
            }
        }
    }

    return Array.from(fontMap.values());
}

async function evaluateComprehensivePac(d, pdf) {
    const raw = d.rawPdfText || '';
    const fileText = d.originalPdfText || raw;
    const doc = d.adobeProps || {};
    const xmp = d.rawXmp || '';

    const PDF_UA_HUB = 'https://pdfa.org/resource/iso-14289-pdfua/';

    const checkpointUrls = {
        pdfUa: {
            'PDF Syntax (ISO 32000-1)': PDF_UA_HUB,
            'Parents of structure elements': PDF_UA_HUB,
            'Logical structure syntax': PDF_UA_HUB,
            'Structural parent tree': PDF_UA_HUB,
            'Fonts': PDF_UA_HUB,
            'Content': PDF_UA_HUB,
            'Embedded Files': PDF_UA_HUB,
            'Natural language': PDF_UA_HUB,
            'Structure Elements': PDF_UA_HUB,
            'Structure tree': PDF_UA_HUB,
            'Role mapping': PDF_UA_HUB,
            'Alternative Descriptions': PDF_UA_HUB,
            'Metadata': PDF_UA_HUB,
            'Document settings': PDF_UA_HUB
        },
        wcag: {
            'Text Alternatives': 'https://www.w3.org/TR/WCAG22/#text-alternatives',
            'Time-based Media': 'https://www.w3.org/TR/WCAG22/#time-based-media',
            'Adaptable': 'https://www.w3.org/TR/WCAG22/#adaptable',
            'Keyboard Accessible': 'https://www.w3.org/TR/WCAG22/#keyboard-accessible',
            'Enough Time': 'https://www.w3.org/TR/WCAG22/#enough-time',
            'Seizures and Physical Reactions': 'https://www.w3.org/TR/WCAG22/#seizures-and-physical-reactions',
            'Navigable': 'https://www.w3.org/TR/WCAG22/#navigable',
            'Input Modalities': 'https://www.w3.org/TR/WCAG22/#input-modalities',
            'Readable': 'https://www.w3.org/TR/WCAG22/#readable',
            'Predictable': 'https://www.w3.org/TR/WCAG22/#predictable',
            'Input Assistance': 'https://www.w3.org/TR/WCAG22/#input-assistance',
            'Compatible': 'https://www.w3.org/TR/WCAG22/#compatible'
        }
    };

    const withUrls = (catKey, items) => items.map(it => {
        const url = checkpointUrls[catKey]?.[it.name];
        return url ? { ...it, url } : { ...it };
    });

    const hasTitle = Boolean(doc.title && doc.title !== 'None' && doc.title.trim().length > 0);
    const langMatch = raw.match(/\/Lang\s*\(([^)]+)\)/);
    const hasLang = Boolean((langMatch && langMatch[1].trim().length > 0) || extractXmpTag(xmp, 'dc:language'));
    const hasDisplayDocTitle = /\/DisplayDocTitle\s+true\b/.test(raw);
    const hasStructTreeRoot = /\/StructTreeRoot(?=$|[\s[\]()<>{}\/%])/.test(raw);
    const hasRoleMap = /\/RoleMap(?=$|[\s[\]()<>{}\/%])/.test(raw);
    const hasEmbeddedFiles = /\/EmbeddedFiles(?=$|[\s[\]()<>{}\/%])|\/Type\s*\/Filespec\b/.test(raw);
    const hasMetadataStream = /\/Metadata\b/.test(raw) || Boolean(xmp);

    // ISO 32000-1 syntax check on raw file bytes + PDF.js load
    const hasValidHeader = /^%PDF-1\.[0-7](?:\r\n|\r|\n)/.test(fileText.slice(0, 16));
    const tailText = fileText.slice(Math.max(0, fileText.length - 4096));
    const hasStartXref = /\bstartxref\b/.test(tailText);
    const hasEof = /%%EOF\b/.test(tailText);
    const hasXrefOrStream = /\bxref\b|\/Type\s*\/XRef\b/.test(fileText);
    const pdfLoadedOk = Boolean(pdf && pdf.numPages > 0);
    const syntaxPassed = hasValidHeader && hasStartXref && hasEof && hasXrefOrStream && pdfLoadedOk;
    const syntaxFailed = !hasValidHeader || !hasEof || !pdfLoadedOk;

    // Structure checks only apply when structure exists
    const isTagged = Boolean(doc.isTagged && hasStructTreeRoot);
    const structDictMatches = raw.match(/<<[\s\S]*?\/S\s*\/[A-Za-z0-9_]+[\s\S]*?>>/g) || [];
    const structElemDicts = structDictMatches.filter(dict =>
        /\/Type\s*\/StructElem\b/.test(dict) ||
        (!/\/Type\s*\/(?:Annot|Page|Pages|Catalog|Font|ExtGState|XObject)\b/.test(dict) && /\/P\b/.test(dict))
    );
    const missingParentCount = structElemDicts.filter(dict => !/\/P\b/.test(dict)).length;
    const hasParentTree = /\/ParentTree(?=$|[\s[\]()<>{}\/%])/.test(raw);
    const hasStructParentRef = /\/StructParents?(?=$|[\s[\]()<>{}\/%])/.test(raw);

    const fontObjBlocks = raw.match(/\d+\s+\d+\s+obj\b[\s\S]*?\/Type\s*\/Font\b[\s\S]*?\bendobj\b/g) || [];
    const fontCount = Math.max(fontObjBlocks.length, (d.fonts && d.fonts.length) || 0);
    const hasAnyToUnicode = /\/ToUnicode\b/.test(raw);
    const missingToUnicode = (!hasAnyToUnicode && fontCount > 0 && isTagged && !(d.compactOcr && d.compactOcr.hasSearchableText)) ? 1 : 0;

    let outlineCount = 0;
    if (pdf && typeof pdf.getOutline === 'function') {
        try {
            const outline = await pdf.getOutline();
            outlineCount = Array.isArray(outline) ? outline.length : 0;
        } catch (_) {}
    }

    const hasSearchableText = Boolean(d.compactOcr && d.compactOcr.hasSearchableText);
    const hasFigureTag = /\/S\s*\/Figure\b/.test(raw);
    const hasAltDescription = doc.altTextCount > 0;
    const hasArtifacts = /\/Artifact\b/.test(raw);
    const hasHeadings = /\bH[1-6]?\b/.test(doc.tagTypesList || '');

    let whitespaceOnlyCount = 0;
    let outOfBoundsCount = 0;
    const pageGeos = d.pageGeometries || [];
    if (d.compactOcr && Array.isArray(d.compactOcr.pages)) {
        d.compactOcr.pages.forEach(pg => {
            const geo = pageGeos[pg.pageNumber - 1];
            const box = geo && Array.isArray(geo.mediaBox) && geo.mediaBox.length >= 4 ? geo.mediaBox : null;
            (pg.lines || []).forEach(line => {
                const txt = (line.text || '').trim();
                if (!txt && line.tokenCount > 0) whitespaceOnlyCount++;
                if (box && Array.isArray(line.bbox) && line.bbox.length >= 3) {
                    const [x, y, w] = line.bbox;
                    const minX = Math.min(box[0], box[2]);
                    const maxX = Math.max(box[0], box[2]);
                    const minY = Math.min(box[1], box[3]);
                    const maxY = Math.max(box[1], box[3]);
                    if (x < minX - 2 || y < minY - 2 || (x + w) > maxX + 2 || y > maxY + 2) {
                        outOfBoundsCount++;
                    }
                }
            });
        });
    }

    const hasToci = /\/S\s*\/TOCI\b/.test(raw);
    const hasLink = /\/S\s*\/Link\b/.test(raw);
    const hasLi = /\/S\s*\/LI\b/.test(raw);
    const hasLbl = /\/S\s*\/Lbl\b/.test(raw);
    const hasTable = /\/S\s*\/Table\b/.test(raw);
    const hasNote = /\/S\s*\/Note\b/.test(raw);
    const hasRichMedia = /\/(?:RichMedia|Sound|Movie|Rendition)\b/.test(raw);
    const hasInteractiveOrJs = /\/(?:AcroForm|JavaScript|JS|AA)\b/.test(raw);

    const docSettingsOk = hasDisplayDocTitle && hasTitle;
    const docSettingsWarn = hasDisplayDocTitle && !hasTitle;

    const altPass = (hasFigureTag && hasAltDescription) || (!isTagged && hasAltDescription);
    const altFail = hasFigureTag && !hasAltDescription;

    // 1. PDF/UA Checkpoints
    const pdfUaPass = isTagged && hasLang && hasTitle && missingToUnicode === 0 && !altFail && !syntaxFailed && docSettingsOk;
    const pdfUa = {
        status: pdfUaPass ? 'pass' : 'fail',
        banner: pdfUaPass
            ? 'Core PDF/UA checks verified in browser passed.'
            : 'One or more PDF/UA checks failed or are missing.',
        items: withUrls('pdfUa', [
            {
                name: 'PDF Syntax (ISO 32000-1)',
                pass: syntaxPassed ? 1 : '-',
                warn: (!syntaxFailed && !hasStartXref) ? 1 : '-',
                fail: syntaxFailed ? 1 : '-'
            },
            {
                name: 'Parents of structure elements',
                pass: isTagged && missingParentCount === 0 ? 1 : '-',
                warn: '-',
                fail: isTagged && missingParentCount > 0 ? 1 : '-'
            },
            {
                name: 'Logical structure syntax',
                pass: isTagged && hasRoleMap ? 1 : '-',
                warn: isTagged && !hasRoleMap ? 1 : '-',
                fail: '-'
            },
            {
                name: 'Structural parent tree',
                pass: isTagged && hasParentTree ? 1 : '-',
                warn: isTagged && hasStructParentRef && !hasParentTree ? 1 : '-',
                fail: '-'
            },
            {
                name: 'Fonts',
                pass: fontCount > 0 && missingToUnicode === 0 ? 1 : '-',
                warn: '-',
                fail: missingToUnicode ? 1 : '-'
            },
            {
                name: 'Content',
                pass: isTagged && hasSearchableText ? 1 : '-',
                warn: '-',
                fail: isTagged && !hasSearchableText ? 1 : '-'
            },
            { name: 'Embedded Files', pass: hasEmbeddedFiles ? 1 : '-', warn: '-', fail: '-' },
            { name: 'Natural language', pass: hasLang ? 1 : '-', warn: '-', fail: hasLang ? '-' : 1 },
            { name: 'Structure Elements', pass: isTagged && doc.tagCount > 0 ? 1 : '-', warn: '-', fail: '-' },
            { name: 'Structure tree', pass: isTagged ? 1 : '-', warn: '-', fail: '-' },
            { name: 'Role mapping', pass: isTagged && hasRoleMap ? 1 : '-', warn: '-', fail: '-' },
            { name: 'Alternative Descriptions', pass: altPass ? 1 : '-', warn: '-', fail: altFail ? 1 : '-' },
            { name: 'Metadata', pass: hasMetadataStream ? 1 : '-', warn: '-', fail: hasMetadataStream ? '-' : 1 },
            { name: 'Document settings', pass: docSettingsOk ? 1 : '-', warn: docSettingsWarn ? 1 : '-', fail: !hasDisplayDocTitle ? 1 : '-' }
        ])
    };

    // 2. WCAG Checkpoints (no numbering prefixes, 1.4 Distinguishable removed)
    const wcagPass = isTagged && hasLang && hasTitle && hasSearchableText && !altFail;
    const wcag = {
        status: wcagPass ? 'pass' : 'fail',
        banner: wcagPass
            ? 'Core WCAG checks verified in browser passed.'
            : 'One or more WCAG checks failed or are missing.',
        items: withUrls('wcag', [
            { name: 'Text Alternatives', pass: altPass ? 1 : '-', warn: '-', fail: altFail ? 1 : '-' },
            { name: 'Time-based Media', pass: '-', warn: hasRichMedia ? 1 : '-', fail: '-' },
            { name: 'Adaptable', pass: isTagged ? 1 : '-', warn: '-', fail: isTagged ? '-' : 1 },
            { name: 'Keyboard Accessible', pass: '-', warn: '-', fail: '-' },
            { name: 'Enough Time', pass: '-', warn: '-', fail: '-' },
            { name: 'Seizures and Physical Reactions', pass: '-', warn: '-', fail: '-' },
            { name: 'Navigable', pass: hasTitle ? 1 : '-', warn: (hasTitle && outlineCount === 0) ? 1 : '-', fail: hasTitle ? '-' : 1 },
            { name: 'Input Modalities', pass: '-', warn: '-', fail: '-' },
            { name: 'Readable', pass: hasLang ? 1 : '-', warn: '-', fail: hasLang ? '-' : 1 },
            { name: 'Predictable', pass: '-', warn: hasInteractiveOrJs ? 1 : '-', fail: '-' },
            { name: 'Input Assistance', pass: '-', warn: hasInteractiveOrJs ? 1 : '-', fail: '-' },
            { name: 'Compatible', pass: isTagged && hasRoleMap ? 1 : '-', warn: '-', fail: '-' }
        ])
    };

    // 3. Quality Checkpoints (no links)
    const qualityHasWarn = !hasTitle || altFail || (isTagged && !hasHeadings) || (isTagged && (whitespaceOnlyCount > 0 || outOfBoundsCount > 0));
    const quality = {
        status: qualityHasWarn ? 'warn' : 'pass',
        banner: qualityHasWarn
            ? 'This document has potential quality issues.'
            : 'No quality issues detected in browser checks.',
        items: [
            { name: 'Validity of document title', pass: hasTitle ? 1 : '-', warn: '-', fail: hasTitle ? '-' : 1 },
            { name: 'Artifacted content on page body', pass: hasArtifacts ? 1 : '-', warn: '-', fail: '-' },
            { name: 'Tagged text consists of only whitespace', pass: '-', warn: whitespaceOnlyCount > 0 ? 1 : '-', fail: '-' },
            { name: 'Tagged content exists outside of the page boundaries', pass: '-', warn: (isTagged && outOfBoundsCount > 0) ? 1 : '-', fail: '-' },
            { name: 'Presence of headings', pass: isTagged && hasHeadings ? 1 : '-', warn: isTagged && !hasHeadings ? 1 : '-', fail: '-' },
            { name: 'Presence of bookmarks (document outline)', pass: outlineCount > 0 ? 1 : '-', warn: '-', fail: '-' },
            { name: '"TOCI" elements contain "Link" elements', pass: isTagged && hasToci && hasLink ? 1 : '-', warn: '-', fail: '-' },
            { name: '"TOCI" elements are correctly linked to headings', pass: '-', warn: '-', fail: '-' },
            { name: 'Validity of alternative texts', pass: altPass ? 1 : '-', warn: '-', fail: altFail ? 1 : '-' },
            { name: 'Alternative text on text elements', pass: '-', warn: '-', fail: '-' },
            { name: 'Completeness of "Link" elements', pass: isTagged && hasLink ? 1 : '-', warn: '-', fail: '-' },
            { name: 'Formal correctness of "LI" elements', pass: isTagged && hasLi && hasLbl ? 1 : '-', warn: '-', fail: '-' },
            { name: 'Completeness of "Table" elements', pass: isTagged && hasTable ? 1 : '-', warn: '-', fail: '-' },
            { name: '"Note" elements are referenced', pass: '-', warn: '-', fail: '-' },
            { name: '"Note" elements contain "Lbl" elements', pass: isTagged && hasNote && hasLbl ? 1 : '-', warn: '-', fail: '-' },
            { name: '"P" elements contain "Note" elements', pass: '-', warn: '-', fail: '-' }
        ]
    };

    // 4. AI Checkpoints (no links)
    const aiMissingStructure = !isTagged && hasSearchableText;
    const ai = {
        status: aiMissingStructure ? 'fail' : 'pass',
        banner: aiMissingStructure
            ? 'Text is present without a structure tree.'
            : 'No structural issues detected in browser checks.',
        items: [
            { name: 'Classification of the elements', pass: '-', warn: '-', fail: '-' },
            { name: 'Unrecognized structural elements', pass: '-', warn: '-', fail: '-' },
            { name: 'Missing structural elements', pass: isTagged ? 1 : '-', warn: '-', fail: aiMissingStructure ? 1 : '-' }
        ]
    };

    return { pdfUa, wcag, quality, ai };
}

// --- RENDER SUMMARY PANE ---
function buildSummaryPane(d) {
    const p = d.adobeProps;

    const geoStandards = [];
    if (d.hasVp) geoStandards.push('OGC/ISO /VP');
    if (d.hasLgi) geoStandards.push('TerraGo /LGIDict');
    if (d.geoTiffDetected) geoStandards.push('Embedded GeoTIFF');
    if (d.hasPtData) geoStandards.push('Autodesk /PtData');

    const geoCoords = d.vpChain?.parsed_coordinates || null;
    const crsLabel = geoCoords?.crs_label ? escapeHtml(geoCoords.crs_label) : 'None';
    const wktSummary = geoCoords?.spatial_reference_wkt ? escapeHtml(geoCoords.spatial_reference_wkt) : 'None';
    const pairCount = geoCoords?.coordinate_pair_count || 0;
    const gptsSummary = pairCount > 0 ? `${pairCount} Coordinate Pair${pairCount === 1 ? '' : 's'}` : 'None';
    const unitsSummary = geoCoords?.display_units ? escapeHtml(geoCoords.display_units) : null;

    let fontsHtml = '';
    if (d.fonts.length > 0) {
        d.fonts.forEach(f => {
            fontsHtml += `
                <div class="font-tree-node">
                    <div class="font-name">${f.fullName}</div>
                    <div class="font-meta">Type: ${f.type} | Encoding: ${f.encoding}</div>
                </div>
            `;
        });
    } else {
        fontsHtml = `<p style="color:var(--text-muted);font-size:0.75rem;margin:0;">No embedded vector fonts detected (Scanned bitmap).</p>`;
    }

    const altKeyLabel = p.altMatches.length > 1 ? `Alt Text (${p.altMatches.length})` : 'Alt Text';
    const altListHtml = p.altMatches.length === 0
        ? 'None'
        : p.altMatches.length === 1
            ? escapeHtml(p.altMatches[0])
            : `<div style="display:flex;flex-direction:column;gap:4px;">${
                p.altMatches.map((alt, idx) => `
                    <div style="background:rgba(0,0,0,0.15);border:1px solid rgba(255,255,255,0.06);border-radius:4px;padding:4px 8px;font-weight:600;font-size:0.76rem;">
                        <span style="color:#38bdf8;font-weight:800;margin-right:6px;">#${idx + 1}</span>${escapeHtml(alt)}
                    </div>
                `).join('')
            }</div>`;

    let summaryHtml = `
        <div class="summary-card">
            <div class="summary-card-title">
                <span>Description</span>
            </div>
            <div class="prop-grid">
                <span class="prop-key">File</span>
                <span class="prop-val">${escapeHtml(p.fileName)}</span>

                <span class="prop-key">Title</span>
                <span class="prop-val">${escapeHtml(p.title)}</span>

                <span class="prop-key">Author</span>
                <span class="prop-val">${escapeHtml(p.author)}</span>

                <span class="prop-key">Subject</span>
                <span class="prop-val">${escapeHtml(p.subject)}</span>

                <span class="prop-key">${altKeyLabel}</span>
                <span class="prop-val">${altListHtml}</span>

                <span class="prop-key">Keywords</span>
                <span class="prop-val">${escapeHtml(p.keywords)}</span>
            </div>
        </div>

        <!-- ACCESSIBILITY -->
        <div class="summary-card" style="border-left: 3px solid ${d.pac.pdfUa.status === 'pass' ? 'var(--badge-green-txt)' : (d.pac.pdfUa.status === 'warn' ? 'var(--badge-amber-txt)' : 'var(--badge-red-txt)')};">
            <div class="summary-card-title">
                <span>Accessibility</span>
            </div>

            <!-- Category Tab Bar -->
            <div class="pac-category-bar">
                <button type="button" class="pac-cat-btn ${activePacCategory === 'pdfUa' ? 'active' : ''}" data-pac-cat="pdfUa">
                    <span style="color:${d.pac.pdfUa.status === 'pass' ? '#4ade80' : '#ff6467'}">${d.pac.pdfUa.status === 'pass' ? '✓' : '✕'}</span> PDF/UA
                </button>
                <button type="button" class="pac-cat-btn ${activePacCategory === 'wcag' ? 'active' : ''}" data-pac-cat="wcag">
                    <span style="color:${d.pac.wcag.status === 'pass' ? '#4ade80' : '#ff6467'}">${d.pac.wcag.status === 'pass' ? '✓' : '✕'}</span> WCAG
                </button>
                <button type="button" class="pac-cat-btn ${activePacCategory === 'quality' ? 'active' : ''}" data-pac-cat="quality">
                    <span style="color:${d.pac.quality.status === 'pass' ? '#4ade80' : '#fde047'}">${d.pac.quality.status === 'pass' ? '✓' : '▲'}</span> Quality
                </button>
                <button type="button" class="pac-cat-btn ${activePacCategory === 'ai' ? 'active' : ''}" data-pac-cat="ai">
                    <span style="color:${d.pac.ai.status === 'pass' ? '#4ade80' : '#ff6467'}">${d.pac.ai.status === 'pass' ? '✓' : '✕'}</span> AI
                </button>
            </div>

            <div id="pacCategoryContainer">
                ${renderPacCategoryHtml(activePacCategory)}
            </div>
        </div>

        <!-- GEOSPATIAL SUMMARY -->
        <div class="summary-card" style="border-left: 3px solid ${d.isGeoreferenced ? 'var(--badge-green-txt)' : 'var(--badge-gray-txt)'};">
            <div class="summary-card-title">
                <span>Georeference Status</span>
                <span class="badge ${d.isGeoreferenced ? 'badge-green' : 'badge-gray'}">${d.isGeoreferenced ? 'Enabled' : 'Not Detected'}</span>
            </div>
            <div class="prop-grid">
                <span class="prop-key">Detected Standards</span>
                <span class="prop-val">${geoStandards.length ? geoStandards.join(', ') : 'None'}</span>

                <span class="prop-key">Coordinate System</span>
                <span class="prop-val">${crsLabel}</span>

                <span class="prop-key">Spatial Reference</span>
                <span class="prop-val" style="color: #38bdf8; font-family: monospace; font-size: 0.74rem; overflow-wrap: anywhere; word-break: break-word;">${wktSummary}</span>

                <span class="prop-key">Ground Points (GPTS)</span>
                <span class="prop-val">${gptsSummary}</span>

                ${unitsSummary ? `
                <span class="prop-key">Display Units (PDU)</span>
                <span class="prop-val">${unitsSummary}</span>
                ` : ''}
            </div>
        </div>

        <!-- FONTS TAB -->
        <div class="summary-card">
            <div class="summary-card-title">
                <span>Fonts Used in this Document</span>
                <span style="font-size:0.68rem;color:var(--text-muted);">${d.fonts.length} Font(s)</span>
            </div>
            ${fontsHtml}
        </div>

        <div class="summary-card">
            <div class="summary-card-title">
                <span>Specifications</span>
            </div>
            <div class="prop-grid">
                <span class="prop-key">Application</span>
                <span class="prop-val">${escapeHtml(p.application)}</span>

                <span class="prop-key">PDF Producer</span>
                <span class="prop-val">${escapeHtml(p.producer)}</span>

                <span class="prop-key">Created</span>
                <span class="prop-val">${escapeHtml(p.created)}</span>

                <span class="prop-key">Modified</span>
                <span class="prop-val">${escapeHtml(p.modified)}</span>

                <span class="prop-key">PDF Version</span>
                <span class="prop-val">${escapeHtml(p.pdfVersionStr)}</span>

                <span class="prop-key">File Size</span>
                <span class="prop-val">${escapeHtml(p.fileSizeStr)}</span>

                <span class="prop-key">Page Size</span>
                <span class="prop-val">${escapeHtml(p.pageSizeStr)}</span>

                <span class="prop-key">Number of Pages</span>
                <span class="prop-val">${p.pageCount}</span>

                <span class="prop-key">Tagged PDF</span>
                <span class="prop-val">
                    ${p.isTagged ? `<span>Yes (${Math.max(p.tagCount, 3)} Tags)</span> <span class="prop-val-sub">${escapeHtml(p.tagTypesList)}</span>` : '<span>No</span>'}
                </span>

                <span class="prop-key">Fast Web View</span>
                <span class="prop-val">${p.isLinearized ? '<span>Yes (Linearized)</span>' : '<span>No</span>'}</span>

                <span class="prop-key">Copyright Tags</span>
                <span class="prop-val">${escapeHtml(p.copyright)}</span>
            </div>
        </div>
    `;

    summaryPane.innerHTML = summaryHtml;
}

function switchPacCat(catKey, targetBtn) {
    activePacCategory = catKey;
    document.querySelectorAll('.pac-cat-btn').forEach(btn => btn.classList.remove('active'));
    if (targetBtn) {
        targetBtn.classList.add('active');
    }
    const container = document.getElementById('pacCategoryContainer');
    if (container) container.innerHTML = renderPacCategoryHtml(catKey);
}

function renderPacCategoryHtml(catKey) {
    if (!pacAuditResults) return '';
    const normalizedKey = catKey === 'ua' ? 'pdfUa' : catKey;
    const cat = pacAuditResults[normalizedKey];
    if (!cat) return '';

    let rows = '';
    cat.items.forEach(it => {
        let statusCell = '<span style="color:var(--text-muted);font-weight:700;">⊘ N/A</span>';
        if (it.fail !== '-') {
            statusCell = '<span style="color:#ff6467;font-weight:800;">✕ Fail</span>';
        } else if (it.warn !== '-') {
            statusCell = '<span style="color:#fde047;font-weight:800;">▲ Warn</span>';
        } else if (it.pass !== '-') {
            statusCell = '<span style="color:#4ade80;font-weight:800;">✓ Pass</span>';
        }

        const labelHtml = it.url
            ? `<a href="${escapeHtml(it.url)}" target="_blank" rel="noopener noreferrer" style="color:var(--text-slate);text-decoration:none;">${escapeHtml(it.name)}</a>`
            : `<span style="color:var(--text-slate);text-decoration:none;">${escapeHtml(it.name)}</span>`;

        rows += `
            <tr>
                <td>${labelHtml}</td>
                <td style="text-align:right;white-space:nowrap;">${statusCell}</td>
            </tr>
        `;
    });

    return `
        <div class="pac-status-banner">${cat.banner}</div>
        <table class="pac-table">
            <thead>
                <tr>
                    <th>Checkpoint</th>
                    <th style="text-align:right;width:80px;">Status</th>
                </tr>
            </thead>
            <tbody>${rows}</tbody>
        </table>
    `;
}

// --- BUILD UNIFIED SINGLE CONTINUOUS RAW STREAM ---
function buildUnifiedRawStream(d) {
    const stream = (d.originalPdfText || d.rawPdfText || '').replace(/\0/g, ' ');

    completeRawStreamText = stream;
    rawPane.innerHTML = highlightPdfSyntax(stream);
}

// --- SAFE PDF HIGHLIGHTER (No Regex HTML Inversion) ---
function highlightPdfSyntax(text) {
    const escapeChunk = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

    const highlightStructure = (chunk) => escapeChunk(chunk)
        .replace(/^(={10,})$/gm, '<span class="pdf-section-title">$1</span>')
        .replace(/^(\d+\.\s+[^\n]+)$/gm, '<span class="pdf-section-title">$1</span>')
        .replace(/(\d+\s+\d+\s+obj)/g, '<span class="pdf-obj-header">$1</span>')
        .replace(/\b(endobj|stream|endstream)\b/g, '<span class="pdf-keyword">$1</span>')
        .replace(/(&lt;&lt;|&gt;&gt;)/g, '<span class="pdf-dict-delim">$1</span>')
        .replace(/\/[A-Za-z0-9_\-]+/g, (match) => {
            if (match.toLowerCase() === '/span' || match.toLowerCase() === '/div') return match;
            return `<span class="pdf-tag-key">${match}</span>`;
        })
        .replace(/(\([^)]*\))/g, '<span class="pdf-str-val">$1</span>')
        .replace(/(\[x:[\d\.\-]+,\s*y:[\d\.\-]+,\s*w:[\d\.\-]+\])/g, '<span class="pdf-ocr-box">$1</span>');

    const streamBlockRegex = /(>>\s*)(stream)((?:\r\n|\n|\r)[\s\S]*?)(endstream)(?=$|[\s[\]()<>{}\/%])/g;
    let result = '';
    let lastIndex = 0;
    let match;

    while ((match = streamBlockRegex.exec(text)) !== null) {
        result += highlightStructure(text.slice(lastIndex, match.index));
        result += highlightStructure(match[1])
            + `<span class="pdf-keyword">${match[2]}</span>`
            + escapeChunk(match[3])
            + `<span class="pdf-keyword">${match[4]}</span>`;
        lastIndex = match.index + match[0].length;
    }

    result += highlightStructure(text.slice(lastIndex));
    return result;
}

// --- PARSE PDF DATE STRING ---
function formatPdfDate(dateStr) {
    if (!dateStr) return 'None';
    let clean = dateStr.replace(/^D:/, '').replace(/'/g, '');
    let m = clean.match(/^(\d{4})(\d{2})(\d{2})(\d{2})?(\d{2})?(\d{2})?/);
    if (!m) return dateStr;
    let yr = m[1], mo = parseInt(m[2], 10), dy = parseInt(m[3], 10);
    let hr = m[4] ? parseInt(m[4], 10) : 0;
    let min = m[5] ? m[5] : '00';
    let sec = m[6] ? m[6] : '00';
    let ampm = hr >= 12 ? 'PM' : 'AM';
    let hr12 = hr % 12 || 12;
    return `${mo}/${dy}/${yr} ${hr12}:${min}:${sec} ${ampm}`;
}

function extractAllContentStreams(rawPdfText) {
    const streamRegex = /(\d+)\s+(\d+)\s+obj[\s\S]*?stream[\r\n]+([\s\S]*?)[\r\n]+endstream/g;
    let match;
    let streamList = [];
    while ((match = streamRegex.exec(rawPdfText)) !== null) {
        streamList.push({
            object_id: `${match[1]} ${match[2]} obj`,
            length: match[3].length,
            payload: match[3].length > 600 ? match[3].substring(0, 600) + '... [truncated]' : match[3]
        });
    }
    return streamList;
}

function extractFormXObjects(rawPdfText) {
    const xobjRegex = /(\d+)\s+(\d+)\s+obj[\s\S]*?\/Subtype\s*\/Form[\s\S]*?<<([\s\S]*?)>>[\s\S]*?stream[\r\n]+([\s\S]*?)[\r\n]+endstream/g;
    let match;
    let formList = [];
    while ((match = xobjRegex.exec(rawPdfText)) !== null) {
        formList.push({
            object_id: `${match[1]} ${match[2]} obj`,
            dict: match[3],
            payload: match[4].length > 600 ? match[4].substring(0, 600) + '... [truncated]' : match[4]
        });
    }
    return formList;
}

async function extractCompactOcr(pdf) {
    const pages = [];
    let totalTokens = 0;

    for (let p = 1; p <= pdf.numPages; p++) {
        const page = await pdf.getPage(p);
        const textContent = await page.getTextContent();
        const items = textContent.items;
        totalTokens += items.length;

        const lineBuckets = [];
        items.forEach(item => {
            const text = (item.str || '').trim();
            if (!text) return;

            const x = Number(item.transform[4].toFixed(1));
            const y = Number(item.transform[5].toFixed(1));
            const w = Number((item.width || 0).toFixed(1));
            const h = Number((item.height || 0).toFixed(1));

            let bucket = lineBuckets.find(b => Math.abs(b.y - y) <= 3.0);
            if (!bucket) {
                bucket = { y, items: [] };
                lineBuckets.push(bucket);
            }
            bucket.items.push({ text, x, y, w, h });
        });

        lineBuckets.sort((a, b) => b.y - a.y);

        const consolidatedLines = lineBuckets.map(bucket => {
            bucket.items.sort((a, b) => a.x - b.x);
            const lineText = bucket.items.map(i => i.text).join(' ');
            const minX = Math.min(...bucket.items.map(i => i.x));
            const maxX = Math.max(...bucket.items.map(i => i.x + i.w));
            const maxH = Math.max(...bucket.items.map(i => i.h));

            return {
                y: bucket.y,
                bbox: [minX, bucket.y, Number((maxX - minX).toFixed(1)), maxH],
                text: lineText,
                tokenCount: bucket.items.length
            };
        });

        pages.push({
            pageNumber: p,
            tokenCount: items.length,
            lines: consolidatedLines
        });
    }

    return {
        totalTokens,
        hasSearchableText: totalTokens > 0,
        pages
    };
}

async function extractPageGeometries(pdf, rawPdfText) {
    const list = [];
    for (let i = 1; i <= pdf.numPages; i++) {
        const page = await pdf.getPage(i);
        list.push({
            page: i,
            rotation: page.rotate || 0,
            userUnit: page.userUnit || 1.0,
            mediaBox: page.view,
            cropBox: extractRegexValue(rawPdfText, /\/CropBox\s*\[([^\]]+)\]/),
            trimBox: extractRegexValue(rawPdfText, /\/TrimBox\s*\[([^\]]+)\]/)
        });
    }
    return list;
}

// --- DECOMPRESS PDF 1.5+ /ObjStm STREAMS USING NATIVE BROWSER DEFLATE ---
async function expandCompressedObjectStreams(uint8Array, rawPdfText) {
    if (typeof DecompressionStream === 'undefined') return '';

    const typeRegex = /\/Type\s*\/ObjStm(?=$|[\s[\]()<>{}\/%])/g;
    const decoder = new TextDecoder('latin1');
    const reconstructed = [];
    const seenStreamStarts = new Set();
    let tm;

    while ((tm = typeRegex.exec(rawPdfText)) !== null) {
        const lookbackStart = Math.max(0, tm.index - 4096);
        const beforeSlice = rawPdfText.slice(lookbackStart, tm.index);
        const objHeaderRegex = /(?:^|[^0-9])(\d+)\s+(\d+)\s+obj\b/g;
        let lastHeader = null;
        let hm;
        while ((hm = objHeaderRegex.exec(beforeSlice)) !== null) {
            lastHeader = hm;
        }
        if (!lastHeader) continue;

        const objBodyStart = lookbackStart + lastHeader.index + lastHeader[0].length;
        if (rawPdfText.slice(objBodyStart, tm.index).includes('endobj')) continue;

        const aheadSlice = rawPdfText.slice(tm.index, Math.min(rawPdfText.length, tm.index + 4096));
        const streamMatch = />>\s*stream(?:\r\n|\n|\r)/.exec(aheadSlice);
        if (!streamMatch) continue;

        const dictEnd = tm.index + streamMatch.index + 2;
        const dict = rawPdfText.slice(objBodyStart, dictEnd);
        const streamStart = tm.index + streamMatch.index + streamMatch[0].length;

        if (seenStreamStarts.has(streamStart)) continue;
        seenStreamStarts.add(streamStart);

        if (/\/Predictor\s+(?:[2-9]|\d{2,})/.test(dict)) continue;

        const isFlate = /\/Filter\s*(?:\/FlateDecode|\[\s*\/FlateDecode\s*\])/.test(dict);
        if (/\/Filter(?=$|[\s[\]()<>{}\/%])/.test(dict) && !isFlate) continue;

        const nMatch = dict.match(/\/N\s+(\d+)/);
        const firstMatch = dict.match(/\/First\s+(\d+)/);
        if (!nMatch || !firstMatch) continue;

        const numObjs = parseInt(nMatch[1], 10);
        const firstOffset = parseInt(firstMatch[1], 10);
        let streamEnd = -1;

        const lenMatch = dict.match(/\/Length\s+(\d+)(?!\s+\d+\s+R)/);
        if (lenMatch) {
            const len = parseInt(lenMatch[1], 10);
            if (streamStart + len <= uint8Array.length) {
                const tailCheck = rawPdfText.slice(streamStart + len, streamStart + len + 24);
                if (/^\s*endstream\b/.test(tailCheck)) {
                    streamEnd = streamStart + len;
                }
            }
        }
        if (streamEnd === -1) {
            const endIdx = rawPdfText.indexOf('endstream', streamStart);
            if (endIdx === -1) continue;
            streamEnd = endIdx;
            if (uint8Array[streamEnd - 1] === 0x0A) streamEnd--;
            if (uint8Array[streamEnd - 1] === 0x0D) streamEnd--;
        }

        const rawBytes = uint8Array.subarray(streamStart, streamEnd);
        const decompressed = isFlate ? await inflatePdfBytes(rawBytes) : rawBytes;
        if (!decompressed) continue;

        const text = decoder.decode(decompressed);
        if (firstOffset > text.length) continue;

        const headerTokens = text.substring(0, firstOffset).trim().split(/\s+/).map(Number);
        const entries = [];
        for (let i = 0; i + 1 < headerTokens.length && entries.length < numObjs; i += 2) {
            if (!Number.isNaN(headerTokens[i]) && !Number.isNaN(headerTokens[i + 1])) {
                entries.push({ objNum: headerTokens[i], offset: firstOffset + headerTokens[i + 1] });
            }
        }

        for (let i = 0; i < entries.length; i++) {
            const start = entries[i].offset;
            const end = i + 1 < entries.length ? entries[i + 1].offset : text.length;
            if (start < 0 || start >= text.length) continue;
            const body = text.substring(start, end).trim();
            reconstructed.push(`${entries[i].objNum} 0 obj\n${body}\nendobj`);
        }
    }

    return reconstructed.join('\n');
}

async function inflatePdfBytes(rawBytes) {
    for (const mode of ['deflate', 'deflate-raw']) {
        const input = mode === 'deflate-raw' ? rawBytes.subarray(2) : rawBytes;
        if (!input || input.length === 0) continue;

        const chunks = [];
        try {
            const ds = new DecompressionStream(mode);
            const writer = ds.writable.getWriter();
            const reader = ds.readable.getReader();

            const writeDone = writer.write(input).then(() => writer.close()).catch(() => {});
            try {
                while (true) {
                    const { value, done } = await reader.read();
                    if (value) chunks.push(value);
                    if (done) break;
                }
            } catch (readErr) {
                if (chunks.length === 0) throw readErr;
            }
            await writeDone;
        } catch (e) {
            if (chunks.length === 0) continue;
        }

        if (chunks.length > 0) {
            const total = chunks.reduce((sum, c) => sum + c.length, 0);
            const out = new Uint8Array(total);
            let pos = 0;
            for (const c of chunks) {
                out.set(c, pos);
                pos += c.length;
            }
            return out;
        }
    }
    return null;
}

// --- RESOLVE ISO 32000 GEOSPATIAL CHAIN (/VP -> /Measure -> /GCS) ---
function resolveViewportChain(pdfText) {
    const chainSet = new Set();
    const recordObj = (rawObj) => {
        if (!rawObj) return;
        chainSet.add(rawObj.replace(/\r\n|\r|\n/g, ' ').replace(/\s+/g, ' ').trim());
    };

    const candidateMeasures = [];

    const vpRegex = /\/VP(?=$|[\s[\]()<>{}\/%])\s*/g;
    let vm;
    while ((vm = vpRegex.exec(pdfText)) !== null) {
        const vpBody = readPdfValueAt(pdfText, vm.index + vm[0].length, pdfText, recordObj);
        if (!vpBody) continue;

        const viewports = extractDictsAndRefs(vpBody, pdfText, recordObj);
        for (const vpDict of viewports) {
            if (!/\/Measure(?=$|[\s[\]()<>{}\/%])/.test(vpDict)) continue;
            recordObj(vpDict);
            const mVal = resolvePdfKey(vpDict, 'Measure', pdfText, recordObj);
            if (mVal) candidateMeasures.push(mVal);
        }
    }

    if (candidateMeasures.length === 0) {
        const geoMeasureRegex = /(?:^|[^0-9])(\d+\s+\d+\s+obj\b[\s\S]*?\/Subtype\s*\/GEO(?=$|[\s[\]()<>{}\/%])[\s\S]*?\bendobj\b)/g;
        let gm;
        while ((gm = geoMeasureRegex.exec(pdfText)) !== null) {
            recordObj(gm[1]);
            candidateMeasures.push(gm[1]);
        }
    }

    const geoMeasure = candidateMeasures.find(m =>
        /\/Subtype\s*\/GEO(?=$|[\s[\]()<>{}\/%])/.test(m) ||
        (/\/GCS(?=$|[\s[\]()<>{}\/%])/.test(m) && /\/GPTS(?=$|[\s[\]()<>{}\/%])/.test(m))
    );
    if (!geoMeasure) return null;

    const gcsText = resolvePdfKey(geoMeasure, 'GCS', pdfText, recordObj) || '';
    const dcsText = resolvePdfKey(geoMeasure, 'DCS', pdfText, recordObj) || '';
    const crsSource = gcsText || dcsText || geoMeasure;

    const wkt = resolvePdfStringKey(crsSource, 'WKT', pdfText, recordObj)
             || resolvePdfStringKey(geoMeasure, 'WKT', pdfText, recordObj);

    const epsgRaw = resolvePdfKey(crsSource, 'EPSG', pdfText, recordObj)
                 || resolvePdfKey(geoMeasure, 'EPSG', pdfText, recordObj);
    let epsg = epsgRaw && /^\d+$/.test(epsgRaw.trim()) ? epsgRaw.trim() : null;
    if (!epsg && wkt) {
        const authMatch = wkt.match(/(?:AUTHORITY|ID)\s*\[\s*"EPSG"\s*,\s*"?(\d+)"?\s*\]\s*\]\s*$/i);
        if (authMatch) epsg = authMatch[1];
    }

    const crsTypeMatch = crsSource.match(/\/Type\s*\/(PROJCS|GEOGCS)(?=$|[\s[\]()<>{}\/%])/);
    const crsType = crsTypeMatch ? crsTypeMatch[1] : null;
    const wktNameMatch = wkt
        ? wkt.match(/(?:PROJCRS|PROJCS|GEOGCRS|GEOGCS|COMPOUNDCRS|COMPD_CS|GEOCCS)\s*\[\s*"([^"]+)"/i)
        : null;
    const wktName = wktNameMatch ? wktNameMatch[1] : null;

    let crsLabel = wktName || (crsType === 'PROJCS' ? 'Projected CRS' : (crsType === 'GEOGCS' ? 'Geographic CRS' : null));
    if (epsg) crsLabel = crsLabel ? `${crsLabel} (EPSG:${epsg})` : `EPSG:${epsg}`;

    const gptsRaw = resolvePdfKey(geoMeasure, 'GPTS', pdfText, recordObj);
    const gptsNums = parsePdfNumberArray(gptsRaw);

    const pduRaw = resolvePdfKey(geoMeasure, 'PDU', pdfText, recordObj);
    let displayUnits = null;
    if (pduRaw) {
        const units = Array.from(pduRaw.matchAll(/\/([A-Za-z0-9_]+)/g), m => m[1]);
        if (units.length) displayUnits = units.join(' / ');
    }

    return {
        resolved_object_chain: Array.from(chainSet),
        parsed_coordinates: {
            crs_label: crsLabel || 'Defined in WKT',
            epsg,
            ground_points_GPTS: gptsNums,
            coordinate_pair_count: gptsNums ? Math.floor(gptsNums.length / 2) : 0,
            display_units: displayUnits,
            spatial_reference_wkt: wkt || (epsg ? `EPSG:${epsg}` : null)
        }
    };
}

// --- RESOLVE TERRAGO GEOPDF (/LGIDict -> /Projection) ---
function resolveLgiChain(pdfText) {
    const lgiRegex = /\/LGIDict(?=$|[\s[\]()<>{}\/%])\s*/g;
    let lm;

    while ((lm = lgiRegex.exec(pdfText)) !== null) {
        const chainSet = new Set();
        const recordObj = (rawObj) => {
            if (!rawObj) return;
            chainSet.add(rawObj.replace(/\r\n|\r|\n/g, ' ').replace(/\s+/g, ' ').trim());
        };

        const rawVal = readPdfValueAt(pdfText, lm.index + lm[0].length, pdfText, recordObj);
        if (!rawVal) continue;

        const dicts = extractDictsAndRefs(rawVal, pdfText, recordObj);
        const lgiDict = dicts.find(d => /\/Projection\b|\/Registration\b|\/CTM\b/.test(d));
        if (!lgiDict) continue;
        recordObj(lgiDict);

        const projDict = resolvePdfKey(lgiDict, 'Projection', pdfText, recordObj) || lgiDict;
        const desc = resolvePdfStringKey(projDict, 'Description', pdfText, recordObj);
        const projType = resolvePdfStringKey(projDict, 'ProjectionType', pdfText, recordObj);

        const datumVal = resolvePdfKey(projDict, 'Datum', pdfText, recordObj);
        const datumStr = datumVal
            ? (resolvePdfStringKey(datumVal, 'Description', pdfText, recordObj) || readPlainStringOrName(datumVal))
            : null;

        const regVal = resolvePdfKey(lgiDict, 'Registration', pdfText, recordObj);
        const pairMatches = regVal ? regVal.match(/\[[^\][]+\]/g) : null;

        const summaryParts = [
            desc,
            projType ? `ProjectionType: ${projType}` : null,
            datumStr ? `Datum: ${datumStr}` : null
        ].filter(Boolean);

        return {
            resolved_object_chain: Array.from(chainSet),
            parsed_coordinates: {
                crs_label: desc || (projType ? `TerraGo (${projType})` : 'TerraGo LGIDict'),
                epsg: null,
                ground_points_GPTS: pairMatches || null,
                coordinate_pair_count: pairMatches ? pairMatches.length : 0,
                display_units: resolvePdfStringKey(projDict, 'Units', pdfText, recordObj),
                spatial_reference_wkt: summaryParts.length ? summaryParts.join(' | ') : 'TerraGo LGIDict Projection'
            }
        };
    }

    return null;
}

// --- BOUNDARY-SAFE PDF OBJECT & TOKEN HELPERS ---
function resolveObjectByRef(pdfText, objNum, genNum = '0') {
    const regex = new RegExp(`(?:^|[^0-9])(${objNum}\\s+${genNum}\\s+obj\\b[\\s\\S]*?\\bendobj\\b)`, 'g');
    let match;
    let lastFound = null;
    while ((match = regex.exec(pdfText)) !== null) {
        lastFound = match[1];
    }
    return lastFound;
}

function stripObjWrapper(objText) {
    return objText
        .replace(/^\d+\s+\d+\s+obj\b\s*/, '')
        .replace(/\s*\bendobj\s*$/, '')
        .trim();
}

function resolvePdfKey(containerText, key, pdfText, recordObj) {
    if (!containerText) return null;
    const regex = new RegExp(`\\/${key}(?=$|[\\s[\\]()<>{}\\/%])\\s*`);
    const m = regex.exec(containerText);
    if (!m) return null;
    return readPdfValueAt(containerText, m.index + m[0].length, pdfText, recordObj);
}

function resolvePdfStringKey(containerText, key, pdfText, recordObj) {
    const raw = resolvePdfKey(containerText, key, pdfText, recordObj);
    return readPlainStringOrName(raw);
}

function readPlainStringOrName(raw) {
    if (!raw) return null;
    const trimmed = raw.trim();
    if (trimmed.startsWith('(')) return readBalancedPdfLiteral(trimmed, 0);
    if (trimmed.startsWith('<') && !trimmed.startsWith('<<')) return decodePdfHexString(trimmed);
    if (trimmed.startsWith('<<')) return null;
    return trimmed.startsWith('/') ? trimmed.slice(1) : trimmed;
}

function readPdfValueAt(str, idx, pdfText, recordObj) {
    while (idx < str.length && /\s/.test(str[idx])) idx++;
    if (idx >= str.length) return null;

    const refMatch = str.slice(idx, idx + 40).match(/^(\d+)\s+(\d+)\s+R(?=$|[\s[\]()<>{}\/%])/);
    if (refMatch) {
        const resolved = resolveObjectByRef(pdfText, refMatch[1], refMatch[2]);
        if (!resolved) return null;
        if (recordObj) recordObj(resolved);
        return stripObjWrapper(resolved);
    }

    if (str[idx] === '(') {
        const end = findBalancedParenEnd(str, idx);
        return end !== -1 ? str.slice(idx, end + 1) : null;
    }
    if (str.startsWith('<<', idx)) {
        return readBalancedBlock(str, idx, '<<', '>>');
    }
    if (str[idx] === '<') {
        const end = str.indexOf('>', idx);
        return end !== -1 ? str.slice(idx, end + 1) : null;
    }
    if (str[idx] === '[') {
        return readBalancedBlock(str, idx, '[', ']');
    }

    const tok = str.slice(idx, idx + 120).match(/^\/[^\s[\]()<>{}\/%]+|^[^\s[\]()<>{}\/%]+/);
    return tok ? tok[0].trim() : null;
}

function extractDictsAndRefs(valText, pdfText, recordObj) {
    const results = [];
    if (!valText) return results;

    if (valText.startsWith('<<')) {
        results.push(valText);
        return results;
    }

    let i = 0;
    while (i < valText.length) {
        if (valText[i] === '(') {
            const end = findBalancedParenEnd(valText, i);
            i = end !== -1 ? end + 1 : i + 1;
            continue;
        }
        if (valText.startsWith('<<', i)) {
            const dict = readBalancedBlock(valText, i, '<<', '>>');
            if (dict) {
                results.push(dict);
                i += dict.length;
                continue;
            }
        }
        const refMatch = valText.slice(i, i + 32).match(/^(\d+)\s+(\d+)\s+R(?=$|[\s[\]()<>{}\/%])/);
        if (refMatch && (i === 0 || /[\s[\]]/.test(valText[i - 1]))) {
            const resolved = resolveObjectByRef(pdfText, refMatch[1], refMatch[2]);
            if (resolved) {
                if (recordObj) recordObj(resolved);
                results.push(stripObjWrapper(resolved));
            }
            i += refMatch[0].length;
            continue;
        }
        i++;
    }
    return results;
}

function findBalancedParenEnd(str, startIdx) {
    let depth = 0;
    for (let i = startIdx; i < str.length; i++) {
        if (str[i] === '\\') {
            i++;
            continue;
        }
        if (str[i] === '(') depth++;
        else if (str[i] === ')') {
            depth--;
            if (depth === 0) return i;
        }
    }
    return -1;
}

function readBalancedPdfLiteral(str, startIdx) {
    let out = '';
    let depth = 0;
    for (let i = startIdx; i < str.length; i++) {
        const ch = str[i];
        if (ch === '\\') {
            const next = str[i + 1];
            if (next === '\r' && str[i + 2] === '\n') { i += 2; continue; }
            if (next === '\r' || next === '\n') { i += 1; continue; }
            if (next === 'n') { out += '\n'; i++; continue; }
            if (next === 'r') { out += '\r'; i++; continue; }
            if (next === 't') { out += '\t'; i++; continue; }
            if (/[0-7]/.test(next)) {
                const oct = str.slice(i + 1, i + 4).match(/^[0-7]{1,3}/)[0];
                out += String.fromCharCode(parseInt(oct, 8));
                i += oct.length;
                continue;
            }
            if (next !== undefined) { out += next; i++; continue; }
        }
        if (ch === '(') {
            if (depth > 0) out += '(';
            depth++;
        } else if (ch === ')') {
            depth--;
            if (depth === 0) return out.trim();
            out += ')';
        } else if (depth > 0) {
            out += ch;
        }
    }
    return out.trim();
}

function readBalancedBlock(str, startIdx, openTok, closeTok) {
    let depth = 0;
    let i = startIdx;
    while (i < str.length) {
        if (str[i] === '(') {
            const pEnd = findBalancedParenEnd(str, i);
            i = pEnd !== -1 ? pEnd + 1 : i + 1;
            continue;
        }
        if (str.startsWith(openTok, i)) {
            depth++;
            i += openTok.length;
            continue;
        }
        if (str.startsWith(closeTok, i)) {
            depth--;
            i += closeTok.length;
            if (depth === 0) return str.slice(startIdx, i);
            continue;
        }
        i++;
    }
    return null;
}

function decodePdfHexString(hexToken) {
    const clean = hexToken.replace(/^<|>$/g, '').replace(/\s+/g, '');
    const bytes = [];
    for (let i = 0; i < clean.length; i += 2) {
        const pair = clean.slice(i, i + 2).padEnd(2, '0');
        bytes.push(parseInt(pair, 16));
    }
    if (bytes[0] === 0xFE && bytes[1] === 0xFF) {
        let u16 = '';
        for (let i = 2; i + 1 < bytes.length; i += 2) {
            u16 += String.fromCharCode((bytes[i] << 8) | bytes[i + 1]);
        }
        return u16.trim();
    }
    return String.fromCharCode(...bytes).trim();
}

function decodePdfTextString(raw) {
    if (!raw) return null;
    const trimmed = raw.trim();
    if (trimmed.startsWith('<<')) return null;

    if (trimmed.startsWith('<')) {
        return decodePdfHexString(trimmed).replace(/\0/g, '').trim();
    }

    if (trimmed.startsWith('(')) {
        let bytesStr = '';
        let depth = 0;
        for (let i = 0; i < trimmed.length; i++) {
            const ch = trimmed[i];
            if (ch === '\\' && depth > 0) {
                const next = trimmed[i + 1];
                if (next === '\r' && trimmed[i + 2] === '\n') { i += 2; continue; }
                if (next === '\r' || next === '\n') { i += 1; continue; }
                if (next === 'n') { bytesStr += '\n'; i++; continue; }
                if (next === 'r') { bytesStr += '\r'; i++; continue; }
                if (next === 't') { bytesStr += '\t'; i++; continue; }
                if (next === 'b') { bytesStr += '\b'; i++; continue; }
                if (next === 'f') { bytesStr += '\f'; i++; continue; }
                if (/[0-7]/.test(next)) {
                    const oct = trimmed.slice(i + 1, i + 4).match(/^[0-7]{1,3}/)[0];
                    bytesStr += String.fromCharCode(parseInt(oct, 8));
                    i += oct.length;
                    continue;
                }
                if (next !== undefined) { bytesStr += next; i++; continue; }
            }
            if (ch === '(') {
                if (depth > 0) bytesStr += '(';
                depth++;
            } else if (ch === ')') {
                depth--;
                if (depth === 0) break;
                bytesStr += ')';
            } else if (depth > 0) {
                bytesStr += ch;
            }
        }

        if (bytesStr.length >= 2 && bytesStr.charCodeAt(0) === 0xFE && bytesStr.charCodeAt(1) === 0xFF) {
            let u16 = '';
            for (let i = 2; i + 1 < bytesStr.length; i += 2) {
                u16 += String.fromCharCode((bytesStr.charCodeAt(i) << 8) | bytesStr.charCodeAt(i + 1));
            }
            return u16.replace(/\0/g, '').trim();
        }

        return bytesStr.replace(/\0/g, '').trim();
    }

    return null;
}

function parsePdfNumberArray(arrText) {
    if (!arrText) return null;
    const inner = arrText.replace(/^\[|\]$/g, '').trim();
    if (!inner) return null;
    const nums = inner.split(/\s+/).map(Number).filter(n => !Number.isNaN(n));
    return nums.length > 0 ? nums : null;
}

// --- SCAN & PARSE EMBEDDED GEOTIFF TAGS (34735 / 34737 / 33922 / 33550) ---
function scanForGeoTiffTags(bytes) {
    for (let i = 0; i < bytes.length - 8; i++) {
        let isLittleEndian = false;
        if (bytes[i] === 0x49 && bytes[i + 1] === 0x49 && bytes[i + 2] === 0x2A && bytes[i + 3] === 0x00) isLittleEndian = true;
        else if (bytes[i] === 0x4D && bytes[i + 1] === 0x4D && bytes[i + 2] === 0x00 && bytes[i + 3] === 0x2A) isLittleEndian = false;
        else continue;

        const get16 = (off) => isLittleEndian
            ? (bytes[off] | (bytes[off + 1] << 8))
            : ((bytes[off] << 8) | bytes[off + 1]);
        const get32 = (off) => isLittleEndian
            ? ((bytes[off] | (bytes[off + 1] << 8) | (bytes[off + 2] << 16) | (bytes[off + 3] << 24)) >>> 0)
            : (((bytes[off] << 24) | (bytes[off + 1] << 16) | (bytes[off + 2] << 8) | bytes[off + 3]) >>> 0);

        const firstIfdOffset = get32(i + 4);
        if (firstIfdOffset <= 0 || (i + firstIfdOffset + 2) >= bytes.length) continue;
        const ifdStart = i + firstIfdOffset;
        const numEntries = get16(ifdStart);

        if (numEntries <= 0 || numEntries > 500) continue;

        let hasGeoTag = false;
        let geoKeyEntry = null;
        let geoAsciiText = null;
        let tiePointCount = 0;

        for (let j = 0; j < numEntries; j++) {
            const entryOffset = ifdStart + 2 + (j * 12);
            if (entryOffset + 12 > bytes.length) break;

            const tagID = get16(entryOffset);
            const fieldType = get16(entryOffset + 2);
            const count = get32(entryOffset + 4);
            const valOffset = get32(entryOffset + 8);

            if (tagID === 34735 || tagID === 33922 || tagID === 33550) {
                hasGeoTag = true;
            }
            if (tagID === 34735 && fieldType === 3 && count >= 4) {
                geoKeyEntry = { count, absOffset: i + valOffset };
            }
            if (tagID === 34737 && fieldType === 2 && count > 1 && (i + valOffset + count) <= bytes.length) {
                let s = '';
                for (let k = 0; k < count; k++) {
                    const ch = bytes[i + valOffset + k];
                    if (ch >= 32 && ch <= 126) s += String.fromCharCode(ch);
                }
                geoAsciiText = s.replace(/\|+/g, ' | ').replace(/^\s*\|\s*|\s*\|\s*$/g, '').trim();
            }
            if (tagID === 33922 && count >= 6) {
                tiePointCount = Math.floor(count / 6);
            }
        }

        if (!hasGeoTag) continue;

        let epsg = null;
        if (geoKeyEntry && (geoKeyEntry.absOffset + geoKeyEntry.count * 2) <= bytes.length) {
            const numKeys = get16(geoKeyEntry.absOffset + 6);
            for (let k = 1; k <= numKeys; k++) {
                const kOff = geoKeyEntry.absOffset + (k * 8);
                if (kOff + 8 > bytes.length) break;
                const keyId = get16(kOff);
                const tiffLoc = get16(kOff + 2);
                const val = get16(kOff + 6);
                if ((keyId === 3072 || (keyId === 2048 && !epsg)) && tiffLoc === 0 && val > 0 && val !== 32767) {
                    epsg = String(val);
                }
            }
        }

        let crsLabel = geoAsciiText || 'Embedded GeoTIFF';
        if (epsg) crsLabel = geoAsciiText ? `${geoAsciiText} (EPSG:${epsg})` : `EPSG:${epsg}`;

        return {
            resolved_object_chain: [
                `// Embedded GeoTIFF Header @ byte offset ${i} (${isLittleEndian ? 'Little-Endian II' : 'Big-Endian MM'})${epsg ? ` | EPSG:${epsg}` : ''}${geoAsciiText ? ` | Citation: "${geoAsciiText}"` : ''}`
            ],
            parsed_coordinates: {
                crs_label: crsLabel,
                epsg,
                ground_points_GPTS: null,
                coordinate_pair_count: tiePointCount,
                display_units: null,
                spatial_reference_wkt: geoAsciiText || (epsg ? `EPSG:${epsg}` : 'Embedded GeoTIFF IFD Tags (34735 / 33922 / 33550)')
            }
        };
    }
    return null;
}

function escapeHtml(str) {
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function extractRegexValue(text, regex) {
    const m = text.match(regex);
    return m ? m[1].trim() : null;
}

function extractXmpTag(xmp, tag) {
    if (!xmp) return null;
    const regex = new RegExp(`<(?:[a-zA-Z0-9]+:)?${tag}[^>]*>([^<]+)<\\/`, 'i');
    const m = xmp.match(regex);
    return m ? m[1].trim() : null;
}

function flashButtonFeedback(btn, label) {
    if (!btn) return;
    const original = btn.innerText;
    btn.innerText = label;
    setTimeout(() => { btn.innerText = original; }, 1800);
}

function copySummaryText() {
    const temp = document.createElement('div');
    temp.innerHTML = summaryPane.innerHTML;
    navigator.clipboard.writeText(temp.innerText);
    flashButtonFeedback(copySummaryBtn, 'Copied!');
    if (statusBar) {
        statusBar.innerText = 'Summary copied to clipboard!';
        setTimeout(() => { statusBar.innerText = 'Ready'; }, 2000);
    }
}

function copyRawStreamText() {
    navigator.clipboard.writeText(completeRawStreamText);
    flashButtonFeedback(copyRawBtn, 'Copied!');
    if (statusBar) {
        statusBar.innerText = 'Raw stream printout copied to clipboard!';
        setTimeout(() => { statusBar.innerText = 'Ready'; }, 2000);
    }
}