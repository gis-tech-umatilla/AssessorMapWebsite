/**
 * agolGeoEngine.js
 * - Extracts GeoPDF /VP & /Measure georeferencing (inline, indirect, and compressed /ObjStm)
 * - Projects [lat, lon] <-> Leaflet CRS.Simple via bilinear quad solver
 * - Handles GeoJSON coordinate projection and 2D vector geometry hit-testing
 */
(() => {
    'use strict';

    // ========================================================
    // 1. PDF GEOREFERENCE PARSER
    // ========================================================
    function resolvePdfObject(pdfStr, objNum, genNum) {
        const pattern = new RegExp(`\\b${objNum}\\s+${genNum}\\s+obj\\b([\\s\\S]*?)\\bendobj\\b`);
        const match = pdfStr.match(pattern);
        return match ? match[1] : null;
    }

    function parseNumberArray(str, key) {
        const match = str.match(new RegExp(`/${key}\\s*\\[([^\\]]+)\\]`));
        if (!match) return null;
        return match[1].trim().split(/\s+/).map(Number).filter(n => !Number.isNaN(n));
    }

    function extractBalancedDict(str, startIdx) {
        if (startIdx < 0 || str.slice(startIdx, startIdx + 2) !== '<<') return null;
        let depth = 0;
        let inParen = 0;
        let i = startIdx;

        while (i < str.length - 1) {
            const ch = str[i];
            if (inParen > 0) {
                if (ch === '\\') {
                    i += 2;
                    continue;
                }
                if (ch === '(') inParen++;
                else if (ch === ')') inParen--;
                i++;
                continue;
            }

            if (ch === '(') {
                inParen = 1;
                i++;
            } else if (ch === '<' && str[i + 1] === '<') {
                depth++;
                i += 2;
            } else if (ch === '>' && str[i + 1] === '>') {
                depth--;
                i += 2;
                if (depth === 0) {
                    return str.slice(startIdx + 2, i - 2);
                }
            } else {
                i++;
            }
        }
        return null;
    }

    function parseVpDict(vpDict, fullPdfStr) {
        if (!vpDict) return null;

        const bbox = parseNumberArray(vpDict, 'BBox');
        let measureDict = null;

        const measureRef = vpDict.match(/\/Measure\s+(\d+)\s+(\d+)\s+R\b/);
        if (measureRef) {
            measureDict = resolvePdfObject(fullPdfStr, measureRef[1], measureRef[2]);
        } else {
            const inlineMeasure = vpDict.match(/\/Measure\s*<</);
            if (inlineMeasure) {
                const dictStart = inlineMeasure.index + inlineMeasure[0].length - 2;
                measureDict = extractBalancedDict(vpDict, dictStart);
            }
        }

        if (!measureDict) return null;

        const gpts = parseNumberArray(measureDict, 'GPTS');
        if (!gpts || gpts.length < 8) return null;

        const lpts = parseNumberArray(measureDict, 'LPTS') || [0, 0, 0, 1, 1, 1, 1, 0];
        return { bbox, gpts, lpts };
    }

    function findGeoDataInText(pdfStr) {
        const vpRegex = /\/VP\s*(?:\[\s*)?(?:(\d+)\s+(\d+)\s+R\b|(<<))/g;
        let match;
        while ((match = vpRegex.exec(pdfStr)) !== null) {
            let vpDict = null;
            if (match[1]) {
                vpDict = resolvePdfObject(pdfStr, match[1], match[2]);
            } else if (match[3]) {
                const dictStart = match.index + match[0].length - 2;
                vpDict = extractBalancedDict(pdfStr, dictStart);
            }
            const parsed = parseVpDict(vpDict, pdfStr);
            if (parsed) return parsed;
        }

        const viewportRegex = /\/Type\s*\/Viewport\b/g;
        while ((match = viewportRegex.exec(pdfStr)) !== null) {
            const openIdx = pdfStr.lastIndexOf('<<', match.index);
            if (openIdx === -1) continue;
            const vpDict = extractBalancedDict(pdfStr, openIdx);
            const parsed = parseVpDict(vpDict, pdfStr);
            if (parsed) return parsed;
        }

        return null;
    }

    async function inflateZlib(bytes) {
        if (typeof DecompressionStream === 'undefined') return null;
        try {
            const ds = new DecompressionStream('deflate');
            const writer = ds.writable.getWriter();
            writer.write(bytes);
            writer.close();
            const chunks = [];
            const reader = ds.readable.getReader();
            while (true) {
                const { value, done } = await reader.read();
                if (done) break;
                if (value) chunks.push(value);
            }
            const totalLen = chunks.reduce((sum, c) => sum + c.length, 0);
            const out = new Uint8Array(totalLen);
            let offset = 0;
            for (const c of chunks) {
                out.set(c, offset);
                offset += c.length;
            }
            return new TextDecoder('latin1').decode(out);
        } catch {
            return null;
        }
    }

    async function decompressObjectStreams(arrayBuffer, pdfStr) {
        const bytes = new Uint8Array(arrayBuffer);
        const objStmRegex = /\/Type\s*\/ObjStm\b/g;
        let extraText = '';
        let match;

        while ((match = objStmRegex.exec(pdfStr)) !== null) {
            const streamKeywordIdx = pdfStr.indexOf('stream', match.index);
            if (streamKeywordIdx === -1 || streamKeywordIdx - match.index > 500) continue;

            let dataStart = streamKeywordIdx + 6;
            if (bytes[dataStart] === 0x0d && bytes[dataStart + 1] === 0x0a) dataStart += 2;
            else if (bytes[dataStart] === 0x0a || bytes[dataStart] === 0x0d) dataStart += 1;

            const endStreamIdx = pdfStr.indexOf('endstream', dataStart);
            if (endStreamIdx === -1) continue;

            const slice = bytes.subarray(dataStart, endStreamIdx);
            const inflated = await inflateZlib(slice);
            if (inflated) extraText += '\n' + inflated;
        }

        return extraText;
    }

    async function extractGeoreferenceFromPdf(arrayBuffer, sheetBounds) {
        if (!arrayBuffer || !sheetBounds) return null;

        try {
            const pdfStr = new TextDecoder('latin1').decode(new Uint8Array(arrayBuffer));
            let geoData = findGeoDataInText(pdfStr);

            if (!geoData) {
                const objStmText = await decompressObjectStreams(arrayBuffer, pdfStr);
                if (objStmText) {
                    geoData = findGeoDataInText(pdfStr + '\n' + objStmText);
                }
            }

            if (!geoData) return null;

            const { bbox, gpts, lpts } = geoData;

            const mediaMatch = pdfStr.match(/\/MediaBox\s*\[\s*([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s*\]/);
            const mediaBox = mediaMatch
                ? [Number(mediaMatch[1]), Number(mediaMatch[2]), Number(mediaMatch[3]), Number(mediaMatch[4])]
                : [0, 0, 1728, 1296];

            const [mX0, mY0, mX1, mY1] = mediaBox;
            const mediaW = Math.max(1, mX1 - mX0);
            const mediaH = Math.max(1, mY1 - mY0);

            const sheetH = sheetBounds[1][0];
            const sheetW = sheetBounds[1][1];

            const boxX0 = bbox ? bbox[0] : mX0;
            const boxY0 = bbox ? bbox[1] : mY0;
            const boxX1 = bbox ? bbox[2] : mX1;
            const boxY1 = bbox ? bbox[3] : mY1;

            const quadLatLon = [];
            const quadSimple = [];

            for (let i = 0; i < 4; i++) {
                const lat = gpts[i * 2];
                const lon = gpts[i * 2 + 1];
                const u = lpts[i * 2];
                const v = lpts[i * 2 + 1];

                const pdfX = boxX0 + u * (boxX1 - boxX0);
                const pdfY = boxY0 + v * (boxY1 - boxY0);

                const simpleLng = ((pdfX - mX0) / mediaW) * sheetW;
                const simpleLat = ((pdfY - mY0) / mediaH) * sheetH;

                quadLatLon.push([lat, lon]);
                quadSimple.push([simpleLat, simpleLng]);
            }

            const lats = quadLatLon.map(p => p[0]);
            const lons = quadLatLon.map(p => p[1]);
            const sLats = quadSimple.map(p => p[0]);
            const sLngs = quadSimple.map(p => p[1]);

            return {
                quadLatLon,
                quadSimple,
                bboxLatLon: [
                    [Math.min(...lats), Math.min(...lons)],
                    [Math.max(...lats), Math.max(...lons)]
                ],
                bboxSimple: [
                    [Math.min(...sLats), Math.min(...sLngs)],
                    [Math.max(...sLats), Math.max(...sLngs)]
                ]
            };
        } catch (err) {
            console.warn('[AGOL] Georef parse error:', err);
            return null;
        }
    }

    // ========================================================
    // 2. BILINEAR QUAD PROJECTION ([lat, lon] <-> CRS.Simple)
    // ========================================================
    function cross2D(ax, ay, bx, by) {
        return ax * by - ay * bx;
    }

    function pointToQuadUV(px, py, quad) {
        const [p0, p1, p2, p3] = quad;
        let u = 0.5;
        let v = 0.5;

        for (let iter = 0; iter < 8; iter++) {
            const x = (1 - u) * (1 - v) * p0[1] + (1 - u) * v * p1[1] + u * v * p2[1] + u * (1 - v) * p3[1];
            const y = (1 - u) * (1 - v) * p0[0] + (1 - u) * v * p1[0] + u * v * p2[0] + u * (1 - v) * p3[0];

            const errX = px - x;
            const errY = py - y;
            if (Math.abs(errX) + Math.abs(errY) < 1e-7) break;

            const dux = -(1 - v) * p0[1] - v * p1[1] + v * p2[1] + (1 - v) * p3[1];
            const duy = -(1 - v) * p0[0] - v * p1[0] + v * p2[0] + (1 - v) * p3[0];

            const dvx = -(1 - u) * p0[1] + (1 - u) * p1[1] + u * p2[1] - u * p3[1];
            const dvy = -(1 - u) * p0[0] + (1 - u) * p1[0] + u * p2[0] - u * p3[0];

            const det = cross2D(dux, duy, dvx, dvy);
            if (Math.abs(det) < 1e-12) break;

            u += cross2D(errX, errY, dvx, dvy) / det;
            v += cross2D(dux, duy, errX, errY) / det;
        }

        return [u, v];
    }

    function evalQuadAtUV(u, v, quad) {
        const [p0, p1, p2, p3] = quad;
        const lat = (1 - u) * (1 - v) * p0[0] + (1 - u) * v * p1[0] + u * v * p2[0] + u * (1 - v) * p3[0];
        const lon = (1 - u) * (1 - v) * p0[1] + (1 - u) * v * p1[1] + u * v * p2[1] + u * (1 - v) * p3[1];
        return [lat, lon];
    }

    function latLonToSimple(lat, lon, geoRef) {
        if (!geoRef) return null;
        const [u, v] = pointToQuadUV(lon, lat, geoRef.quadLatLon);
        return evalQuadAtUV(u, v, geoRef.quadSimple);
    }

    function transformGeoJsonCoords(coords, geoRef) {
        if (!Array.isArray(coords) || coords.length === 0) return coords;
        if (typeof coords[0] === 'number' && typeof coords[1] === 'number') {
            const mapped = latLonToSimple(coords[1], coords[0], geoRef);
            return mapped ? [mapped[1], mapped[0]] : [0, 0];
        }
        return coords.map(c => transformGeoJsonCoords(c, geoRef));
    }

    function projectGeoJsonToSimple(geojson, geoRef) {
        if (!geojson || !Array.isArray(geojson.features) || !geoRef) return null;
        return {
            type: 'FeatureCollection',
            features: geojson.features
                .filter(f => f && f.geometry && f.geometry.coordinates)
                .map(f => ({
                    ...f,
                    geometry: {
                        ...f.geometry,
                        coordinates: transformGeoJsonCoords(f.geometry.coordinates, geoRef)
                    }
                }))
        };
    }

    // ========================================================
    // 3. 2D VECTOR GEOMETRY HIT-TESTING
    // ========================================================
    function pointInRing(x, y, ring) {
        let inside = false;
        for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
            const xi = ring[i][0], yi = ring[i][1];
            const xj = ring[j][0], yj = ring[j][1];
            const intersect = ((yi > y) !== (yj > y)) && (x < ((xj - xi) * (y - yi)) / (yj - yi + 1e-12) + xi);
            if (intersect) inside = !inside;
        }
        return inside;
    }

    function pointInPolygonCoords(x, y, polyCoords) {
        if (!Array.isArray(polyCoords) || polyCoords.length === 0) return false;
        if (!pointInRing(x, y, polyCoords[0])) return false;
        for (let i = 1; i < polyCoords.length; i++) {
            if (pointInRing(x, y, polyCoords[i])) return false;
        }
        return true;
    }

    function distToSegmentSq(px, py, x1, y1, x2, y2) {
        const dx = x2 - x1, dy = y2 - y1;
        const lenSq = dx * dx + dy * dy;
        if (lenSq === 0) return (px - x1) ** 2 + (py - y1) ** 2;
        const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
        return (px - (x1 + t * dx)) ** 2 + (py - (y1 + t * dy)) ** 2;
    }

    function featureContainsPoint(feature, lng, lat, tol) {
        const geom = feature?.geometry;
        if (!geom || !geom.coordinates) return false;
        const tolSq = tol * tol;

        if (geom.type === 'Polygon') {
            return pointInPolygonCoords(lng, lat, geom.coordinates);
        }
        if (geom.type === 'MultiPolygon') {
            return geom.coordinates.some(poly => pointInPolygonCoords(lng, lat, poly));
        }
        if (geom.type === 'LineString') {
            for (let i = 0; i < geom.coordinates.length - 1; i++) {
                const [x1, y1] = geom.coordinates[i];
                const [x2, y2] = geom.coordinates[i + 1];
                if (distToSegmentSq(lng, lat, x1, y1, x2, y2) <= tolSq) return true;
            }
            return false;
        }
        if (geom.type === 'MultiLineString') {
            return geom.coordinates.some(line => {
                for (let i = 0; i < line.length - 1; i++) {
                    const [x1, y1] = line[i];
                    const [x2, y2] = line[i + 1];
                    if (distToSegmentSq(lng, lat, x1, y1, x2, y2) <= tolSq) return true;
                }
                return false;
            });
        }
        if (geom.type === 'Point') {
            const [x, y] = geom.coordinates;
            return (lng - x) ** 2 + (lat - y) ** 2 <= tolSq;
        }
        return false;
    }

    window.AgolGeoEngine = {
        extractGeoreferenceFromPdf,
        latLonToSimple,
        projectGeoJsonToSimple,
        featureContainsPoint
    };
})();