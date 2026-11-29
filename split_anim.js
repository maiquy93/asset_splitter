const { Jimp, ResizeStrategy } = require('jimp');
const fs = require('fs');
const path = require('path');

// ============================================================================
// CẤU HÌNH MẶC ĐỊNH - BATCH ANIMATION PROCESSOR (PHASER 3 ATLAS)
// Cách chạy:
//   node split_anim.js               (mặc định: 6 frame, chiều cao chuẩn 64px)
//   node split_anim.js 6 56          (6 frame, thu nhỏ về chiều cao 56px - quái nhỏ)
//   node split_anim.js 6 96          (6 frame, thu nhỏ về chiều cao 96px - tinh anh)
//   node split_anim.js 6 128         (6 frame, thu nhỏ về chiều cao 128px - boss)
//   node split_anim.js --frames=8 --height=64
// ============================================================================
const INPUT_DIR = path.join(__dirname, 'raw_anim');
const OUTPUT_DIR = path.join(__dirname, 'cut_anim');

const DEFAULT_FRAME_COUNT = 6;
const DEFAULT_TARGET_HEIGHT = 64;
const COLOR_TOLERANCE = 25;         // Ngưỡng sai lệch màu khi Flood-Fill xóa nền (mỗi kênh RGB)
const ALPHA_THRESHOLD = 10;         // Ngưỡng alpha xác định pixel đục (foreground)
const WATERMARK_BOX_SIZE = 150;     // Vùng quét watermark góc dưới bên phải (150x150px)
const SEARCH_RATIO = 0.25;          // Vùng tìm rãnh cắt ±25% độ rộng 1 frame quanh điểm ước lượng
const PADDING = 4;                  // Padding 4px xung quanh canvas chuẩn trước khi thu nhỏ
const SUPPORTED_EXT_REGEX = /\.(png|jpe?g|webp)$/i;

// ============================================================================
// TIỆN ÍCH PARSE THAM SỐ, TÊN FILE & CẤU HÌNH ENTITY
// ============================================================================

/**
 * Parse tham số dòng lệnh:
 *   node split_anim.js <frameCount> <targetHeight>
 * Hỗ trợ thêm cờ tùy chọn: --frames=<N>, --height=<H> / --target-height=<H>
 */
function parseCliOptions(argv) {
    let frameCount = DEFAULT_FRAME_COUNT;
    let targetHeight = DEFAULT_TARGET_HEIGHT;
    const positionalNumbers = [];

    for (const arg of argv.slice(2)) {
        if (/^\d+$/.test(arg)) {
            const n = parseInt(arg, 10);
            if (n > 0) positionalNumbers.push(n);
        } else if (arg.startsWith('--frames=')) {
            const n = parseInt(arg.slice('--frames='.length), 10);
            if (Number.isFinite(n) && n > 0) frameCount = n;
        } else if (arg.startsWith('--height=')) {
            const h = parseInt(arg.slice('--height='.length), 10);
            if (Number.isFinite(h) && h > 0) targetHeight = h;
        } else if (arg.startsWith('--target-height=')) {
            const h = parseInt(arg.slice('--target-height='.length), 10);
            if (Number.isFinite(h) && h > 0) targetHeight = h;
        }
    }

    if (positionalNumbers.length >= 1) frameCount = positionalNumbers[0];
    if (positionalNumbers.length >= 2) targetHeight = positionalNumbers[1];

    return { frameCount, targetHeight };
}

/**
 * Chuẩn hóa chuỗi thành dạng snake_case ASCII sạch (bỏ dấu tiếng Việt, chữ thường).
 */
function sanitizeSlug(raw) {
    return String(raw || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/đ/g, 'd')
        .replace(/Đ/g, 'D')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '');
}

/**
 * Phân tích tên file theo cú pháp <entity_id>_<action>.<ext>
 * (tách bằng dấu gạch dưới "_" cuối cùng).
 * Ví dụ:
 *   "dao_yeu_idle.png"   -> { entityId: "dao_yeu", action: "idle" }
 *   "sam_yeu_skill.webp" -> { entityId: "sam_yeu", action: "skill" }
 */
function parseEntityAndAction(fileName) {
    const rawBaseName = path.basename(fileName, path.extname(fileName));
    const cleaned = sanitizeSlug(rawBaseName);
    const lastUnderscore = cleaned.lastIndexOf('_');

    if (lastUnderscore <= 0 || lastUnderscore >= cleaned.length - 1) {
        return null;
    }

    const entityId = cleaned.slice(0, lastUnderscore);
    const action = cleaned.slice(lastUnderscore + 1);
    return { entityId, action };
}

/**
 * Tự động tạo tên hiển thị viết hoa chữ cái đầu mỗi từ từ entity_id.
 * Ví dụ: "dao_yeu" -> "Dao Yeu", "sam_yeu" -> "Sam Yeu"
 */
function formatEntityDisplayName(entityId) {
    return String(entityId || '')
        .split('_')
        .filter(Boolean)
        .map(word => word.charAt(0).toUpperCase() + word.slice(1))
        .join(' ');
}

/**
 * Tự động sinh mới hoặc cập nhật gộp file entity_config.json trong thư mục cut_anim/<entity_id>/
 */
function updateEntityConfig(entityDir, entityId, processedActions) {
    const configPath = path.join(entityDir, 'entity_config.json');
    let existing = {};

    if (fs.existsSync(configPath)) {
        try {
            const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                existing = parsed;
            }
        } catch (err) {
            console.warn(` -> Cảnh báo: Không đọc được ${configPath} cũ (${err.message}), sẽ tạo mới.`);
        }
    }

    const existingActions = Array.isArray(existing.actions)
        ? existing.actions.filter(a => typeof a === 'string' && a.trim().length > 0)
        : [];

    const mergedActions = [...existingActions];
    for (const action of processedActions) {
        if (!mergedActions.includes(action)) {
            mergedActions.push(action);
        }
    }

    const config = {
        ...existing,
        id: entityId,
        name: existing.name || formatEntityDisplayName(entityId),
        format: 'phaser_atlas',
        actions: mergedActions,
        directional: typeof existing.directional === 'boolean' ? existing.directional : false,
    };

    fs.writeFileSync(configPath, JSON.stringify(config, null, 2) + '\n', 'utf8');
    return config;
}

function isSimilarColor(r1, g1, b1, bg, tolerance) {
    return (
        Math.abs(r1 - bg.r) <= tolerance &&
        Math.abs(g1 - bg.g) <= tolerance &&
        Math.abs(b1 - bg.b) <= tolerance
    );
}

// ============================================================================
// BƯỚC 1: TIỀN XỬ LÝ - FLOOD-FILL XÓA NỀN TỪ 4 CẠNH + XÓA WATERMARK GÓC DƯỚI PHẢI
// ============================================================================
function detectBorderBgColor(data, width, height) {
    let total = 0;
    let transparent = 0;
    const buckets = new Map();

    const sample = (x, y) => {
        const p = (y * width + x) * 4;
        total++;
        if (data[p + 3] <= ALPHA_THRESHOLD) {
            transparent++;
            return;
        }
        const r = data[p], g = data[p + 1], b = data[p + 2];
        const key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
        let entry = buckets.get(key);
        if (!entry) {
            entry = { count: 0, sumR: 0, sumG: 0, sumB: 0 };
            buckets.set(key, entry);
        }
        entry.count++;
        entry.sumR += r;
        entry.sumG += g;
        entry.sumB += b;
    };

    for (let x = 0; x < width; x++) {
        sample(x, 0);
        sample(x, height - 1);
    }
    for (let y = 1; y < height - 1; y++) {
        sample(0, y);
        sample(width - 1, y);
    }

    if (total === 0 || transparent / total > 0.5) return null;

    let best = null;
    for (const entry of buckets.values()) {
        if (!best || entry.count > best.count) best = entry;
    }
    if (!best) return null;

    return {
        r: Math.round(best.sumR / best.count),
        g: Math.round(best.sumG / best.count),
        b: Math.round(best.sumB / best.count),
    };
}

/**
 * Flood-Fill BFS từ 4 cạnh ảnh để xóa nền (tolerance = 25) thành trong suốt (alpha = 0).
 * Đồng thời đục sạch các túi nền xám phẳng bị kẹt kín bên trong vòng rễ/chân/tay.
 */
function removeBackgroundFloodFill(image, tolerance) {
    const { width, height, data } = image.bitmap;
    const bgColor = detectBorderBgColor(data, width, height);
    if (!bgColor) {
        return { bgColor: null, innerHolesRemoved: 0 };
    }

    const total = width * height;
    const visited = new Uint8Array(total);
    const queue = new Int32Array(total * 2);
    let head = 0;
    let tail = 0;

    const tryPush = (x, y) => {
        if (x < 0 || x >= width || y < 0 || y >= height) return;
        const idx = y * width + x;
        if (visited[idx]) return;
        visited[idx] = 1;

        const p = idx * 4;
        if (data[p + 3] <= ALPHA_THRESHOLD || isSimilarColor(data[p], data[p + 1], data[p + 2], bgColor, tolerance)) {
            data[p + 3] = 0;
            queue[tail++] = x;
            queue[tail++] = y;
        }
    };

    for (let x = 0; x < width; x++) {
        tryPush(x, 0);
        tryPush(x, height - 1);
    }
    for (let y = 1; y < height - 1; y++) {
        tryPush(0, y);
        tryPush(width - 1, y);
    }

    while (head < tail) {
        const x = queue[head++];
        const y = queue[head++];
        tryPush(x + 1, y);
        tryPush(x - 1, y);
        tryPush(x, y + 1);
        tryPush(x, y - 1);
    }

    // Đục các lỗ nền khép kín bị kẹt bên trong rễ/vũ khí (chỉ xóa cụm phẳng khớp sát màu nền)
    let innerHolesRemoved = 0;
    const holeVis = new Uint8Array(total);
    const strictTolSq = 10 * 10;
    const contrastSq = 24 * 24;

    for (let y = 1; y < height - 1; y++) {
        for (let x = 1; x < width - 1; x++) {
            const startIdx = y * width + x;
            if (data[startIdx * 4 + 3] <= ALPHA_THRESHOLD || holeVis[startIdx]) continue;
            const sp = startIdx * 4;
            const dr0 = data[sp] - bgColor.r;
            const dg0 = data[sp + 1] - bgColor.g;
            const db0 = data[sp + 2] - bgColor.b;
            if (dr0 * dr0 + dg0 * dg0 + db0 * db0 > strictTolSq) continue;

            let h = 0, t = 0;
            holeVis[startIdx] = 1;
            queue[t++] = x;
            queue[t++] = y;
            const pixels = [];
            let sumR = 0, sumG = 0, sumB = 0;
            let borderTotal = 0, borderContrast = 0;

            while (h < t) {
                const cx = queue[h++];
                const cy = queue[h++];
                const ci = cy * width + cx;
                pixels.push(ci);
                const cp = ci * 4;
                sumR += data[cp];
                sumG += data[cp + 1];
                sumB += data[cp + 2];

                const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1]];
                for (let d = 0; d < 4; d++) {
                    const nx = cx + dirs[d][0];
                    const ny = cy + dirs[d][1];
                    if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;
                    const ni = ny * width + nx;
                    const np = ni * 4;
                    if (data[np + 3] <= ALPHA_THRESHOLD) continue;
                    const dr = data[np] - bgColor.r;
                    const dg = data[np + 1] - bgColor.g;
                    const db = data[np + 2] - bgColor.b;
                    const dSq = dr * dr + dg * dg + db * db;
                    if (dSq <= strictTolSq) {
                        if (!holeVis[ni]) {
                            holeVis[ni] = 1;
                            queue[t++] = nx;
                            queue[t++] = ny;
                        }
                    } else {
                        borderTotal++;
                        if (dSq >= contrastSq) borderContrast++;
                    }
                }
            }

            if (pixels.length < 6) continue;
            const mR = sumR / pixels.length;
            const mG = sumG / pixels.length;
            const mB = sumB / pixels.length;
            const meanDist = Math.hypot(mR - bgColor.r, mG - bgColor.g, mB - bgColor.b);
            let varSum = 0;
            for (let i = 0; i < pixels.length; i++) {
                const p = pixels[i] * 4;
                varSum += (data[p] - mR) ** 2 + (data[p + 1] - mG) ** 2 + (data[p + 2] - mB) ** 2;
            }
            const stdDev = Math.sqrt(varSum / pixels.length);
            const contrastRatio = borderTotal > 0 ? borderContrast / borderTotal : 0;

            if (meanDist <= 8 && stdDev <= 7 && contrastRatio >= 0.45) {
                innerHolesRemoved++;
                for (let i = 0; i < pixels.length; i++) {
                    data[pixels[i] * 4 + 3] = 0;
                }
            }
        }
    }

    return { bgColor, innerHolesRemoved };
}

/**
 * Quét vùng 150x150px ở góc dưới bên phải, gom trọn mọi cụm pixel liên thông chạm vào vùng này
 * và xóa hoàn toàn các cụm watermark/ngôi sao AI cô lập khỏi hàng nhân vật chính
 * TRƯỚC KHI tính toán vùng nội dung [sheetMinX, sheetMaxX].
 */
function removeBottomRightWatermark(image) {
    const { width, height, data } = image.bitmap;
    const total = width * height;
    const boxW = Math.min(WATERMARK_BOX_SIZE, Math.floor(width * 0.25));
    const boxH = Math.min(WATERMARK_BOX_SIZE, Math.floor(height * 0.30));
    const startX = Math.max(0, width - boxW);
    const startY = Math.max(0, height - boxH);

    const visited = new Uint8Array(total);
    const queue = new Int32Array(total * 2);
    const removedClusters = [];

    for (let y = startY; y < height; y++) {
        for (let x = startX; x < width; x++) {
            const startIdx = y * width + x;
            if (data[startIdx * 4 + 3] <= ALPHA_THRESHOLD || visited[startIdx]) continue;

            // Flood-fill 8-connected để lấy trọn vẹn cả cụm (kể cả đầu mũi sao nhô ra ngoài vài pixel)
            let head = 0;
            let tail = 0;
            visited[startIdx] = 1;
            queue[tail++] = x;
            queue[tail++] = y;

            const pixels = [];
            let minX = x, maxX = x, minY = y, maxY = y;

            while (head < tail) {
                const cx = queue[head++];
                const cy = queue[head++];
                const ci = cy * width + cx;
                pixels.push(ci);

                if (cx < minX) minX = cx;
                if (cx > maxX) maxX = cx;
                if (cy < minY) minY = cy;
                if (cy > maxY) maxY = cy;

                for (let dy = -1; dy <= 1; dy++) {
                    for (let dx = -1; dx <= 1; dx++) {
                        if (dx === 0 && dy === 0) continue;
                        const nx = cx + dx;
                        const ny = cy + dy;
                        if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;
                        const ni = ny * width + nx;
                        if (data[ni * 4 + 3] > ALPHA_THRESHOLD && !visited[ni]) {
                            visited[ni] = 1;
                            queue[tail++] = nx;
                            queue[tail++] = ny;
                        }
                    }
                }
            }

            const w = maxX - minX + 1;
            const h = maxY - minY + 1;
            const area = pixels.length;

            // Chỉ xóa nếu là cụm nhỏ cô lập nằm gọn ở góc dưới phải (tách biệt hẳn với thân nhân vật chính)
            const isIsolatedWatermark =
                area < 8000 &&
                w <= boxW + 20 &&
                h <= boxH + 20 &&
                minX >= Math.max(0, startX - 20) &&
                minY >= Math.max(0, startY - 20);

            if (isIsolatedWatermark) {
                for (let i = 0; i < pixels.length; i++) {
                    data[pixels[i] * 4 + 3] = 0;
                }
                removedClusters.push({ minX, maxX, minY, maxY, w, h, area });
            }
        }
    }

    return removedClusters;
}

// ============================================================================
// BƯỚC 2: VERTICAL PROJECTION VALLEY - TÌM RÃNH CẮT THÔNG MINH
// ============================================================================
function findSmartVerticalCuts(image, frameCount) {
    const { width, height, data } = image.bitmap;

    // 1. Tính biểu đồ mật độ pixel đục theo từng cột X (alpha > 10)
    const colDensity = new Int32Array(width);
    let sheetMinX = width;
    let sheetMaxX = -1;

    for (let x = 0; x < width; x++) {
        let count = 0;
        for (let y = 0; y < height; y++) {
            if (data[(y * width + x) * 4 + 3] > ALPHA_THRESHOLD) {
                count++;
            }
        }
        colDensity[x] = count;
        if (count > 0) {
            if (x < sheetMinX) sheetMinX = x;
            if (x > sheetMaxX) sheetMaxX = x;
        }
    }

    if (sheetMaxX < sheetMinX) {
        return null;
    }

    // 2. Chia vùng nội dung [sheetMinX, sheetMaxX] thành N khoảng ước lượng
    const activeWidth = sheetMaxX - sheetMinX + 1;
    const cellWidth = activeWidth / frameCount;
    const searchRadius = Math.max(1, Math.floor(cellWidth * SEARCH_RATIO));

    const cuts = [sheetMinX];
    const cutDetails = [];

    // 3. Tại mỗi ranh giới, quét vùng ±25% chiều rộng 1 frame để tìm cột có mật độ nhỏ nhất (valley)
    for (let i = 1; i < frameCount; i++) {
        const estX = Math.round(sheetMinX + i * cellWidth);
        const searchStart = Math.max(cuts[i - 1] + 1, estX - searchRadius);
        const searchEnd = Math.min(sheetMaxX - 1, estX + searchRadius);

        let minDensity = Infinity;
        for (let x = searchStart; x <= searchEnd; x++) {
            if (colDensity[x] < minDensity) {
                minDensity = colDensity[x];
            }
        }

        // Nếu nhiều cột cùng đạt mật độ tối thiểu (vd: khoảng trống 0px rộng),
        // chọn tâm của đoạn rãnh gần điểm ước lượng nhất
        let bestX = estX;
        let bestDist = Infinity;
        let x = searchStart;
        while (x <= searchEnd) {
            if (colDensity[x] === minDensity) {
                const runStart = x;
                while (x + 1 <= searchEnd && colDensity[x + 1] === minDensity) x++;
                const runMid = Math.floor((runStart + x) / 2);
                const distToEst = Math.abs(runMid - estX);
                if (distToEst < bestDist) {
                    bestDist = distToEst;
                    bestX = runMid;
                }
            }
            x++;
        }

        cuts.push(bestX);
        cutDetails.push({ estX, cutX: bestX, minDensity, searchStart, searchEnd });
    }

    cuts.push(sheetMaxX + 1);
    return { sheetMinX, sheetMaxX, activeWidth, cellWidth, cuts, cutDetails, colDensity };
}

/**
 * Tách N frame dựa trên các rãnh Vertical Projection `cuts`.
 * Kết hợp kiểm tra thành phần liên thông (4-connected) để bảo toàn phần rễ/vũ khí
 * vươn nhẹ qua rãnh cắt khi vẫn tách biệt với frame bên cạnh; nếu 2 nhân vật dính vào nhau
 * thì cắt chuẩn theo rãnh minimum density valley.
 */
function extractFramesByCuts(image, cuts, frameCount) {
    const { width, height, data } = image.bitmap;
    const total = width * height;
    const visited = new Uint8Array(total);
    const queue = new Int32Array(total * 2);

    const framePixels = Array.from({ length: frameCount }, () => []);

    const getSliceIndex = (x) => {
        for (let i = 0; i < frameCount; i++) {
            if (x >= cuts[i] && x < cuts[i + 1]) return i;
        }
        return x < cuts[0] ? 0 : frameCount - 1;
    };

    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const startIdx = y * width + x;
            if (data[startIdx * 4 + 3] <= ALPHA_THRESHOLD || visited[startIdx]) continue;

            let head = 0;
            let tail = 0;
            visited[startIdx] = 1;
            queue[tail++] = x;
            queue[tail++] = y;

            const compPixels = [];
            const sliceCounts = new Int32Array(frameCount);

            while (head < tail) {
                const cx = queue[head++];
                const cy = queue[head++];
                const ci = cy * width + cx;
                compPixels.push(ci);
                sliceCounts[getSliceIndex(cx)]++;

                if (cx + 1 < width && data[(ci + 1) * 4 + 3] > ALPHA_THRESHOLD && !visited[ci + 1]) {
                    visited[ci + 1] = 1; queue[tail++] = cx + 1; queue[tail++] = cy;
                }
                if (cx - 1 >= 0 && data[(ci - 1) * 4 + 3] > ALPHA_THRESHOLD && !visited[ci - 1]) {
                    visited[ci - 1] = 1; queue[tail++] = cx - 1; queue[tail++] = cy;
                }
                if (cy + 1 < height && data[(ci + width) * 4 + 3] > ALPHA_THRESHOLD && !visited[ci + width]) {
                    visited[ci + width] = 1; queue[tail++] = cx; queue[tail++] = cy + 1;
                }
                if (cy - 1 >= 0 && data[(ci - width) * 4 + 3] > ALPHA_THRESHOLD && !visited[ci - width]) {
                    visited[ci - width] = 1; queue[tail++] = cx; queue[tail++] = cy - 1;
                }
            }

            // Bỏ qua bụi nhiễu siêu nhỏ (< 8 pixel)
            if (compPixels.length < 8) continue;

            let dominantSlice = 0;
            let maxCount = 0;
            for (let i = 0; i < frameCount; i++) {
                if (sliceCounts[i] > maxCount) {
                    maxCount = sliceCounts[i];
                    dominantSlice = i;
                }
            }

            const dominanceRatio = maxCount / compPixels.length;
            if (dominanceRatio >= 0.70) {
                const target = framePixels[dominantSlice];
                for (let k = 0; k < compPixels.length; k++) {
                    target.push(compPixels[k]);
                }
            } else {
                for (let k = 0; k < compPixels.length; k++) {
                    const idx = compPixels[k];
                    const px = idx % width;
                    framePixels[getSliceIndex(px)].push(idx);
                }
            }
        }
    }

    // Trim sát viền từng frame
    const trimmedFrames = [];
    for (let i = 0; i < frameCount; i++) {
        const pixels = framePixels[i];
        if (pixels.length === 0) continue;

        let minX = width, maxX = -1, minY = height, maxY = -1;
        for (let k = 0; k < pixels.length; k++) {
            const idx = pixels[k];
            const px = idx % width;
            const py = (idx - px) / width;
            if (px < minX) minX = px;
            if (px > maxX) maxX = px;
            if (py < minY) minY = py;
            if (py > maxY) maxY = py;
        }

        const w = maxX - minX + 1;
        const h = maxY - minY + 1;
        trimmedFrames.push({ index: i, pixels, minX, maxX, minY, maxY, w, h });
    }

    return trimmedFrames;
}

// ============================================================================
// BƯỚC 3: CHUẨN HÓA TÂM CHÂN, NEAREST-NEIGHBOR DOWNSCALE & XUẤT PHASER 3 ATLAS
// ============================================================================
async function processAnimSheet(filePath, entityDir, entityId, actionName, frameCount, targetHeight) {
    const fileName = path.basename(filePath);
    console.log(`\n[${entityId}/${actionName}] Đang xử lý "${fileName}" (N=${frameCount}, targetHeight=${targetHeight}px)...`);

    const image = await Jimp.read(filePath);
    const { width, data } = image.bitmap;

    // 1. Tiền xử lý: xóa nền từ 4 cạnh (tolerance = 25) & xóa cụm watermark góc dưới phải (150x150px)
    const { bgColor, innerHolesRemoved } = removeBackgroundFloodFill(image, COLOR_TOLERANCE);
    const removedWatermarks = removeBottomRightWatermark(image);

    if (bgColor) {
        console.log(
            ` -> Đã xóa nền RGB(${bgColor.r}, ${bgColor.g}, ${bgColor.b}) (tolerance=${COLOR_TOLERANCE})` +
            (innerHolesRemoved > 0 ? ` | Đục ${innerHolesRemoved} lỗ nền kín` : '')
        );
    }
    if (removedWatermarks.length > 0) {
        for (const wm of removedWatermarks) {
            console.log(
                ` -> Đã xóa watermark góc dưới phải (${wm.w}x${wm.h}px, ${wm.area}px² tại x=${wm.minX}..${wm.maxX}, y=${wm.minY}..${wm.maxY})`
            );
        }
    }

    // 2. Tìm rãnh cắt thông minh bằng Vertical Projection Valley
    const proj = findSmartVerticalCuts(image, frameCount);
    if (!proj) {
        console.warn(` -> Cảnh báo: Không tìm thấy nội dung nhân vật trong "${fileName}". Bỏ qua.`);
        return false;
    }

    console.log(
        ` -> Vùng nội dung: x=[${proj.sheetMinX}..${proj.sheetMaxX}] (${proj.activeWidth}px) | ` +
        `Các rãnh cắt tối ưu: [${proj.cutDetails.map(c => `${c.cutX}(d=${c.minDensity})`).join(', ')}]`
    );

    const trimmedFrames = extractFramesByCuts(image, proj.cuts, frameCount);
    if (trimmedFrames.length === 0) {
        console.warn(` -> Cảnh báo: Không trích xuất được frame nào từ "${fileName}". Bỏ qua.`);
        return false;
    }

    // 3. Tính kích thước bao lớn nhất (maxW, maxH) + padding 4px mỗi chiều
    let maxW = 0;
    let maxH = 0;
    for (const f of trimmedFrames) {
        if (f.w > maxW) maxW = f.w;
        if (f.h > maxH) maxH = f.h;
    }

    const canvasW = maxW + PADDING * 2;
    const canvasH = maxH + PADDING * 2;

    // Tính kích thước đích sau khi đồng bộ mật độ pixel về đúng targetHeight (giữ nguyên tỷ lệ rộng/cao)
    const scaledH = targetHeight;
    const scaledW = Math.max(1, Math.round((canvasW / canvasH) * scaledH));

    // Tạo ảnh Texture Atlas ghép ngang toàn bộ frame đã chuẩn hóa & thu nhỏ (không xuất file frame lẻ)
    const atlasImageName = `${actionName}_atlas.png`;
    const atlasJsonName = `${actionName}_atlas.json`;
    const atlasWidth = scaledW * trimmedFrames.length;
    const atlasHeight = scaledH;
    const atlasImage = new Jimp({ width: atlasWidth, height: atlasHeight, color: 0x00000000 });
    const atlasData = atlasImage.bitmap.data;

    const atlasFrames = {};

    for (let i = 0; i < trimmedFrames.length; i++) {
        const f = trimmedFrames[i];
        const frameCanvas = new Jimp({ width: canvasW, height: canvasH, color: 0x00000000 });
        const dst = frameCanvas.bitmap.data;

        // Căn giữa ngang (center X) & căn sát đáy (bottom Y, giữ padding 4px dưới chân)
        const pasteX = Math.floor((canvasW - f.w) / 2);
        const pasteY = canvasH - PADDING - f.h;

        for (let k = 0; k < f.pixels.length; k++) {
            const srcIdx = f.pixels[k];
            const sx = srcIdx % width;
            const sy = (srcIdx - sx) / width;

            const dx = pasteX + (sx - f.minX);
            const dy = pasteY + (sy - f.minY);
            if (dx < 0 || dx >= canvasW || dy < 0 || dy >= canvasH) continue;

            const sp = srcIdx * 4;
            const dp = (dy * canvasW + dx) * 4;
            dst[dp] = data[sp];
            dst[dp + 1] = data[sp + 1];
            dst[dp + 2] = data[sp + 2];
            dst[dp + 3] = data[sp + 3];
        }

        // Thu nhỏ bằng NearestNeighbor về đúng targetHeight để giữ sắc nét cạnh pixel art
        if (canvasW !== scaledW || canvasH !== scaledH) {
            frameCanvas.resize({
                w: scaledW,
                h: scaledH,
                mode: ResizeStrategy.NEAREST_NEIGHBOR,
            });
        }

        // Chép frame đã thu nhỏ trực tiếp vào ảnh atlas
        const atlasOffsetX = i * scaledW;
        const resizedData = frameCanvas.bitmap.data;
        const rowBytes = scaledW * 4;
        for (let row = 0; row < scaledH; row++) {
            const srcStart = row * rowBytes;
            const dstStart = (row * atlasWidth + atlasOffsetX) * 4;
            atlasData.set(resizedData.subarray(srcStart, srcStart + rowBytes), dstStart);
        }

        const frameKey = `${actionName}_frame_${String(i + 1).padStart(2, '0')}`;

        // Định dạng chuẩn Phaser 3 Texture Atlas (JSON Hash) với tâm chân pivot (0.5, 1)
        atlasFrames[frameKey] = {
            frame: { x: atlasOffsetX, y: 0, w: scaledW, h: scaledH },
            rotated: false,
            trimmed: false,
            spriteSourceSize: { x: 0, y: 0, w: scaledW, h: scaledH },
            sourceSize: { w: scaledW, h: scaledH },
            pivot: { x: 0.5, y: 1 },
        };
    }

    // Xuất ảnh atlas và file JSON chuẩn Phaser 3 vào cut_anim/<entity_id>/
    await atlasImage.write(path.join(entityDir, atlasImageName));

    const atlasJson = {
        frames: atlasFrames,
        meta: {
            app: 'split_anim.js',
            version: '2.0',
            image: atlasImageName,
            format: 'RGBA8888',
            size: { w: atlasWidth, h: atlasHeight },
            scale: '1',
        },
    };
    fs.writeFileSync(path.join(entityDir, atlasJsonName), JSON.stringify(atlasJson, null, 2) + '\n', 'utf8');

    console.log(
        ` -> Thành công: ${trimmedFrames.length} frame | Gốc ${canvasW}x${canvasH}px -> ` +
        `Chuẩn ${scaledW}x${scaledH}px (NearestNeighbor) | Atlas ${atlasWidth}x${atlasHeight}px -> ` +
        `cut_anim/${entityId}/${atlasImageName} & ${atlasJsonName}`
    );
    return true;
}

// ============================================================================
// ĐIỀU PHỐI BATCH PROCESSOR: QUÉT raw_anim -> GOM NHÓM THEO entity_id -> cut_anim
// ============================================================================
async function run() {
    const { frameCount, targetHeight } = parseCliOptions(process.argv);

    if (!fs.existsSync(INPUT_DIR)) fs.mkdirSync(INPUT_DIR, { recursive: true });
    if (!fs.existsSync(OUTPUT_DIR)) fs.mkdirSync(OUTPUT_DIR, { recursive: true });

    try {
        const files = fs.readdirSync(INPUT_DIR)
            .filter(f => SUPPORTED_EXT_REGEX.test(f))
            .sort((a, b) => a.localeCompare(b));

        if (files.length === 0) {
            console.log(`Thư mục "${INPUT_DIR}" đang trống! Hãy đặt ảnh <entity_id>_<action>.png vào đây rồi chạy lại.`);
            return;
        }

        console.log(
            `=== Bắt đầu xử lý hàng loạt (${files.length} file) | ` +
            `frameCount=${frameCount}, targetHeight=${targetHeight}px ===`
        );

        // Gom nhóm các file theo entity_id
        const entityGroups = new Map();
        const skippedFiles = [];

        for (const file of files) {
            const parsed = parseEntityAndAction(file);
            if (!parsed) {
                skippedFiles.push(file);
                continue;
            }
            const { entityId, action } = parsed;
            if (!entityGroups.has(entityId)) {
                entityGroups.set(entityId, []);
            }
            entityGroups.get(entityId).push({ file, action });
        }

        if (skippedFiles.length > 0) {
            for (const f of skippedFiles) {
                console.warn(`Cảnh báo: Bỏ qua "${f}" vì không đúng cú pháp <entity_id>_<action>.<ext>`);
            }
        }

        let totalProcessed = 0;

        for (const [entityId, items] of entityGroups.entries()) {
            const entityDir = path.join(OUTPUT_DIR, entityId);
            if (!fs.existsSync(entityDir)) {
                fs.mkdirSync(entityDir, { recursive: true });
            }

            // Ưu tiên sắp xếp "idle" lên trước nếu có, các action còn lại theo thứ tự chữ cái
            items.sort((a, b) => {
                if (a.action === 'idle' && b.action !== 'idle') return -1;
                if (b.action === 'idle' && a.action !== 'idle') return 1;
                return a.action.localeCompare(b.action);
            });

            const succeededActions = [];
            for (const item of items) {
                const filePath = path.join(INPUT_DIR, item.file);
                const ok = await processAnimSheet(
                    filePath,
                    entityDir,
                    entityId,
                    item.action,
                    frameCount,
                    targetHeight
                );
                if (ok) {
                    succeededActions.push(item.action);
                    totalProcessed++;
                }
            }

            if (succeededActions.length > 0) {
                const config = updateEntityConfig(entityDir, entityId, succeededActions);
                console.log(
                    `\n[${entityId}] Đã cập nhật cut_anim/${entityId}/entity_config.json ` +
                    `(name="${config.name}", actions=[${config.actions.join(', ')}])`
                );
            }
        }

        console.log(
            `\n=== Hoàn tất! Đã xử lý ${totalProcessed} bộ animation thuộc ${entityGroups.size} thực thể. ===`
        );
    } catch (err) {
        console.error('Lỗi khi chạy script:', err);
        process.exitCode = 1;
    }
}

if (require.main === module) {
    run();
}

module.exports = {
    parseCliOptions,
    sanitizeSlug,
    parseEntityAndAction,
    formatEntityDisplayName,
    updateEntityConfig,
    removeBackgroundFloodFill,
    removeBottomRightWatermark,
    findSmartVerticalCuts,
    extractFramesByCuts,
    processAnimSheet,
    run,
};
