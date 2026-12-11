/**
 * agolVectorSnapEngine.js
 * - Extracts true stroked vector vertices from Page 1 of a PDF via PDF.js getOperatorList()
 * - Skips raster/non-vector PDFs automatically
 * - Uses spatial hashing + RANSAC + Least-Squares 2D Affine fitting to reject false positives
 *   (dimension text, leader arrows, masked-out taxlots) and cohesively warp GIS layers onto PDF linework
 */
(() => {
    'use strict';

    const MIN_PDF_VECTOR_VERTICES = 25;

    function multiplyMatrix(m1, m2) {
        return [
            m1[0] * m2[0] + m1[2] * m2[1],
            m1[1] * m2[0] + m1[3] * m2[1],
            m1[0] * m2[2] + m1[2] * m2[3],
            m1[1] * m2[2] + m1[3] * m2[3],
            m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
            m1[1] * m2[4] + m1[3] * m2[5] + m1[5]
        ];
    }

    function applyMatrix(m, x, y) {
        return [
            m[0] * x + m[2] * y + m[4],
            m[1] * x + m[3] * y + m[5]
        ];
    }

    // ========================================================
    // 1. EXTRACT STROKED VECTOR VERTICES FROM PDF PAGE 1
    // ========================================================
    async function extractPdfVectorData(arrayBuffer, sheetBounds, geoBoxSimple) {
        if (!arrayBuffer || !sheetBounds || typeof window.pdfjsLib === 'undefined') {
            return { isVector: false, points: [] };
        }

        let loadingTask = null;
        try {
            // Clone buffer so PDF.js worker transfer never detaches rawPdfBuffer
            const dataCopy = new Uint8Array(arrayBuffer.byteLength);
            dataCopy.set(new Uint8Array(arrayBuffer));

            loadingTask = window.pdfjsLib.getDocument({
                data: dataCopy,
                disableFontFace: true,
                isEvalSupported: false
            });

            const pdfDoc = await loadingTask.promise;
            const page = await pdfDoc.getPage(1);
            const [vX0, vY0, vX1, vY1] = page.view; // PDF MediaBox / CropBox in points
            const pageW = Math.max(1, vX1 - vX0);
            const pageH = Math.max(1, vY1 - vY0);

            const sheetH = sheetBounds[1][0];
            const sheetW = sheetBounds[1][1];

            const opList = await page.getOperatorList();
            const OPS = window.pdfjsLib.OPS;

            const ctmStack = [];
            let ctm = [1, 0, 0, 1, 0, 0];
            let pendingSubpaths = [];

            // Clip margin around georeferenced map frame (ignores outer title block)
            const clipMinLat = geoBoxSimple ? geoBoxSimple[0][0] - 8 : -Infinity;
            const clipMaxLat = geoBoxSimple ? geoBoxSimple[1][0] + 8 : Infinity;
            const clipMinLng = geoBoxSimple ? geoBoxSimple[0][1] - 8 : -Infinity;
            const clipMaxLng = geoBoxSimple ? geoBoxSimple[1][1] + 8 : Infinity;

            // Deduplicate closely stacked vertices (0.15 Simple-unit grid)
            const dedupSet = new Set();
            const extractedPoints = [];

            const commitStrokedSubpaths = () => {
                for (let s = 0; s < pendingSubpaths.length; s++) {
                    const sp = pendingSubpaths[s];
                    if (sp.pts.length < 2) continue;

                    // Reject tiny glyphs, periods, tick marks (< 2.0 PDF pts bounding span)
                    const span = Math.hypot(sp.maxX - sp.minX, sp.maxY - sp.minY);
                    if (span < 2.0) continue;

                    for (let i = 0; i < sp.pts.length; i++) {
                        const [pdfX, pdfY] = sp.pts[i];
                        const simpleLng = ((pdfX - vX0) / pageW) * sheetW;
                        const simpleLat = ((pdfY - vY0) / pageH) * sheetH;

                        if (
                            simpleLat < clipMinLat || simpleLat > clipMaxLat ||
                            simpleLng < clipMinLng || simpleLng > clipMaxLng
                        ) {
                            continue;
                        }

                        const key = `${Math.round(simpleLng * 6.67)},${Math.round(simpleLat * 6.67)}`;
                        if (!dedupSet.has(key)) {
                            dedupSet.add(key);
                            extractedPoints.push([simpleLng, simpleLat]); // [x (lng), y (lat)]
                        }
                    }
                }
                pendingSubpaths = [];
            };

            const fnArray = opList.fnArray;
            const argsArray = opList.argsArray;

            for (let i = 0; i < fnArray.length; i++) {
                const fn = fnArray[i];
                const args = argsArray[i];

                if (fn === OPS.save) {
                    ctmStack.push(ctm.slice());
                } else if (fn === OPS.restore) {
                    ctm = ctmStack.pop() || [1, 0, 0, 1, 0, 0];
                } else if (fn === OPS.transform && args && args.length >= 6) {
                    ctm = multiplyMatrix(ctm, args);
                } else if (fn === OPS.constructPath && args && args.length >= 2) {
                    const ops = args[0];
                    const coords = args[1];
                    let cIdx = 0;
                    let curSubpath = null;

                    const pushPt = (rawX, rawY) => {
                        const [px, py] = applyMatrix(ctm, rawX, rawY);
                        if (!curSubpath) {
                            curSubpath = { pts: [], minX: px, maxX: px, minY: py, maxY: py };
                            pendingSubpaths.push(curSubpath);
                        }
                        curSubpath.pts.push([px, py]);
                        if (px < curSubpath.minX) curSubpath.minX = px;
                        if (px > curSubpath.maxX) curSubpath.maxX = px;
                        if (py < curSubpath.minY) curSubpath.minY = py;
                        if (py > curSubpath.maxY) curSubpath.maxY = py;
                    };

                    for (let j = 0; j < ops.length; j++) {
                        const pOp = ops[j];
                        if (pOp === OPS.moveTo) {
                            curSubpath = null;
                            pushPt(coords[cIdx++], coords[cIdx++]);
                        } else if (pOp === OPS.lineTo) {
                            pushPt(coords[cIdx++], coords[cIdx++]);
                        } else if (pOp === OPS.curveTo) {
                            // Advance past control points; keep endpoint (parcel arc tangent point)
                            cIdx += 4;
                            pushPt(coords[cIdx++], coords[cIdx++]);
                        } else if (pOp === OPS.curveTo2 || pOp === OPS.curveTo3) {
                            cIdx += 2;
                            pushPt(coords[cIdx++], coords[cIdx++]);
                        } else if (pOp === OPS.rectangle) {
                            const rx = coords[cIdx++];
                            const ry = coords[cIdx++];
                            const rw = coords[cIdx++];
                            const rh = coords[cIdx++];
                            curSubpath = null;
                            pushPt(rx, ry);
                            pushPt(rx + rw, ry);
                            pushPt(rx + rw, ry + rh);
                            pushPt(rx, ry + rh);
                            curSubpath = null;
                        }
                    }
                } else if (
                    fn === OPS.stroke ||
                    fn === OPS.closeStroke ||
                    fn === OPS.fillStroke ||
                    fn === OPS.eoFillStroke ||
                    fn === OPS.closeFillStroke ||
                    fn === OPS.closeEOFillStroke
                ) {
                    commitStrokedSubpaths();
                } else if (
                    fn === OPS.fill ||
                    fn === OPS.eoFill ||
                    fn === OPS.endPath ||
                    fn === OPS.clip ||
                    fn === OPS.eoClip
                ) {
                    // Discard fill-only paths (text outlines, solid masks, clip boxes)
                    pendingSubpaths = [];
                }
            }

            await pdfDoc.destroy();

            return {
                isVector: extractedPoints.length >= MIN_PDF_VECTOR_VERTICES,
                points: extractedPoints
            };
        } catch (err) {
            console.warn('[AGOL VectorSnap] PDF operator parse skipped:', err);
            try { await loadingTask?.destroy?.(); } catch {}
            return { isVector: false, points: [] };
        }
    }

    // ========================================================
    // 2. SPATIAL HASH GRID FOR FAST RADIUS QUERIES
    // ========================================================
    function buildSpatialIndex(points, cellSize) {
        const grid = new Map();
        for (let i = 0; i < points.length; i++) {
            const p = points[i];
            const gx = Math.floor(p[0] / cellSize);
            const gy = Math.floor(p[1] / cellSize);
            const key = `${gx},${gy}`;
            let bucket = grid.get(key);
            if (!bucket) {
                bucket = [];
                grid.set(key, bucket);
            }
            bucket.push(p);
        }
        return { grid, cellSize };
    }

    function queryRadiusCandidates(index, x, y, radius, maxNeighbors = 4) {
        const { grid, cellSize } = index;
        const rSq = radius * radius;
        const minGx = Math.floor((x - radius) / cellSize);
        const maxGx = Math.floor((x + radius) / cellSize);
        const minGy = Math.floor((y - radius) / cellSize);
        const maxGy = Math.floor((y + radius) / cellSize);

        const hits = [];
        for (let gx = minGx; gx <= maxGx; gx++) {
            for (let gy = minGy; gy <= maxGy; gy++) {
                const bucket = grid.get(`${gx},${gy}`);
                if (!bucket) continue;
                for (let i = 0; i < bucket.length; i++) {
                    const pt = bucket[i];
                    const dSq = (pt[0] - x) ** 2 + (pt[1] - y) ** 2;
                    if (dSq <= rSq) {
                        hits.push({ pt, dSq });
                    }
                }
            }
        }

        hits.sort((a, b) => a.dSq - b.dSq);
        return hits.slice(0, maxNeighbors).map(h => h.pt);
    }

    // ========================================================
    // 3. GIS CORNER SAMPLING + RANSAC AFFINE SOLVER
    // ========================================================
    function extractGisCornerVertices(geojson) {
        const corners = [];
        const dedup = new Set();

        const processRing = (ring) => {
            if (!Array.isArray(ring) || ring.length < 2) return;
            const n = ring.length;
            const closed = n > 3 && ring[0][0] === ring[n - 1][0] && ring[0][1] === ring[n - 1][1];
            const count = closed ? n - 1 : n;

            for (let i = 0; i < count; i++) {
                const curr = ring[i];
                if (typeof curr?.[0] !== 'number' || typeof curr?.[1] !== 'number') continue;

                // Prioritize true parcel corners over dense curve subdivisions (> ~12 deg turn)
                if (count >= 3) {
                    const prev = ring[(i - 1 + count) % count];
                    const next = ring[(i + 1) % count];
                    const v1x = curr[0] - prev[0], v1y = curr[1] - prev[1];
                    const v2x = next[0] - curr[0], v2y = next[1] - curr[1];
                    const len1 = Math.hypot(v1x, v1y);
                    const len2 = Math.hypot(v2x, v2y);
                    if (len1 > 1e-5 && len2 > 1e-5) {
                        const cosAngle = (v1x * v2x + v1y * v2y) / (len1 * len2);
                        if (cosAngle > 0.978) continue; // Nearly collinear arc vertex — skip for control matching
                    }
                }

                const key = `${Math.round(curr[0] * 4)},${Math.round(curr[1] * 4)}`;
                if (!dedup.has(key)) {
                    dedup.add(key);
                    corners.push([curr[0], curr[1]]);
                }
            }
        };

        const walkGeom = (geom) => {
            if (!geom || !geom.coordinates) return;
            if (geom.type === 'Polygon') {
                geom.coordinates.forEach(processRing);
            } else if (geom.type === 'MultiPolygon') {
                geom.coordinates.forEach(poly => poly.forEach(processRing));
            } else if (geom.type === 'LineString') {
                processRing(geom.coordinates);
            } else if (geom.type === 'MultiLineString') {
                geom.coordinates.forEach(processRing);
            } else if (geom.type === 'Point') {
                corners.push([geom.coordinates[0], geom.coordinates[1]]);
            }
        };

        (geojson?.features || []).forEach(f => walkGeom(f?.geometry));
        return corners;
    }

    // Deterministic PRNG so map reloads produce identical, jitter-free alignment
    function createSeededRng(seed = 0x5f3759df) {
        let s = seed >>> 0;
        return () => {
            s = (Math.imul(1664525, s) + 1013904223) >>> 0;
            return s / 4294967296;
        };
    }

    function solveAffineFrom3Pairs(p0, p1, p2) {
        const [x0, y0] = p0.src, [u0, v0] = p0.dst;
        const [x1, y1] = p1.src, [u1, v1] = p1.dst;
        const [x2, y2] = p2.src, [u2, v2] = p2.dst;

        const det = x0 * (y1 - y2) - y0 * (x1 - x2) + (x1 * y2 - x2 * y1);
        if (Math.abs(det) < 1e-5) return null; // Collinear control points

        const inv00 = (y1 - y2) / det;
        const inv01 = (y2 - y0) / det;
        const inv02 = (y0 - y1) / det;
        const inv10 = (x2 - x1) / det;
        const inv11 = (x0 - x2) / det;
        const inv12 = (x1 - x0) / det;
        const inv20 = (x1 * y2 - x2 * y1) / det;
        const inv21 = (x2 * y0 - x0 * y2) / det;
        const inv22 = (x0 * y1 - x1 * y0) / det;

        const a = inv00 * u0 + inv01 * u1 + inv02 * u2;
        const b = inv10 * u0 + inv11 * u1 + inv12 * u2;
        const tx = inv20 * u0 + inv21 * u1 + inv22 * u2;

        const c = inv00 * v0 + inv01 * v1 + inv02 * v2;
        const d = inv10 * v0 + inv11 * v1 + inv12 * v2;
        const ty = inv20 * v0 + inv21 * v1 + inv22 * v2;

        return { a, b, tx, c, d, ty };
    }

    function isPlausibleRigidishAffine(aff, maxShift) {
        if (!aff) return false;
        // GeoPDF georeferencing is already close; reject wild scale (> +-6%), shear, or rotation (> ~4 deg)
        const scaleX = Math.hypot(aff.a, aff.c);
        const scaleY = Math.hypot(aff.b, aff.d);
        if (scaleX < 0.94 || scaleX > 1.06 || scaleY < 0.94 || scaleY > 1.06) return false;

        const dot = (aff.a * aff.b + aff.c * aff.d) / (scaleX * scaleY);
        if (Math.abs(dot) > 0.04) return false; // Excessive shear

        const rotRad = Math.atan2(aff.c, aff.a);
        if (Math.abs(rotRad) > 0.07) return false; // > ~4 degrees rotation

        if (Math.hypot(aff.tx, aff.ty) > maxShift * 3.5) return false;
        return true;
    }

    function solveLeastSquaresAffine(pairs) {
        const n = pairs.length;
        if (n < 3) return null;

        let sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0;
        let su = 0, sxu = 0, syu = 0;
        let sv = 0, sxv = 0, syv = 0;

        for (let i = 0; i < n; i++) {
            const [x, y] = pairs[i].src;
            const [u, v] = pairs[i].dst;
            sx += x; sy += y;
            sxx += x * x; syy += y * y; sxy += x * y;
            su += u; sxu += x * u; syu += y * u;
            sv += v; sxv += x * v; syv += y * v;
        }

        // Solve 3x3 normal equations M * [a, b, tx]^T = [sxu, syu, su]^T via Cramer's / cofactor
        const m00 = sxx, m01 = sxy, m02 = sx;
        const m10 = sxy, m11 = syy, m12 = sy;
        const m20 = sx,  m21 = sy,  m22 = n;

        const det =
            m00 * (m11 * m22 - m12 * m21) -
            m01 * (m10 * m22 - m12 * m20) +
            m02 * (m10 * m21 - m11 * m20);

        if (Math.abs(det) < 1e-6) return null;

        const c00 = (m11 * m22 - m12 * m21) / det;
        const c01 = (m02 * m21 - m01 * m22) / det;
        const c02 = (m01 * m12 - m02 * m11) / det;
        const c10 = (m12 * m20 - m10 * m22) / det;
        const c11 = (m00 * m22 - m02 * m20) / det;
        const c12 = (m02 * m10 - m00 * m12) / det;
        const c20 = (m10 * m21 - m11 * m20) / det;
        const c21 = (m01 * m20 - m00 * m21) / det;
        const c22 = (m00 * m11 - m01 * m10) / det;

        return {
            a:  c00 * sxu + c01 * syu + c02 * su,
            b:  c10 * sxu + c11 * syu + c12 * su,
            tx: c20 * sxu + c21 * syu + c22 * su,
            c:  c00 * sxv + c01 * syv + c02 * sv,
            d:  c10 * sxv + c11 * syv + c12 * sv,
            ty: c20 * sxv + c21 * syv + c22 * sv
        };
    }

    function computeConsensusWarp(simpleGeoJson, pdfVectorData, sheetBounds, options = {}) {
        if (!pdfVectorData?.isVector || !simpleGeoJson?.features?.length || !sheetBounds) {
            return null;
        }

        const sheetDiag = Math.hypot(sheetBounds[1][0], sheetBounds[1][1]);
        // Search radius ~1.6% of sheet diagonal (catches 2-25px georef offsets without jumping across whole lots)
        const searchRadius = options.searchRadius ?? Math.max(8, sheetDiag * 0.016);
        // Tight inlier consensus threshold (~0.22% of sheet diagonal, typically ~2.5-4px)
        const inlierTol = options.inlierTolerance ?? Math.max(1.8, sheetDiag * 0.0022);
        const inlierTolSq = inlierTol * inlierTol;
        const sampleRatio = Math.max(0.15, Math.min(1, options.sampleRatio ?? 0.55));
        const maxSampleAnchors = options.maxSampleAnchors ?? 450;

        const allCorners = extractGisCornerVertices(simpleGeoJson);
        if (allCorners.length < 4) return null;

        const rng = createSeededRng(allCorners.length * 7919 + pdfVectorData.points.length);

        // Deterministically shuffle & sample a percentage of GIS parcel corners
        const shuffled = allCorners.slice();
        for (let i = shuffled.length - 1; i > 0; i--) {
            const j = Math.floor(rng() * (i + 1));
            const tmp = shuffled[i];
            shuffled[i] = shuffled[j];
            shuffled[j] = tmp;
        }

        const targetCount = Math.min(
            maxSampleAnchors,
            Math.max(40, Math.ceil(shuffled.length * sampleRatio))
        );
        const sampledSrc = shuffled.slice(0, Math.min(shuffled.length, targetCount));

        const spatialIdx = buildSpatialIndex(pdfVectorData.points, searchRadius);

        // Build candidate anchors (masked taxlots with no nearby PDF vectors naturally produce 0 candidates and drop out)
        const anchors = [];
        const flatPairs = [];
        for (let i = 0; i < sampledSrc.length; i++) {
            const src = sampledSrc[i];
            const cands = queryRadiusCandidates(spatialIdx, src[0], src[1], searchRadius, 3);
            if (cands.length > 0) {
                anchors.push({ src, cands });
                for (let k = 0; k < cands.length; k++) {
                    flatPairs.push({ src, dst: cands[k], anchorIdx: anchors.length - 1 });
                }
            }
        }

        if (anchors.length < 4 || flatPairs.length < 4) return null;

        const minSpreadSq = (sheetDiag * 0.06) ** 2;
        const ransacIters = Math.min(450, Math.max(180, anchors.length * 2));

        let bestModel = null;
        let bestInliers = [];
        let bestTieBreakErr = Infinity;

        // A. Test pure translation hypotheses first (fast & rock-solid when scale/rotation is already accurate)
        const translationSamples = Math.min(80, flatPairs.length);
        for (let t = 0; t < translationSamples; t++) {
            const pair = flatPairs[Math.floor(rng() * flatPairs.length)];
            const dx = pair.dst[0] - pair.src[0];
            const dy = pair.dst[1] - pair.src[1];
            const model = { a: 1, b: 0, tx: dx, c: 0, d: 1, ty: dy };

            const inliers = [];
            let errSum = 0;
            for (let i = 0; i < anchors.length; i++) {
                const { src, cands } = anchors[i];
                const px = src[0] + dx;
                const py = src[1] + dy;
                let bestDSq = Infinity;
                let bestDst = null;
                for (let k = 0; k < cands.length; k++) {
                    const dSq = (cands[k][0] - px) ** 2 + (cands[k][1] - py) ** 2;
                    if (dSq < bestDSq) {
                        bestDSq = dSq;
                        bestDst = cands[k];
                    }
                }
                if (bestDSq <= inlierTolSq) {
                    inliers.push({ src, dst: bestDst });
                    errSum += bestDSq;
                }
            }

            if (
                inliers.length > bestInliers.length ||
                (inliers.length === bestInliers.length && errSum < bestTieBreakErr)
            ) {
                bestModel = model;
                bestInliers = inliers;
                bestTieBreakErr = errSum;
            }
        }

        // B. Test 3-point affine hypotheses via RANSAC (handles slight PDF scan/export scale, rotation, or skew)
        for (let iter = 0; iter < ransacIters; iter++) {
            const p0 = flatPairs[Math.floor(rng() * flatPairs.length)];
            const p1 = flatPairs[Math.floor(rng() * flatPairs.length)];
            const p2 = flatPairs[Math.floor(rng() * flatPairs.length)];

            if (p0.anchorIdx === p1.anchorIdx || p1.anchorIdx === p2.anchorIdx || p0.anchorIdx === p2.anchorIdx) {
                continue;
            }

            // Require well-spaced control points across the map so local noise doesn't tilt the far side
            const d01 = (p0.src[0] - p1.src[0]) ** 2 + (p0.src[1] - p1.src[1]) ** 2;
            const d12 = (p1.src[0] - p2.src[0]) ** 2 + (p1.src[1] - p2.src[1]) ** 2;
            const d02 = (p0.src[0] - p2.src[0]) ** 2 + (p0.src[1] - p2.src[1]) ** 2;
            if (d01 < minSpreadSq || d12 < minSpreadSq || d02 < minSpreadSq) continue;

            const aff = solveAffineFrom3Pairs(p0, p1, p2);
            if (!isPlausibleRigidishAffine(aff, searchRadius)) continue;

            const inliers = [];
            let errSum = 0;

            for (let i = 0; i < anchors.length; i++) {
                const { src, cands } = anchors[i];
                const px = aff.a * src[0] + aff.b * src[1] + aff.tx;
                const py = aff.c * src[0] + aff.d * src[1] + aff.ty;

                let bestDSq = Infinity;
                let bestDst = null;
                for (let k = 0; k < cands.length; k++) {
                    const dSq = (cands[k][0] - px) ** 2 + (cands[k][1] - py) ** 2;
                    if (dSq < bestDSq) {
                        bestDSq = dSq;
                        bestDst = cands[k];
                    }
                }
                if (bestDSq <= inlierTolSq) {
                    inliers.push({ src, dst: bestDst });
                    errSum += bestDSq;
                }
            }

            if (
                inliers.length > bestInliers.length ||
                (inliers.length === bestInliers.length && errSum < bestTieBreakErr)
            ) {
                bestModel = aff;
                bestInliers = inliers;
                bestTieBreakErr = errSum;
            }
        }

        // Require strong consensus so purely masked sheets or false-positive clusters never warp the layer
        const minRequiredInliers = Math.max(6, Math.min(20, Math.floor(anchors.length * 0.12)));
        if (!bestModel || bestInliers.length < minRequiredInliers) {
            return null;
        }

        // Refine using Least-Squares Affine over all consensus inliers (falls back to pure translation if collinear)
        let refined = solveLeastSquaresAffine(bestInliers);
        if (!isPlausibleRigidishAffine(refined, searchRadius)) {
            let sumDx = 0, sumDy = 0;
            for (let i = 0; i < bestInliers.length; i++) {
                sumDx += bestInliers[i].dst[0] - bestInliers[i].src[0];
                sumDy += bestInliers[i].dst[1] - bestInliers[i].src[1];
            }
            refined = {
                a: 1, b: 0, tx: sumDx / bestInliers.length,
                c: 0, d: 1, ty: sumDy / bestInliers.length
            };
        }

        return {
            ...refined,
            inlierCount: bestInliers.length,
            anchorCount: anchors.length
        };
    }

    // ========================================================
    // 4. APPLY AFFINE WARP TO GEOJSON IN CRS.SIMPLE
    // ========================================================
    function warpCoords(coords, aff) {
        if (!Array.isArray(coords) || coords.length === 0) return coords;
        if (typeof coords[0] === 'number' && typeof coords[1] === 'number') {
            const x = coords[0];
            const y = coords[1];
            return [
                aff.a * x + aff.b * y + aff.tx,
                aff.c * x + aff.d * y + aff.ty
            ];
        }
        return coords.map(c => warpCoords(c, aff));
    }

    function alignGeoJsonToPdfVectors(simpleGeoJson, pdfVectorData, sheetBounds, options = {}) {
        if (!simpleGeoJson || !pdfVectorData?.isVector) return simpleGeoJson;

        const warp = computeConsensusWarp(simpleGeoJson, pdfVectorData, sheetBounds, options);
        if (!warp) return simpleGeoJson;

        return {
            type: 'FeatureCollection',
            features: simpleGeoJson.features.map(f => ({
                ...f,
                geometry: f.geometry
                    ? {
                        ...f.geometry,
                        coordinates: warpCoords(f.geometry.coordinates, warp)
                    }
                    : f.geometry
            }))
        };
    }

    window.AgolVectorSnapEngine = {
        extractPdfVectorData,
        alignGeoJsonToPdfVectors
    };
})();