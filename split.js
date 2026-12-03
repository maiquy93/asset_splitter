const { Jimp } = require('jimp');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

// ============================================================================
// CẤU HÌNH THƯ MỤC & THAM SỐ TÁCH NỀN HYBRID (AI SEGMENTATION + #808080 PHYSICS)
// ============================================================================
function getCliArg(prefix) {
    const found = process.argv.slice(2).find(a => a.startsWith(prefix));
    return found ? found.slice(prefix.length) : null;
}

const INPUT_DIR = path.resolve(getCliArg('--in=') || path.join(__dirname, 'raw_images'));   // Nơi bỏ ảnh tải từ Google Flow vào
const OUTPUT_DIR = path.resolve(getCliArg('--out=') || path.join(__dirname, 'cut_assets')); // Nơi xuất ra từng file PNG lẻ
const MODEL_CACHE_DIR = path.join(__dirname, '.cache');                                     // Cache model AI nội bộ chạy offline
const DEBUG_PREVIEW = process.argv.includes('--debug-preview');
const PREVIEW_DIR = path.resolve(getCliArg('--preview-out=') || path.join(__dirname, 'debug_preview'));

// Chế độ tách nền: mặc định 'ai' (RMBG-1.4 + Physics #808080 Decontamination), '--mode=fast' để fallback thuần JS
const MODE_ARG = (getCliArg('--mode=') || 'ai').toLowerCase();
const USE_FAST_MODE = MODE_ARG === 'fast';
const AI_MODEL_ID = 'briaai/RMBG-1.4';

// Kích thước tối thiểu (pixel) để lọc bỏ các hạt bụi nhiễu nhỏ
const MIN_OBJECT_SIZE = 24;
// Ngưỡng alpha để nhận diện pixel thuộc vật thể khi gom cụm
const COMPONENT_ALPHA_THRESHOLD = 12;
// Tự động bỏ qua watermark ngôi sao 4 cánh ở góc dưới bên phải ảnh Google Flow / Gemini
const FILTER_FLOW_WATERMARK = !process.argv.includes('--keep-watermark');

// Tham số nâng cao cho bộ tách nền Hybrid AI & Alpha Matting vật lý
const CONFIG = {
    // Độ mạnh nhận diện màu nền (1.0 = tự động chuẩn; tăng 1.2 nếu nền nhiễu nặng, giảm 0.8 nếu vật thể tiệp màu nền)
    sensitivity: parseFloat(getCliArg('--sensitivity=')) || 1.0,
    // Bán kính vùng làm mịn alpha theo cấu trúc ảnh gốc (Color Guided Filter - bám chặt sợi tóc 1px)
    guidedRadius: 2,
    // Hệ số chính quy Guided Filter (nhỏ -> bám chặt sợi tóc 1px, giữ cạnh sắc nét)
    guidedEps: 0.00025,
    // Độ mạnh khử ám màu nền ở viền bán trong suốt (Color Decontamination cho chế độ fast)
    decontaminateLambda: 0.25,
    // Cho phép tự động đục các lỗ nền kín nằm gọn bên trong nhân vật (khe nách, khe tay, kẽ tóc ở chế độ fast)
    removeEnclosedHoles: !process.argv.includes('--no-holes'),
};

if (!fs.existsSync(INPUT_DIR)) fs.mkdirSync(INPUT_DIR, { recursive: true });
if (!fs.existsSync(OUTPUT_DIR)) fs.mkdirSync(OUTPUT_DIR, { recursive: true });
if (DEBUG_PREVIEW && !fs.existsSync(PREVIEW_DIR)) fs.mkdirSync(PREVIEW_DIR, { recursive: true });

// ============================================================================
// TIỆN ÍCH TOÁN HỌC & KHÔNG GIAN MÀU
// ============================================================================

function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v;
}

/**
 * Tính độ lệch màu theo không gian Độ sáng (Y) và Sắc độ (C - vuông góc với trục xám).
 * Việc tách riêng dY và dC giúp không bao giờ ăn nhầm vào vải xanh/ngọc/vàng có cùng độ sáng với nền xám.
 */
function calcLumaChromaDiff(r, g, b, br, bg, bb) {
    const dr = r - br;
    const dg = g - bg;
    const db = b - bb;
    const dy = 0.299 * dr + 0.587 * dg + 0.114 * db;
    const cr = dr - dy;
    const cg = dg - dy;
    const cb = db - dy;
    const dc = Math.sqrt(cr * cr + cg * cg + cb * cb);
    const euc = Math.sqrt(dr * dr + dg * dg + db * db);
    return { dy, dc, euc };
}

/**
 * Giải hệ phương trình tuyến tính NxN bằng khử Gauss có chọn phần tử trụ (partial pivoting).
 */
function solveLinearSystem(A, b) {
    const n = b.length;
    const M = A.map((row, i) => [...row, b[i]]);

    for (let col = 0; col < n; col++) {
        let pivot = col;
        let maxAbs = Math.abs(M[col][col]);
        for (let row = col + 1; row < n; row++) {
            const v = Math.abs(M[row][col]);
            if (v > maxAbs) {
                maxAbs = v;
                pivot = row;
            }
        }
        if (maxAbs < 1e-10) return null;
        if (pivot !== col) {
            const tmp = M[col];
            M[col] = M[pivot];
            M[pivot] = tmp;
        }
        const diag = M[col][col];
        for (let row = col + 1; row < n; row++) {
            const factor = M[row][col] / diag;
            for (let k = col; k <= n; k++) {
                M[row][k] -= factor * M[col][k];
            }
        }
    }

    const x = new Float64Array(n);
    for (let row = n - 1; row >= 0; row--) {
        let sum = M[row][n];
        for (let k = row + 1; k < n; k++) {
            sum -= M[row][k] * x[k];
        }
        x[row] = sum / M[row][row];
    }
    return x;
}

/**
 * Biến đổi khoảng cách Euclid chính xác O(W*H) (Felzenszwalb & Huttenlocher).
 * Trả về mảng khoảng cách Euclid từ mỗi pixel tới pixel gần nhất có mask[i] === targetVal.
 */
function computeDistanceTransform(mask, width, height, targetVal) {
    const INF = 1e12;
    const total = width * height;
    const f = new Float32Array(total);
    for (let i = 0; i < total; i++) {
        f[i] = mask[i] === targetVal ? 0 : INF;
    }

    const maxDim = Math.max(width, height);
    const v = new Int32Array(maxDim);
    const z = new Float32Array(maxDim + 1);
    const line = new Float32Array(maxDim);
    const out = new Float32Array(maxDim);

    function edt1d(n) {
        let k = 0;
        v[0] = 0;
        z[0] = -INF;
        z[1] = INF;
        for (let q = 1; q < n; q++) {
            let s;
            while (true) {
                const r = v[k];
                s = ((line[q] + q * q) - (line[r] + r * r)) / (2 * (q - r));
                if (s <= z[k]) {
                    k--;
                } else {
                    break;
                }
            }
            k++;
            v[k] = q;
            z[k] = s;
            z[k + 1] = INF;
        }
        k = 0;
        for (let q = 0; q < n; q++) {
            while (z[k + 1] < q) k++;
            const d = q - v[k];
            out[q] = d * d + line[v[k]];
        }
    }

    // Pass 1: Theo cột
    for (let x = 0; x < width; x++) {
        for (let y = 0; y < height; y++) line[y] = f[y * width + x];
        edt1d(height);
        for (let y = 0; y < height; y++) f[y * width + x] = out[y];
    }

    // Pass 2: Theo hàng
    for (let y = 0; y < height; y++) {
        const rowOff = y * width;
        for (let x = 0; x < width; x++) line[x] = f[rowOff + x];
        edt1d(width);
        for (let x = 0; x < width; x++) f[rowOff + x] = Math.sqrt(out[x]);
    }

    return f;
}

/**
 * Lọc hộp nhanh O(W*H) độc lập bán kính r (dùng cho Color Guided Image Filter).
 */
function boxFilter(src, width, height, r, tmp, dst) {
    // Ngang
    for (let y = 0; y < height; y++) {
        const row = y * width;
        let sum = 0;
        let count = 0;
        const initEnd = Math.min(width - 1, r);
        for (let x = 0; x <= initEnd; x++) {
            sum += src[row + x];
            count++;
        }
        for (let x = 0; x < width; x++) {
            tmp[row + x] = sum / count;
            const addX = x + r + 1;
            const remX = x - r;
            if (addX < width) {
                sum += src[row + addX];
                count++;
            }
            if (remX >= 0) {
                sum -= src[row + remX];
                count--;
            }
        }
    }
    // Dọc
    for (let x = 0; x < width; x++) {
        let sum = 0;
        let count = 0;
        const initEnd = Math.min(height - 1, r);
        for (let y = 0; y <= initEnd; y++) {
            sum += tmp[y * width + x];
            count++;
        }
        for (let y = 0; y < height; y++) {
            dst[y * width + x] = sum / count;
            const addY = y + r + 1;
            const remY = y - r;
            if (addY < height) {
                sum += tmp[addY * width + x];
                count++;
            }
            if (remY >= 0) {
                sum -= tmp[remY * width + x];
                count--;
            }
        }
    }
}

/**
 * Color Guided Image Filter (He et al., TPAMI 2013) - dẫn hướng 3 kênh RGB.
 * Giúp tinh chỉnh alpha khớp chính xác đến từng sợi tóc 1px, giữ cạnh sắc nét và triệt tiêu nhiễu lấm tấm.
 */
function colorGuidedFilter(data, alphaIn, width, height, r, eps) {
    const n = width * height;
    const inv255 = 1 / 255;

    const Ir = new Float32Array(n);
    const Ig = new Float32Array(n);
    const Ib = new Float32Array(n);
    for (let i = 0; i < n; i++) {
        const p = i * 4;
        Ir[i] = data[p] * inv255;
        Ig[i] = data[p + 1] * inv255;
        Ib[i] = data[p + 2] * inv255;
    }

    const tmp = new Float32Array(n);
    const buf = new Float32Array(n);

    const meanIr = new Float32Array(n);
    const meanIg = new Float32Array(n);
    const meanIb = new Float32Array(n);
    const meanP = new Float32Array(n);

    boxFilter(Ir, width, height, r, tmp, meanIr);
    boxFilter(Ig, width, height, r, tmp, meanIg);
    boxFilter(Ib, width, height, r, tmp, meanIb);
    boxFilter(alphaIn, width, height, r, tmp, meanP);

    const covIpR = new Float32Array(n);
    const covIpG = new Float32Array(n);
    const covIpB = new Float32Array(n);

    for (let i = 0; i < n; i++) buf[i] = Ir[i] * alphaIn[i];
    boxFilter(buf, width, height, r, tmp, covIpR);
    for (let i = 0; i < n; i++) covIpR[i] -= meanIr[i] * meanP[i];

    for (let i = 0; i < n; i++) buf[i] = Ig[i] * alphaIn[i];
    boxFilter(buf, width, height, r, tmp, covIpG);
    for (let i = 0; i < n; i++) covIpG[i] -= meanIg[i] * meanP[i];

    for (let i = 0; i < n; i++) buf[i] = Ib[i] * alphaIn[i];
    boxFilter(buf, width, height, r, tmp, covIpB);
    for (let i = 0; i < n; i++) covIpB[i] -= meanIb[i] * meanP[i];

    const varRR = new Float32Array(n);
    const varRG = new Float32Array(n);
    const varRB = new Float32Array(n);
    const varGG = new Float32Array(n);
    const varGB = new Float32Array(n);
    const varBB = new Float32Array(n);

    for (let i = 0; i < n; i++) buf[i] = Ir[i] * Ir[i];
    boxFilter(buf, width, height, r, tmp, varRR);
    for (let i = 0; i < n; i++) varRR[i] = varRR[i] - meanIr[i] * meanIr[i] + eps;

    for (let i = 0; i < n; i++) buf[i] = Ir[i] * Ig[i];
    boxFilter(buf, width, height, r, tmp, varRG);
    for (let i = 0; i < n; i++) varRG[i] -= meanIr[i] * meanIg[i];

    for (let i = 0; i < n; i++) buf[i] = Ir[i] * Ib[i];
    boxFilter(buf, width, height, r, tmp, varRB);
    for (let i = 0; i < n; i++) varRB[i] -= meanIr[i] * meanIb[i];

    for (let i = 0; i < n; i++) buf[i] = Ig[i] * Ig[i];
    boxFilter(buf, width, height, r, tmp, varGG);
    for (let i = 0; i < n; i++) varGG[i] = varGG[i] - meanIg[i] * meanIg[i] + eps;

    for (let i = 0; i < n; i++) buf[i] = Ig[i] * Ib[i];
    boxFilter(buf, width, height, r, tmp, varGB);
    for (let i = 0; i < n; i++) varGB[i] -= meanIg[i] * meanIb[i];

    for (let i = 0; i < n; i++) buf[i] = Ib[i] * Ib[i];
    boxFilter(buf, width, height, r, tmp, varBB);
    for (let i = 0; i < n; i++) varBB[i] = varBB[i] - meanIb[i] * meanIb[i] + eps;

    // Giải hệ 3x3 đối xứng (Sigma + eps*I) * a = covIp tại từng cửa sổ
    const aR = new Float32Array(n);
    const aG = new Float32Array(n);
    const aB = new Float32Array(n);
    const bTerm = new Float32Array(n);

    for (let i = 0; i < n; i++) {
        const rr = varRR[i], rg = varRG[i], rb = varRB[i];
        const gg = varGG[i], gb = varGB[i], bb = varBB[i];

        const c00 = gg * bb - gb * gb;
        const c01 = rb * gb - rg * bb;
        const c02 = rg * gb - rb * gg;
        const c11 = rr * bb - rb * rb;
        const c12 = rb * rg - rr * gb;
        const c22 = rr * gg - rg * rg;

        const det = rr * c00 + rg * c01 + rb * c02;
        if (Math.abs(det) < 1e-14) {
            aR[i] = 0; aG[i] = 0; aB[i] = 0;
            bTerm[i] = meanP[i];
            continue;
        }
        const invDet = 1 / det;
        const cr = covIpR[i], cg = covIpG[i], cb = covIpB[i];
        const ar = (c00 * cr + c01 * cg + c02 * cb) * invDet;
        const ag = (c01 * cr + c11 * cg + c12 * cb) * invDet;
        const ab = (c02 * cr + c12 * cg + c22 * cb) * invDet;

        aR[i] = ar;
        aG[i] = ag;
        aB[i] = ab;
        bTerm[i] = meanP[i] - (ar * meanIr[i] + ag * meanIg[i] + ab * meanIb[i]);
    }

    const meanAR = new Float32Array(n);
    const meanAG = new Float32Array(n);
    const meanAB = new Float32Array(n);
    const meanB = new Float32Array(n);

    boxFilter(aR, width, height, r, tmp, meanAR);
    boxFilter(aG, width, height, r, tmp, meanAG);
    boxFilter(aB, width, height, r, tmp, meanAB);
    boxFilter(bTerm, width, height, r, tmp, meanB);

    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) {
        const q = meanAR[i] * Ir[i] + meanAG[i] * Ig[i] + meanAB[i] * Ib[i] + meanB[i];
        out[i] = clamp(q, 0, 1);
    }
    return out;
}

// ============================================================================
// BƯỚC 1 & 2: NHẬN DIỆN MÀU NỀN CHỦ ĐẠO & ƯỚC LƯỢNG MẶT NỀN MƯỢT B(x, y)
// ============================================================================

/**
 * Quét 4 cạnh ảnh tìm màu nền chủ đạo (thay vì chỉ lấy 1 điểm góc (0,0) dễ sai lệch).
 */
function detectDominantBorderBg(data, width, height) {
    let total = 0;
    let transparent = 0;
    const bins = new Map();
    const borderPixels = [];

    const sample = (x, y) => {
        const p = (y * width + x) * 4;
        total++;
        if (data[p + 3] <= COMPONENT_ALPHA_THRESHOLD) {
            transparent++;
            return;
        }
        const r = data[p], g = data[p + 1], b = data[p + 2];
        borderPixels.push(r, g, b);
        const key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
        let entry = bins.get(key);
        if (!entry) {
            entry = { count: 0, sr: 0, sg: 0, sb: 0 };
            bins.set(key, entry);
        }
        entry.count++;
        entry.sr += r;
        entry.sg += g;
        entry.sb += b;
    };

    for (let x = 0; x < width; x++) {
        sample(x, 0);
        sample(x, height - 1);
    }
    for (let y = 1; y < height - 1; y++) {
        sample(0, y);
        sample(width - 1, y);
    }

    if (total === 0 || transparent / total > 0.5) {
        return { alreadyTransparent: true, bg0: null };
    }

    let best = null;
    for (const entry of bins.values()) {
        if (!best || entry.count > best.count) best = entry;
    }
    if (!best) return { alreadyTransparent: false, bg0: null };

    const cr = best.sr / best.count;
    const cg = best.sg / best.count;
    const cb = best.sb / best.count;

    // Tính trung bình tinh từ mọi pixel biên nằm gần cụm chủ đạo
    let sr = 0, sg = 0, sb = 0, cnt = 0;
    for (let i = 0; i < borderPixels.length; i += 3) {
        const r = borderPixels[i], g = borderPixels[i + 1], b = borderPixels[i + 2];
        if (Math.hypot(r - cr, g - cg, b - cb) <= 18) {
            sr += r; sg += g; sb += b; cnt++;
        }
    }

    return {
        alreadyTransparent: false,
        bg0: cnt > 0 ? { r: sr / cnt, g: sg / cnt, b: sb / cnt } : { r: cr, g: cg, b: cb },
    };
}

/**
 * Kiểm tra độ mượt cục bộ 3x3 (max gradient) để tránh hạt giống flood-fill rơi vào mép vải/vật thể chạm cạnh ảnh.
 */
function localMaxDiff3x3(data, width, height, x, y) {
    const p = (y * width + x) * 4;
    const r = data[p], g = data[p + 1], b = data[p + 2];
    let maxD = 0;
    const y0 = Math.max(0, y - 1), y1 = Math.min(height - 1, y + 1);
    const x0 = Math.max(0, x - 1), x1 = Math.min(width - 1, x + 1);
    for (let ny = y0; ny <= y1; ny++) {
        for (let nx = x0; nx <= x1; nx++) {
            const np = (ny * width + nx) * 4;
            const d = Math.hypot(data[np] - r, data[np + 1] - g, data[np + 2] - b);
            if (d > maxD) maxD = d;
        }
    }
    return maxD;
}

/**
 * Fit mặt cong bậc 2 trơn B(x,y) cho 3 kênh R,G,B dựa trên vùng nền ngoài chắc chắn.
 * Giúp bù chính xác hiệu ứng vignette/gradient nhẹ trên nền ảnh AI (Google Flow).
 */
function fitBackgroundSurface(data, outerMask, width, height, bg0) {
    const total = width * height;
    const bgR = new Float32Array(total);
    const bgG = new Float32Array(total);
    const bgB = new Float32Array(total);

    // Loại bỏ lề 4px gần vật thể trước khi fit để ánh sáng rìa tóc không làm méo mặt nền
    const distToNonBg = computeDistanceTransform(outerMask, width, height, 0);

    const A = Array.from({ length: 6 }, () => new Float64Array(6));
    const bR = new Float64Array(6);
    const bG = new Float64Array(6);
    const bB = new Float64Array(6);
    const phi = new Float64Array(6);

    let sampleCount = 0;
    let minR = 255, maxR = 0, minG = 255, maxG = 0, minB = 255, maxB = 0;
    const invW = width > 1 ? 2 / (width - 1) : 0;
    const invH = height > 1 ? 2 / (height - 1) : 0;
    const stride = total > 400000 ? 2 : 1;

    for (let y = 0; y < height; y += stride) {
        const v = y * invH - 1;
        const v2 = v * v;
        for (let x = 0; x < width; x += stride) {
            const idx = y * width + x;
            if (!outerMask[idx] || distToNonBg[idx] < 4) continue;
            const p = idx * 4;
            if (data[p + 3] <= COMPONENT_ALPHA_THRESHOLD) continue;

            const r = data[p], g = data[p + 1], b = data[p + 2];
            if (r < minR) minR = r; if (r > maxR) maxR = r;
            if (g < minG) minG = g; if (g > maxG) maxG = g;
            if (b < minB) minB = b; if (b > maxB) maxB = b;

            const u = x * invW - 1;
            phi[0] = 1;
            phi[1] = u;
            phi[2] = v;
            phi[3] = u * u;
            phi[4] = u * v;
            phi[5] = v2;

            for (let i = 0; i < 6; i++) {
                const pi = phi[i];
                for (let j = i; j < 6; j++) {
                    A[i][j] += pi * phi[j];
                }
                bR[i] += pi * r;
                bG[i] += pi * g;
                bB[i] += pi * b;
            }
            sampleCount++;
        }
    }

    let coefR = null, coefG = null, coefB = null;
    if (sampleCount >= 300) {
        for (let i = 0; i < 6; i++) {
            for (let j = 0; j < i; j++) A[i][j] = A[j][i];
        }
        // Ridge nhẹ trên các bậc cao để không bao giờ ngoại suy quá đà ở vùng bị vật thể che khuất
        const ridge = 0.002 * sampleCount;
        for (let i = 1; i < 6; i++) A[i][i] += ridge;

        coefR = solveLinearSystem(A, bR);
        coefG = solveLinearSystem(A, bG);
        coefB = solveLinearSystem(A, bB);
    }

    if (coefR && coefG && coefB) {
        const loR = Math.max(0, minR - 6), hiR = Math.min(255, maxR + 6);
        const loG = Math.max(0, minG - 6), hiG = Math.min(255, maxG + 6);
        const loB = Math.max(0, minB - 6), hiB = Math.min(255, maxB + 6);

        for (let y = 0; y < height; y++) {
            const v = y * invH - 1;
            const v2 = v * v;
            const rowOff = y * width;
            for (let x = 0; x < width; x++) {
                const u = x * invW - 1;
                const u2 = u * u;
                const uv = u * v;
                const i = rowOff + x;
                bgR[i] = clamp(coefR[0] + coefR[1] * u + coefR[2] * v + coefR[3] * u2 + coefR[4] * uv + coefR[5] * v2, loR, hiR);
                bgG[i] = clamp(coefG[0] + coefG[1] * u + coefG[2] * v + coefG[3] * u2 + coefG[4] * uv + coefG[5] * v2, loG, hiG);
                bgB[i] = clamp(coefB[0] + coefB[1] * u + coefB[2] * v + coefB[3] * u2 + coefB[4] * uv + coefB[5] * v2, loB, hiB);
            }
        }
    } else {
        bgR.fill(bg0.r);
        bgG.fill(bg0.g);
        bgB.fill(bg0.b);
    }

    // Đo độ lệch chuẩn nhiễu thực tế (sau khi đã trừ gradient nền)
    let sumDy2 = 0, sumDc2 = 0, statCnt = 0;
    for (let y = 0; y < height; y += stride) {
        for (let x = 0; x < width; x += stride) {
            const idx = y * width + x;
            if (!outerMask[idx] || distToNonBg[idx] < 4) continue;
            const p = idx * 4;
            if (data[p + 3] <= COMPONENT_ALPHA_THRESHOLD) continue;
            const d = calcLumaChromaDiff(data[p], data[p + 1], data[p + 2], bgR[idx], bgG[idx], bgB[idx]);
            sumDy2 += d.dy * d.dy;
            sumDc2 += d.dc * d.dc;
            statCnt++;
        }
    }

    const sigmaY = statCnt > 50 ? Math.sqrt(sumDy2 / statCnt) : 2.0;
    const sigmaC = statCnt > 50 ? Math.sqrt(sumDc2 / statCnt) : 1.5;

    return { bgR, bgG, bgB, sigmaY, sigmaC };
}

/**
 * Flood-Fill nền ngoài thông minh (có chặn rò rỉ sắc độ và kiểm tra bước nhảy biên).
 */
function floodFillOuterBg(data, width, height, bgR, bgG, bgB, tolY, tolC, useConstantBg = null) {
    const total = width * height;
    const mask = new Uint8Array(total);
    const queue = new Int32Array(total * 2);
    let head = 0, tail = 0;

    const getBg = (idx) => useConstantBg
        ? useConstantBg
        : { r: bgR[idx], g: bgG[idx], b: bgB[idx] };

    const seedBorder = (x, y) => {
        const idx = y * width + x;
        if (mask[idx]) return;
        const p = idx * 4;
        if (data[p + 3] <= COMPONENT_ALPHA_THRESHOLD) {
            mask[idx] = 1;
            queue[tail++] = x;
            queue[tail++] = y;
            return;
        }
        const bg = getBg(idx);
        const d = calcLumaChromaDiff(data[p], data[p + 1], data[p + 2], bg.r, bg.g, bg.b);
        // Chỉ gieo hạt trên viền ảnh nếu màu rất khớp nền VÀ vùng lân cận mượt (tránh ăn vào tay áo chạm đáy ảnh)
        if (Math.abs(d.dy) <= tolY && d.dc <= tolC && localMaxDiff3x3(data, width, height, x, y) <= 20) {
            mask[idx] = 1;
            queue[tail++] = x;
            queue[tail++] = y;
        }
    };

    for (let x = 0; x < width; x++) {
        seedBorder(x, 0);
        seedBorder(x, height - 1);
    }
    for (let y = 1; y < height - 1; y++) {
        seedBorder(0, y);
        seedBorder(width - 1, y);
    }

    const softStepLimit = Math.max(12, tolY * 1.15);

    while (head < tail) {
        const cx = queue[head++];
        const cy = queue[head++];
        const cp = (cy * width + cx) * 4;
        const cr = data[cp], cg = data[cp + 1], cb = data[cp + 2];

        const dirs = [
            cx + 1 < width ? cx + 1 : -1, cy,
            cx - 1 >= 0 ? cx - 1 : -1, cy,
            cx, cy + 1 < height ? cy + 1 : -1,
            cx, cy - 1 >= 0 ? cy - 1 : -1,
        ];

        for (let k = 0; k < 8; k += 2) {
            const nx = dirs[k], ny = dirs[k + 1];
            if (nx < 0 || ny < 0) continue;
            const ni = ny * width + nx;
            if (mask[ni]) continue;

            const np = ni * 4;
            if (data[np + 3] <= COMPONENT_ALPHA_THRESHOLD) {
                mask[ni] = 1;
                queue[tail++] = nx;
                queue[tail++] = ny;
                continue;
            }

            const nr = data[np], ng = data[np + 1], nb = data[np + 2];
            const bg = getBg(ni);
            const d = calcLumaChromaDiff(nr, ng, nb, bg.r, bg.g, bg.b);

            if (Math.abs(d.dy) <= tolY && d.dc <= tolC) {
                // Nếu pixel nằm sát ngưỡng biên, yêu cầu độ chênh với pixel nền liền kề phải mượt (chặn xuyên biên vải)
                const nearMargin = Math.abs(d.dy) > tolY * 0.72 || d.dc > tolC * 0.72;
                if (nearMargin) {
                    const step = Math.hypot(nr - cr, ng - cg, nb - cb);
                    if (step > softStepLimit) continue;
                }
                mask[ni] = 1;
                queue[tail++] = nx;
                queue[tail++] = ny;
            }
        }
    }

    return mask;
}

// ============================================================================
// BƯỚC 3: PHÁT HIỆN VÙNG TÓC BAY (SOLID-CORE REACHABILITY) & LỖ NỀN KÍN
// ============================================================================

/**
 * Tìm và xác thực chặt các lỗ nền kín bị bao bọc bởi thân/tay/tóc dày (vd: khe nách, kẽ tay áo),
 * đồng thời từ chối tuyệt đối các vùng bóng xám trên vải lụa, giáp sắt, mái ngói hay tường đá.
 */
function detectEnclosedStructuralHoles(data, width, height, bgR, bgG, bgB, outerOrWispy, tolY, tolC) {
    const total = width * height;
    const holeMask = new Uint8Array(total);
    if (!CONFIG.removeEnclosedHoles) return { holeMask, count: 0 };

    const vis = new Uint8Array(total);
    const queue = new Int32Array(total * 2);

    const holeTolY = Math.max(10, Math.min(16, tolY * 1.15));
    const holeTolC = Math.max(7.0, Math.min(9.5, tolC * 1.35));

    const isHolePixel = (idx) => {
        if (outerOrWispy[idx]) return false;
        const p = idx * 4;
        if (data[p + 3] <= COMPONENT_ALPHA_THRESHOLD) return false;
        const d = calcLumaChromaDiff(data[p], data[p + 1], data[p + 2], bgR[idx], bgG[idx], bgB[idx]);
        return Math.abs(d.dy) <= holeTolY && d.dc <= holeTolC;
    };

    let count = 0;

    for (let y = 1; y < height - 1; y++) {
        for (let x = 1; x < width - 1; x++) {
            const startIdx = y * width + x;
            if (vis[startIdx] || !isHolePixel(startIdx)) continue;

            let head = 0, tail = 0;
            vis[startIdx] = 1;
            queue[tail++] = x;
            queue[tail++] = y;

            const pixels = [];
            let sumDy = 0, sumDr = 0, sumDg = 0, sumDb = 0;
            let flatCount = 0;
            let touchesImageEdge = false;

            while (head < tail) {
                const cx = queue[head++];
                const cy = queue[head++];
                const ci = cy * width + cx;
                pixels.push(ci);

                if (cx <= 1 || cx >= width - 2 || cy <= 1 || cy >= height - 2) {
                    touchesImageEdge = true;
                }

                const cp = ci * 4;
                const r = data[cp], g = data[cp + 1], b = data[cp + 2];
                const dr = r - bgR[ci], dg = g - bgG[ci], db = b - bgB[ci];
                sumDr += dr; sumDg += dg; sumDb += db;
                sumDy += 0.299 * dr + 0.587 * dg + 0.114 * db;

                if (localMaxDiff3x3(data, width, height, cx, cy) <= 7.5) {
                    flatCount++;
                }

                if (cx + 1 < width) {
                    const ni = ci + 1;
                    if (!vis[ni] && isHolePixel(ni)) { vis[ni] = 1; queue[tail++] = cx + 1; queue[tail++] = cy; }
                }
                if (cx - 1 >= 0) {
                    const ni = ci - 1;
                    if (!vis[ni] && isHolePixel(ni)) { vis[ni] = 1; queue[tail++] = cx - 1; queue[tail++] = cy; }
                }
                if (cy + 1 < height) {
                    const ni = ci + width;
                    if (!vis[ni] && isHolePixel(ni)) { vis[ni] = 1; queue[tail++] = cx; queue[tail++] = cy + 1; }
                }
                if (cy - 1 >= 0) {
                    const ni = ci - width;
                    if (!vis[ni] && isHolePixel(ni)) { vis[ni] = 1; queue[tail++] = cx; queue[tail++] = cy - 1; }
                }
            }

            // Không đục các vùng chạm mép ảnh (dễ là tay áo/váy bị cắt ở cạnh đáy) hoặc quá nhỏ
            if (touchesImageEdge || pixels.length < 20) continue;

            const n = pixels.length;
            const mDr = sumDr / n, mDg = sumDg / n, mDb = sumDb / n;
            const mDy = sumDy / n;
            const mCr = mDr - mDy, mCg = mDg - mDy, mCb = mDb - mDy;
            const meanDc = Math.sqrt(mCr * mCr + mCg * mCg + mCb * mCb);

            // Kiểm tra độ lệch chuẩn nội bộ của lỗ
            let varSum = 0;
            for (let i = 0; i < n; i++) {
                const ci = pixels[i];
                const cp = ci * 4;
                const er = (data[cp] - bgR[ci]) - mDr;
                const eg = (data[cp + 1] - bgG[ci]) - mDg;
                const eb = (data[cp + 2] - bgB[ci]) - mDb;
                varSum += er * er + eg * eg + eb * eb;
            }
            const stdDev = Math.sqrt(varSum / n);
            const flatRatio = flatCount / n;

            // Đo độ tương phản tại vành đai 2..3px bao quanh lỗ (vượt qua 1px anti-aliasing)
            const inSet = new Set(pixels);
            const ringSeen = new Set();
            let ringTotal = 0, ringHigh = 0, ringDistSum = 0;

            for (let i = 0; i < n; i++) {
                const ci = pixels[i];
                const cx = ci % width;
                const cy = (ci - cx) / width;

                // Chỉ xét các pixel nằm trên biên của lỗ
                if (
                    inSet.has(ci - 1) && inSet.has(ci + 1) &&
                    inSet.has(ci - width) && inSet.has(ci + width)
                ) continue;

                for (let dy = -3; dy <= 3; dy++) {
                    for (let dx = -3; dx <= 3; dx++) {
                        const d2 = dx * dx + dy * dy;
                        if (d2 < 4 || d2 > 10) continue;
                        const nx = cx + dx, ny = cy + dy;
                        if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;
                        const ni = ny * width + nx;
                        if (inSet.has(ni) || ringSeen.has(ni) || outerOrWispy[ni]) continue;
                        ringSeen.add(ni);

                        const np = ni * 4;
                        const dd = calcLumaChromaDiff(data[np], data[np + 1], data[np + 2], bgR[ni], bgG[ni], bgB[ni]);
                        ringTotal++;
                        ringDistSum += dd.euc;
                        if (dd.euc >= 36 || dd.dc >= 18) ringHigh++;
                    }
                }
            }

            const ringHighRatio = ringTotal > 0 ? ringHigh / ringTotal : 0;
            const ringMeanDist = ringTotal > 0 ? ringDistSum / ringTotal : 0;

            // Tiêu chuẩn xác thực nghiêm ngặt:
            // (1) Màu trung bình khớp chặt mặt nền cục bộ B(x,y)
            // (2) Hoặc có lõi phẳng rõ rệt (khe nách/vòng tay), HOẶC nằm kẹp giữa các biên tương phản cực cao (kẽ tóc đen)
            const colorMatchesBg = Math.abs(mDy) <= Math.min(9.5, tolY * 0.9) && meanDc <= Math.min(6.0, tolC * 0.95);
            const isFlatHole = n >= 32 && flatRatio >= 0.14 && stdDev <= 9.0 && ringHighRatio >= 0.60 && ringMeanDist >= 56;
            const isHighContrastHairGap = stdDev <= 11.0 && ringHighRatio >= 0.76 && ringMeanDist >= 68;

            if (colorMatchesBg && (isFlatHole || isHighContrastHairGap)) {
                count++;
                for (let i = 0; i < n; i++) {
                    holeMask[pixels[i]] = 1;
                }
            }
        }
    }

    return { holeMask, count };
}

// ============================================================================
// BƯỚC 4 & 5: ALPHA MATTING VẬT LÝ (KNOWN-BACKGROUND SHARED SAMPLING + GUIDED FILTER)
// ============================================================================

// 16 hướng tia cố định để lấy mẫu màu tiền cảnh (Foreground) xung quanh pixel vùng chuyển tiếp
const RAY_DIRS = [];
for (let i = 0; i < 16; i++) {
    const ang = (i * Math.PI * 2) / 16;
    RAY_DIRS.push([Math.cos(ang), Math.sin(ang)]);
}

/**
 * Cận dưới toán học chính xác của alpha từ phương trình trộn màu Porter-Duff:
 * C = alpha * F + (1 - alpha) * B, với 0 <= F_c <= 255.
 */
function physicalMinAlpha(r, g, b, br, bg, bb) {
    let aR = r > br ? (r - br) / Math.max(1, 255 - br) : (br - r) / Math.max(1, br);
    let aG = g > bg ? (g - bg) / Math.max(1, 255 - bg) : (bg - g) / Math.max(1, bg);
    let aB = b > bb ? (b - bb) / Math.max(1, 255 - bb) : (bb - b) / Math.max(1, bb);
    return Math.max(aR, aG, aB);
}

/**
 * Pipeline tách nền thuần JS tốc độ cao (--mode=fast fallback):
 *   1. Nhận diện nền 4 cạnh & fit mặt nền 2D B(x,y) khử gradient/vignette
 *   2. Flood-fill nền ngoài nhạy sắc độ (không ăn vào áo/tay áo chạm mép ảnh)
 *   3. Solid-Core Reachability: tự động giải phóng mọi túi nền kẹt sau sợi tóc bay mảnh
 *   4. Phát hiện lỗ nền kín bên trong thân/tay (bảo vệ vải lụa, giáp, đá, ngói)
 *   5. Alpha Matting vật lý theo tia (Shared Sampling) + Color Guided Filter tinh chỉnh chân tóc
 *   6. Khử ám màu nền mạnh (Pull-Push + 10-pass F_clean + Porter-Duff + Clamping)
 */
function smartRemoveBackgroundFast(image) {
    const { width, height, data } = image.bitmap;
    const total = width * height;

    // --- BƯỚC 1: Phát hiện màu nền chủ đạo trên 4 cạnh ---
    const borderInfo = detectDominantBorderBg(data, width, height);
    if (borderInfo.alreadyTransparent || !borderInfo.bg0) {
        return { skipped: true, holesRemoved: 0 };
    }
    const bg0 = borderInfo.bg0;

    // --- BƯỚC 2: Flood-fill sơ bộ -> Fit mặt nền mượt B(x,y) -> Flood-fill tinh chỉnh ---
    const roughOuter = floodFillOuterBg(data, width, height, null, null, null, 24, 10, bg0);
    const { bgR, bgG, bgB, sigmaY, sigmaC } = fitBackgroundSurface(data, roughOuter, width, height, bg0);

    const sens = CONFIG.sensitivity;
    const tolY = clamp(6.0 * sigmaY * sens, 10, 20);
    const tolC = clamp(5.5 * sigmaC * sens, 6.2, 10.5);

    const outerBg = floodFillOuterBg(data, width, height, bgR, bgG, bgB, tolY, tolC, null);

    // --- BƯỚC 3A: Xác định Lõi đặc (Solid Core) & Giải phóng túi nền sau sợi tóc bay ---
    // Chỉ coi một pixel bên trong là ứng viên nền nếu vừa khớp B(x,y) VỪA mượt cục bộ
    // (loại bỏ hoàn toàn đường viền 1px chuyển màu giữa giáp tối & viền vàng sáng vô tình đi qua màu xám nền!)
    const bgCandTolY = clamp(tolY * 1.08, 9.5, 14.0);
    const bgCandTolC = clamp(tolC * 1.32, 8.2, 9.0);
    const smoothBgRaw = new Uint8Array(total);

    for (let y = 0; y < height; y++) {
        const rowOff = y * width;
        for (let x = 0; x < width; x++) {
            const i = rowOff + x;
            if (outerBg[i]) {
                smoothBgRaw[i] = 1;
                continue;
            }
            const p = i * 4;
            if (data[p + 3] <= COMPONENT_ALPHA_THRESHOLD) {
                smoothBgRaw[i] = 1;
                continue;
            }
            const d = calcLumaChromaDiff(data[p], data[p + 1], data[p + 2], bgR[i], bgG[i], bgB[i]);
            if (Math.abs(d.dy) <= bgCandTolY && d.dc <= bgCandTolC) {
                // Điểm cắt biên giữa 2 vật thể tương phản cao có gradient 3x3 rất lớn (> 60..200) -> không phải nền!
                if (localMaxDiff3x3(data, width, height, x, y) <= 26) {
                    smoothBgRaw[i] = 1;
                }
            }
        }
    }

    // Lọc bỏ các điểm nền cô lập 1px ngẫu nhiên bên trong vật thể (phải có ít nhất 1 lân cận 4-hướng cũng mượt gần nền)
    const smoothBgCandidate = new Uint8Array(total);
    for (let y = 0; y < height; y++) {
        const rowOff = y * width;
        for (let x = 0; x < width; x++) {
            const i = rowOff + x;
            if (!smoothBgRaw[i]) continue;
            if (outerBg[i]) {
                smoothBgCandidate[i] = 1;
                continue;
            }
            const hasNb =
                (x > 0 && smoothBgRaw[i - 1]) ||
                (x + 1 < width && smoothBgRaw[i + 1]) ||
                (y > 0 && smoothBgRaw[i - width]) ||
                (y + 1 < height && smoothBgRaw[i + width]);
            if (hasNb) smoothBgCandidate[i] = 1;
        }
    }

    const strongFg = new Uint8Array(total);
    for (let i = 0; i < total; i++) {
        if (!smoothBgCandidate[i]) strongFg[i] = 1;
    }

    // Co lõi đặc theo bán kính ~5px cho ảnh 768p:
    // Mọi ống tay áo, bao tay, cổ áo (>= 10px) đều kín đặc; mọi sợi tóc bay (1..8px) mở thông ra ngoài!
    const coreRadius = clamp(Math.round(Math.min(width, height) * 0.0065), 3, 5.5);
    const distToBgCand = computeDistanceTransform(strongFg, width, height, 0);

    const solidCore = new Uint8Array(total);
    for (let i = 0; i < total; i++) {
        if (distToBgCand[i] >= coreRadius) solidCore[i] = 1;
    }

    // Hàm mở rộng vùng thông qua các sợi mảnh (!solidCore) từ một tập hạt giống nền
    const queue = new Int32Array(total * 2);
    const expandThroughThinStrands = (seedMask, outReach) => {
        let head = 0, tail = 0;
        for (let y = 0; y < height; y++) {
            const rowOff = y * width;
            for (let x = 0; x < width; x++) {
                const i = rowOff + x;
                if (seedMask[i] && !outReach[i]) {
                    outReach[i] = 1;
                    queue[tail++] = x;
                    queue[tail++] = y;
                }
            }
        }
        while (head < tail) {
            const cx = queue[head++];
            const cy = queue[head++];
            const ci = cy * width + cx;
            if (cx + 1 < width && !outReach[ci + 1] && !solidCore[ci + 1]) {
                outReach[ci + 1] = 1; queue[tail++] = cx + 1; queue[tail++] = cy;
            }
            if (cx - 1 >= 0 && !outReach[ci - 1] && !solidCore[ci - 1]) {
                outReach[ci - 1] = 1; queue[tail++] = cx - 1; queue[tail++] = cy;
            }
            if (cy + 1 < height && !outReach[ci + width] && !solidCore[ci + width]) {
                outReach[ci + width] = 1; queue[tail++] = cx; queue[tail++] = cy + 1;
            }
            if (cy - 1 >= 0 && !outReach[ci - width] && !solidCore[ci - width]) {
                outReach[ci - width] = 1; queue[tail++] = cx; queue[tail++] = cy - 1;
            }
        }
    };

    const wispyReach = new Uint8Array(total);
    expandThroughThinStrands(outerBg, wispyReach);

    // Gom cụm và xác thực từng túi nền kẹt sau sợi tóc bay (wispyBg):
    // - Phải nằm trong wispyReach, mượt cục bộ, màu trung bình khớp chặt B(x,y) và đồng nhất (stdDev thấp)
    // - Không chạm cạnh ảnh (vùng chạm mép ảnh mà không nối outerBg thường là mép tay áo/váy bị cắt khung hình)
    const wispyBg = new Uint8Array(total);
    const wVis = new Uint8Array(total);
    const pocketMeanTolY = clamp(tolY * 0.80, 7.5, 9.0);
    const pocketMeanTolC = 7.6;

    const verifyAndMarkWispyPockets = (reachMask, excludeMask) => {
        for (let y = 0; y < height; y++) {
            const rowOff = y * width;
            for (let x = 0; x < width; x++) {
                const startIdx = rowOff + x;
                if (wVis[startIdx] || !reachMask[startIdx] || excludeMask[startIdx] || !smoothBgCandidate[startIdx]) {
                    continue;
                }
                let h2 = 0, t2 = 0;
                wVis[startIdx] = 1;
                queue[t2++] = x;
                queue[t2++] = y;

                const pix = [];
                let sumDy = 0, sumDr = 0, sumDg = 0, sumDb = 0;
                let flatCnt = 0;
                let touchesFrameEdge = false;

                while (h2 < t2) {
                    const cx = queue[h2++];
                    const cy = queue[h2++];
                    const ci = cy * width + cx;
                    pix.push(ci);
                    if (cx === 0 || cx === width - 1 || cy === 0 || cy === height - 1) {
                        touchesFrameEdge = true;
                    }
                    const cp = ci * 4;
                    const dr = data[cp] - bgR[ci];
                    const dg = data[cp + 1] - bgG[ci];
                    const db = data[cp + 2] - bgB[ci];
                    sumDr += dr; sumDg += dg; sumDb += db;
                    sumDy += 0.299 * dr + 0.587 * dg + 0.114 * db;
                    if (localMaxDiff3x3(data, width, height, cx, cy) <= 7.5) flatCnt++;

                    if (cx + 1 < width) {
                        const ni = ci + 1;
                        if (!wVis[ni] && reachMask[ni] && !excludeMask[ni] && smoothBgCandidate[ni]) {
                            wVis[ni] = 1; queue[t2++] = cx + 1; queue[t2++] = cy;
                        }
                    }
                    if (cx - 1 >= 0) {
                        const ni = ci - 1;
                        if (!wVis[ni] && reachMask[ni] && !excludeMask[ni] && smoothBgCandidate[ni]) {
                            wVis[ni] = 1; queue[t2++] = cx - 1; queue[t2++] = cy;
                        }
                    }
                    if (cy + 1 < height) {
                        const ni = ci + width;
                        if (!wVis[ni] && reachMask[ni] && !excludeMask[ni] && smoothBgCandidate[ni]) {
                            wVis[ni] = 1; queue[t2++] = cx; queue[t2++] = cy + 1;
                        }
                    }
                    if (cy - 1 >= 0) {
                        const ni = ci - width;
                        if (!wVis[ni] && reachMask[ni] && !excludeMask[ni] && smoothBgCandidate[ni]) {
                            wVis[ni] = 1; queue[t2++] = cx; queue[t2++] = cy - 1;
                        }
                    }
                }

                if (touchesFrameEdge || pix.length < 4) continue;
                const n = pix.length;
                const mDr = sumDr / n, mDg = sumDg / n, mDb = sumDb / n;
                const mDy = sumDy / n;
                const mDc = Math.hypot(mDr - mDy, mDg - mDy, mDb - mDy);

                let varSum = 0;
                for (let i = 0; i < n; i++) {
                    const ci = pix[i];
                    const cp = ci * 4;
                    const er = (data[cp] - bgR[ci]) - mDr;
                    const eg = (data[cp + 1] - bgG[ci]) - mDg;
                    const eb = (data[cp + 2] - bgB[ci]) - mDb;
                    varSum += er * er + eg * eg + eb * eb;
                }
                const stdDev = Math.sqrt(varSum / n);
                if (Math.abs(mDy) > pocketMeanTolY || mDc > pocketMeanTolC || stdDev > 9.5) continue;

                const flatRatio = flatCnt / n;

                // Nếu túi không đủ phẳng (vd: hoa văn thêu mờ trên tay áo gần mép), yêu cầu biên ngoài phải có tương phản rõ (sợi tóc)
                let passStructure = flatRatio >= 0.18;
                if (!passStructure) {
                    const inSet = new Set(pix);
                    let ringTot = 0, ringHi = 0;
                    for (let i = 0; i < n; i++) {
                        const ci = pix[i];
                        const cx = ci % width;
                        const cy = (ci - cx) / width;
                        if (inSet.has(ci - 1) && inSet.has(ci + 1) && inSet.has(ci - width) && inSet.has(ci + width)) continue;
                        for (let dy = -2; dy <= 2; dy += 2) {
                            for (let dx = -2; dx <= 2; dx += 2) {
                                if (dx === 0 && dy === 0) continue;
                                const nx = cx + dx, ny = cy + dy;
                                if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;
                                const ni = ny * width + nx;
                                if (inSet.has(ni) || excludeMask[ni]) continue;
                                const np = ni * 4;
                                const dd = calcLumaChromaDiff(data[np], data[np + 1], data[np + 2], bgR[ni], bgG[ni], bgB[ni]);
                                ringTot++;
                                if (dd.euc >= 36 || dd.dc >= 20) ringHi++;
                            }
                        }
                    }
                    const ringHiRatio = ringTot > 0 ? ringHi / ringTot : 0;
                    passStructure = ringHiRatio >= 0.42;
                }

                if (passStructure) {
                    for (let i = 0; i < n; i++) wispyBg[pix[i]] = 1;
                }
            }
        }
    };

    verifyAndMarkWispyPockets(wispyReach, outerBg);

    // Mở rộng nhẹ 1px các túi nền kẹt đã xác thực nếu pixel giáp cạnh vẫn rất sát màu nền (chống sót viền túi tóc hẹp)
    const wispyBgGrow = new Uint8Array(wispyBg);
    for (let y = 1; y < height - 1; y++) {
        const rowOff = y * width;
        for (let x = 1; x < width - 1; x++) {
            const i = rowOff + x;
            if (wispyBg[i] || outerBg[i] || !wispyReach[i]) continue;
            if (!(wispyBg[i - 1] || wispyBg[i + 1] || wispyBg[i - width] || wispyBg[i + width])) continue;
            const p = i * 4;
            const d = calcLumaChromaDiff(data[p], data[p + 1], data[p + 2], bgR[i], bgG[i], bgB[i]);
            if (Math.abs(d.dy) <= bgCandTolY * 0.9 && d.dc <= bgCandTolC * 0.95) {
                wispyBgGrow[i] = 1;
            }
        }
    }
    wispyBg.set(wispyBgGrow);

    // --- BƯỚC 3B: Phát hiện các lỗ nền kín bị bao bởi lõi đặc (vd: khe nách, kẽ tóc bị tay chặn) ---
    const knownBgSoFar = new Uint8Array(total);
    for (let i = 0; i < total; i++) {
        if (outerBg[i] || wispyBg[i]) knownBgSoFar[i] = 1;
    }

    const { holeMask, count: holesRemoved } = detectEnclosedStructuralHoles(
        data, width, height, bgR, bgG, bgB, knownBgSoFar, tolY, tolC
    );

    // Nếu đục được lỗ nền kín (vd: kẽ tóc cạnh khuỷu tay), giải phóng luôn các túi con bị chắn bởi sợi tóc 1-4px quanh lỗ đó
    if (holesRemoved > 0) {
        const holeReach = new Uint8Array(total);
        expandThroughThinStrands(holeMask, holeReach);
        const holeExcl = new Uint8Array(total);
        for (let i = 0; i < total; i++) {
            if (outerBg[i] || holeMask[i] || wispyBg[i]) holeExcl[i] = 1;
        }
        wVis.fill(0);
        verifyAndMarkWispyPockets(holeReach, holeExcl);
    }

    // --- BƯỚC 4: Xây dựng Trimap 3 vùng gọn sắc: BG (0), Unknown (128), FG (255) ---
    // Tập nền chắc chắn = nền ngoài + túi nền sau tóc bay + lỗ nền kín đã xác thực
    const allSureBg = new Uint8Array(total);
    for (let i = 0; i < total; i++) {
        if (outerBg[i] || wispyBg[i] || holeMask[i]) allSureBg[i] = 1;
    }

    const distFromBg = computeDistanceTransform(allSureBg, width, height, 1);
    const distFromNonBg = computeDistanceTransform(allSureBg, width, height, 0);
    const distFromPocketBg = computeDistanceTransform(wispyBg, width, height, 1);

    // 0 = Definite BG, 128 = Unknown (Matting), 255 = Definite FG
    // Giữ vành Unknown gọn (2.2px quanh biên đặc) để KHÔNG BAO GIỜ chạm vào họa tiết viền vàng trong bao tay/cổ áo,
    // đồng thời phủ trọn mọi sợi tóc bay (vốn nằm kẹp giữa outerBg và wispyBg -> luôn cách allSureBg <= 3.5px!)
    const trimap = new Uint8Array(total);
    for (let i = 0; i < total; i++) {
        const p = i * 4;
        if (data[p + 3] <= COMPONENT_ALPHA_THRESHOLD) {
            trimap[i] = 0;
            continue;
        }
        if (allSureBg[i]) {
            // Chỉ mở 1.5px rìa ngoài giáp vật thể cho anti-aliasing mượt (không loang sương xám ra xa trên nền trắng)
            trimap[i] = distFromNonBg[i] > 1.6 ? 0 : 128;
        } else {
            // Vùng tóc bay (gần túi tóc wispyBg) mở 4.0px; biên đặc mở 3.2px để trọn vẹn viền anti-aliasing 3-4px
            const edgeWidth = distFromPocketBg[i] <= 4.5 ? 4.0 : 3.2;
            trimap[i] = distFromBg[i] <= edgeWidth ? 128 : 255;
        }
    }

    // Đánh dấu nguồn mẫu tiền cảnh:
    //   pool = 1: Lõi đặc FG thuần khiết (cách nền >= 4.2px -> hoàn toàn không bị pha màu nền!)
    //   pool = 2: Đỉnh sống sợi (local ridge maximum) của các sợi tóc mảnh sáng ngược nằm ngoài lõi đặc
    //             (chỉ nhận đỉnh sợi, KHÔNG nhận pixel sườn dốc anti-aliasing 50% để không phá hỏng unmixing!)
    const bgEuc = new Float32Array(total);
    for (let i = 0; i < total; i++) {
        if (trimap[i] === 0) continue;
        const p = i * 4;
        bgEuc[i] = Math.hypot(data[p] - bgR[i], data[p + 1] - bgG[i], data[p + 2] - bgB[i]);
    }

    const fgSamplePool = new Uint8Array(total);
    for (let y = 1; y < height - 1; y++) {
        const rowOff = y * width;
        for (let x = 1; x < width - 1; x++) {
            const i = rowOff + x;
            if (trimap[i] === 255 && distFromBg[i] >= 4.2) {
                fgSamplePool[i] = 1;
            } else if (trimap[i] === 128 && bgEuc[i] >= 45) {
                const v = bgEuc[i];
                // Là đỉnh cực đại cục bộ dọc ít nhất 1 trong 4 trục (đặc trưng đúng tâm sợi tóc 1-3px)
                const isRidge =
                    (v >= bgEuc[i - 1] && v >= bgEuc[i + 1] && (v > bgEuc[i - 1] + 2 || v > bgEuc[i + 1] + 2)) ||
                    (v >= bgEuc[i - width] && v >= bgEuc[i + width] && (v > bgEuc[i - width] + 2 || v > bgEuc[i + width] + 2)) ||
                    (v >= bgEuc[i - width - 1] && v >= bgEuc[i + width + 1] && (v > bgEuc[i - width - 1] + 2 || v > bgEuc[i + width + 1] + 2)) ||
                    (v >= bgEuc[i - width + 1] && v >= bgEuc[i + width - 1] && (v > bgEuc[i - width + 1] + 2 || v > bgEuc[i + width - 1] + 2));
                if (isRidge) fgSamplePool[i] = 2;
            }
        }
    }

    // --- BƯỚC 5A: Alpha Matting vật lý theo tia (Shared Foreground Sampling) ---
    const alphaRaw = new Float32Array(total);
    const estFr = new Float32Array(total);
    const estFg = new Float32Array(total);
    const estFb = new Float32Array(total);
    const estConf = new Float32Array(total); // Độ tin cậy mẫu F_best cho bước khử ám màu

    const searchRadius = clamp(Math.round(Math.min(width, height) * 0.04), 18, 34);
    const blisterTolY = clamp(tolY * 0.92, 8.5, 13.0);
    const blisterTolC = clamp(tolC * 1.32, 8.2, 9.2);

    for (let y = 0; y < height; y++) {
        const rowOff = y * width;
        for (let x = 0; x < width; x++) {
            const idx = rowOff + x;
            const t = trimap[idx];
            const p = idx * 4;
            const cr = data[p], cg = data[p + 1], cb = data[p + 2];

            if (t === 0) {
                alphaRaw[idx] = 0;
                continue;
            }
            if (t === 255) {
                alphaRaw[idx] = 1;
                estFr[idx] = cr; estFg[idx] = cg; estFb[idx] = cb;
                estConf[idx] = 1;
                continue;
            }

            const br = bgR[idx], bg = bgG[idx], bb = bgB[idx];
            const dBg = calcLumaChromaDiff(cr, cg, cb, br, bg, bb);

            // Rất sát màu nền cục bộ -> gần như chắc chắn là nền (hoặc ánh tán xạ cực nhẹ trong túi tóc)
            if (Math.abs(dBg.dy) <= 4.0 && dBg.dc <= 3.5) {
                alphaRaw[idx] = 0;
                continue;
            }

            const drC = cr - br, dgC = cg - bg, dbC = cb - bb;

            // Quét 16 tia tìm riêng ứng viên từ lõi đặc (pool=1) và đỉnh sợi tóc bay (pool=2)
            // Luôn ưu tiên pool=1 (thuần màu gốc không pha nền) nếu nó giải thích được C_p với sai số thấp!
            let coreCost = 1e12, coreAlpha = 0, coreFr = cr, coreFg = cg, coreFb = cb, coreErr = 1e9;
            let hasCore = false;
            let peakCost = 1e12, peakAlpha = 0, peakFr = cr, peakFg = cg, peakFb = cb, peakErr = 1e9;
            let hasPeak = false;

            for (let dIdx = 0; dIdx < RAY_DIRS.length; dIdx++) {
                const dx = RAY_DIRS[dIdx][0];
                const dy = RAY_DIRS[dIdx][1];
                let rayPeakDist = -1;
                let rayPeakFr = 0, rayPeakFg = 0, rayPeakFb = 0, rayPeakStep = 0;

                for (let step = 1; step <= searchRadius; step++) {
                    const sx = Math.round(x + dx * step);
                    const sy = Math.round(y + dy * step);
                    if (sx < 0 || sx >= width || sy < 0 || sy >= height) break;
                    const si = sy * width + sx;
                    const pool = fgSamplePool[si];
                    if (pool === 0) continue;

                    const sp = si * 4;
                    const fr = data[sp], fg = data[sp + 1], fb = data[sp + 2];
                    const dfr = fr - br, dfg = fg - bg, dfb = fb - bb;
                    const fLen2 = dfr * dfr + dfg * dfg + dfb * dfb;

                    if (pool === 1) {
                        if (fLen2 >= 400) { // ||F - B|| >= 20
                            const aHat = clamp((drC * dfr + dgC * dfg + dbC * dfb) / fLen2, 0, 1);
                            const er = drC - aHat * dfr;
                            const eg = dgC - aHat * dfg;
                            const eb = dbC - aHat * dfb;
                            const err = Math.sqrt(er * er + eg * eg + eb * eb);
                            const cost = err + 0.35 * step;
                            if (cost < coreCost) {
                                coreCost = cost;
                                coreAlpha = aHat;
                                coreFr = fr; coreFg = fg; coreFb = fb;
                                coreErr = err;
                                hasCore = true;
                            }
                        }
                        break;
                    } else if (pool === 2 && fLen2 > rayPeakDist) {
                        rayPeakDist = fLen2;
                        rayPeakFr = fr; rayPeakFg = fg; rayPeakFb = fb;
                        rayPeakStep = step;
                    }
                }

                if (rayPeakDist >= 2025) { // ||F - B|| >= 45
                    const dfr = rayPeakFr - br, dfg = rayPeakFg - bg, dfb = rayPeakFb - bb;
                    const aHat = clamp((drC * dfr + dgC * dfg + dbC * dfb) / rayPeakDist, 0, 1);
                    const er = drC - aHat * dfr;
                    const eg = dgC - aHat * dfg;
                    const eb = dbC - aHat * dfb;
                    const err = Math.sqrt(er * er + eg * eg + eb * eb);
                    const cost = err + 0.40 * rayPeakStep;
                    if (cost < peakCost) {
                        peakCost = cost;
                        peakAlpha = aHat;
                        peakFr = rayPeakFr; peakFg = rayPeakFg; peakFb = rayPeakFb;
                        peakErr = err;
                        hasPeak = true;
                    }
                }
            }

            let foundCandidate = false;
            let bestAlpha = 0, bestFr = cr, bestFg = cg, bestFb = cb, bestErr = 1e9;
            if (hasCore && coreErr <= 16) {
                foundCandidate = true;
                bestAlpha = coreAlpha; bestFr = coreFr; bestFg = coreFg; bestFb = coreFb; bestErr = coreErr;
            } else if (hasPeak && (!hasCore || peakErr < coreErr - 6)) {
                foundCandidate = true;
                bestAlpha = peakAlpha; bestFr = peakFr; bestFg = peakFg; bestFb = peakFb; bestErr = peakErr;
            } else if (hasCore) {
                foundCandidate = true;
                bestAlpha = coreAlpha; bestFr = coreFr; bestFg = coreFg; bestFb = coreFb; bestErr = coreErr;
            }

            // Cận dưới alpha vật lý (đã trừ sàn nhiễu nền)
            const aMinRaw = physicalMinAlpha(cr, cg, cb, br, bg, bb);
            const aMin = clamp((aMinRaw - 0.045) / 0.955, 0, 1);

            let alpha;
            if (foundCandidate && bestErr <= 22) {
                alpha = bestAlpha;
                // Nếu pixel rất khác nền mà hình chiếu quá thấp, bảo vệ bằng cận dưới vật lý
                if (dBg.euc >= 24 || dBg.dc >= 14) {
                    alpha = Math.max(alpha, aMin);
                }
            } else {
                // Màu tiền cảnh độc lập không giống lõi lân cận -> suy luận trực tiếp theo khoảng cách nền
                const distNorm = Math.max(
                    (Math.abs(dBg.dy) - blisterTolY * 0.65) / 28,
                    (dBg.dc - blisterTolC * 0.7) / 18,
                    aMin
                );
                alpha = clamp(distNorm, 0, 1);
                if (alpha > 0.08) {
                    bestFr = clamp(br + drC / Math.max(alpha, 0.25), 0, 255);
                    bestFg = clamp(bg + dgC / Math.max(alpha, 0.25), 0, 255);
                    bestFb = clamp(bb + dbC / Math.max(alpha, 0.25), 0, 255);
                    bestErr = 18;
                }
            }

            // Triệt tiêu hoàn toàn túi nền xám kẹt sau tóc bay (có ánh vàng rìa nhẹ trong vùng cho phép)
            const inBlisterEnvelope = Math.abs(dBg.dy) <= blisterTolY && dBg.dc <= blisterTolC;
            if (inBlisterEnvelope && alpha < 0.22) {
                // Giảm mượt về 0 theo mức độ khớp nền
                const envScore = Math.max(Math.abs(dBg.dy) / blisterTolY, dBg.dc / blisterTolC);
                if (envScore < 0.85 || alpha < 0.12) {
                    alpha = 0;
                } else {
                    alpha *= (envScore - 0.85) / 0.15;
                }
            }

            alphaRaw[idx] = clamp(alpha, 0, 1);
            estFr[idx] = bestFr;
            estFg[idx] = bestFg;
            estFb[idx] = bestFb;
            estConf[idx] = foundCandidate ? clamp(1 - bestErr / 26, 0, 1) : 0;
        }
    }

    // --- BƯỚC 5B: Tinh chỉnh Alpha bằng Color Guided Image Filter (bám sát từng sợi tóc 1px) ---
    const alphaGuided = colorGuidedFilter(
        data, alphaRaw, width, height,
        CONFIG.guidedRadius, CONFIG.guidedEps
    );

    const alphaFinal = new Float32Array(total);
    for (let i = 0; i < total; i++) {
        const t = trimap[i];
        if (t === 0) {
            alphaFinal[i] = 0;
        } else if (t === 255) {
            alphaFinal[i] = 1;
        } else {
            let a = alphaGuided[i];

            // Chặn Guided Filter không làm loang sương mờ ra các pixel thuần nền ở rìa ngoài (giúp sạch tuyệt đối trên nền trắng)
            if (allSureBg[i] && alphaRaw[i] <= 0.01) {
                const p = i * 4;
                const d = calcLumaChromaDiff(data[p], data[p + 1], data[p + 2], bgR[i], bgG[i], bgB[i]);
                if (Math.abs(d.dy) <= 6.5 && d.dc <= 5.5) {
                    a = 0;
                }
            }

            alphaFinal[i] = applyAlphaSCurve(a);
        }
    }

    // --- BƯỚC 6: Khử ám màu nền mạnh từ lõi đục (alpha >= 0.96) + Kẹp độ sáng viền tóc tối ---
    const { cleanR, cleanG, cleanB } = computeCleanForegroundFromCore(data, alphaFinal, width, height);
    applyPhysicsColorDecontamination(data, alphaFinal, alphaFinal, bgR, bgG, bgB, cleanR, cleanG, cleanB, total);

    return { skipped: false, holesRemoved, tolY, tolC, mode: 'fast' };
}

// ============================================================================
// BƯỚC 6 CHUNG & KIẾN TRÚC HYBRID: AI SEGMENTATION (RMBG-1.4) + #808080 PHYSICS
// ============================================================================

/**
 * S-curve nhẹ cho alpha với ngưỡng cắt sương mù thấp (alpha < 0.06 -> 0, alpha >= 0.98 -> 1).
 * Xóa sạch sương xám ngoài biên mà vẫn bảo toàn nguyên vẹn sợi tóc bay mảnh.
 */
function applyAlphaSCurve(a) {
    if (a < 0.06) return 0;
    if (a >= 0.98) return 1;
    const t = (a - 0.06) / 0.92;
    const s = t * t * (3 - 2 * t);
    const curved = 0.60 * t + 0.40 * s;
    return curved <= 0.004 ? 0 : clamp(curved, 0, 1);
}

/**
 * Nội suy song tuyến tính (bilinear) mặt nạ Float32 từ độ phân giải model AI (1024x1024) về (dw x dh) gốc.
 */
function resizeFloatMaskBilinear(src, sw, sh, dw, dh) {
    const dst = new Float32Array(dw * dh);
    const scaleX = sw / dw;
    const scaleY = sh / dh;
    for (let y = 0; y < dh; y++) {
        const sy = (y + 0.5) * scaleY - 0.5;
        const y0 = clamp(Math.floor(sy), 0, sh - 1);
        const y1 = clamp(y0 + 1, 0, sh - 1);
        const wy = clamp(sy - y0, 0, 1);
        const row0 = y0 * sw;
        const row1 = y1 * sw;
        const dRow = y * dw;
        for (let x = 0; x < dw; x++) {
            const sx = (x + 0.5) * scaleX - 0.5;
            const x0 = clamp(Math.floor(sx), 0, sw - 1);
            const x1 = clamp(x0 + 1, 0, sw - 1);
            const wx = clamp(sx - x0, 0, 1);
            const top = src[row0 + x0] + (src[row0 + x1] - src[row0 + x0]) * wx;
            const bot = src[row1 + x0] + (src[row1 + x1] - src[row1 + x0]) * wx;
            dst[dRow + x] = top + (bot - top) * wy;
        }
    }
    return dst;
}

/**
 * Tìm màu tiền cảnh thuần F_clean CHỈ từ các pixel lõi đục (alpha >= 0.96):
 *   1. Tháp đa tỷ lệ Pull-Push (Multi-scale Pyramid) lan truyền màu lõi sạch tới cả các đầu sợi tóc bay xa 30-80px.
 *   2. 10 vòng khuếch tán cục bộ 8 hướng có trọng số (Weighted Diffusion) ghim chặt điều kiện biên tại lõi alpha >= 0.96.
 */
function computeCleanForegroundFromCore(data, alpha, width, height) {
    const total = width * height;
    const isCore = new Uint8Array(total);

    for (let y = 0; y < height; y++) {
        const row = y * width;
        for (let x = 0; x < width; x++) {
            const i = row + x;
            if (alpha[i] < 0.96) continue;
            // Đảm bảo pixel lõi không nằm chênh vênh ngay mép pha nền 1px
            const nbOk =
                (x === 0 || alpha[i - 1] >= 0.92) &&
                (x === width - 1 || alpha[i + 1] >= 0.92) &&
                (y === 0 || alpha[i - width] >= 0.92) &&
                (y === height - 1 || alpha[i + width] >= 0.92);
            if (nbOk || alpha[i] >= 0.995) {
                isCore[i] = 1;
            }
        }
    }

    // Bước 1: Multi-pass Pull-Push Pyramid khởi tạo F_clean tầm xa từ các pixel alpha >= 0.96
    const levels = [];
    let cw = width, ch = height;
    const l0R = new Float32Array(total);
    const l0G = new Float32Array(total);
    const l0B = new Float32Array(total);
    const l0W = new Float32Array(total);

    for (let i = 0; i < total; i++) {
        if (isCore[i]) {
            const p = i * 4;
            const w = alpha[i] >= 0.985 ? 1.0 : 0.45;
            l0R[i] = data[p] * w;
            l0G[i] = data[p + 1] * w;
            l0B[i] = data[p + 2] * w;
            l0W[i] = w;
        }
    }
    levels.push({ w: cw, h: ch, r: l0R, g: l0G, b: l0B, wt: l0W });

    while (cw > 2 && ch > 2 && levels.length < 9) {
        const prev = levels[levels.length - 1];
        const nw = Math.max(1, (cw + 1) >> 1);
        const nh = Math.max(1, (ch + 1) >> 1);
        const nr = new Float32Array(nw * nh);
        const ng = new Float32Array(nw * nh);
        const nb = new Float32Array(nw * nh);
        const nwt = new Float32Array(nw * nh);

        for (let y = 0; y < nh; y++) {
            const sy0 = y * 2;
            const sy1 = Math.min(ch - 1, sy0 + 1);
            for (let x = 0; x < nw; x++) {
                const sx0 = x * 2;
                const sx1 = Math.min(cw - 1, sx0 + 1);
                const i00 = sy0 * cw + sx0;
                const i01 = sy0 * cw + sx1;
                const i10 = sy1 * cw + sx0;
                const i11 = sy1 * cw + sx1;
                const di = y * nw + x;
                nr[di] = (prev.r[i00] + prev.r[i01] + prev.r[i10] + prev.r[i11]) * 0.25;
                ng[di] = (prev.g[i00] + prev.g[i01] + prev.g[i10] + prev.g[i11]) * 0.25;
                nb[di] = (prev.b[i00] + prev.b[i01] + prev.b[i10] + prev.b[i11]) * 0.25;
                nwt[di] = (prev.wt[i00] + prev.wt[i01] + prev.wt[i10] + prev.wt[i11]) * 0.25;
            }
        }
        levels.push({ w: nw, h: nh, r: nr, g: ng, b: nb, wt: nwt });
        cw = nw;
        ch = nh;
    }

    const top = levels[levels.length - 1];
    let fbR = 0, fbG = 0, fbB = 0, fbW = 0;
    for (let i = 0; i < top.w * top.h; i++) {
        if (top.wt[i] > 1e-6) {
            fbR += top.r[i]; fbG += top.g[i]; fbB += top.b[i]; fbW += top.wt[i];
            top.r[i] /= top.wt[i]; top.g[i] /= top.wt[i]; top.b[i] /= top.wt[i];
            top.wt[i] = 1;
        }
    }
    if (fbW > 1e-6) {
        fbR /= fbW; fbG /= fbW; fbB /= fbW;
    } else {
        fbR = 28; fbG = 28; fbB = 30;
    }
    for (let i = 0; i < top.w * top.h; i++) {
        if (top.wt[i] <= 1e-6) {
            top.r[i] = fbR; top.g[i] = fbG; top.b[i] = fbB; top.wt[i] = 1;
        }
    }

    for (let lv = levels.length - 2; lv >= 0; lv--) {
        const coarse = levels[lv + 1];
        const fine = levels[lv];
        const fw = fine.w, fh = fine.h, kw = coarse.w, kh = coarse.h;
        for (let y = 0; y < fh; y++) {
            const cy = (y + 0.5) * 0.5 - 0.5;
            const y0 = clamp(Math.floor(cy), 0, kh - 1);
            const y1 = clamp(y0 + 1, 0, kh - 1);
            const wy = clamp(cy - y0, 0, 1);
            for (let x = 0; x < fw; x++) {
                const i = y * fw + x;
                const wFine = fine.wt[i];
                if (lv === 0 && isCore[i]) {
                    const inv = 1 / wFine;
                    fine.r[i] *= inv; fine.g[i] *= inv; fine.b[i] *= inv;
                    fine.wt[i] = 1;
                    continue;
                }
                const cx = (x + 0.5) * 0.5 - 0.5;
                const x0 = clamp(Math.floor(cx), 0, kw - 1);
                const x1 = clamp(x0 + 1, 0, kw - 1);
                const wx = clamp(cx - x0, 0, 1);

                const c00 = y0 * kw + x0, c01 = y0 * kw + x1;
                const c10 = y1 * kw + x0, c11 = y1 * kw + x1;
                const cr = (coarse.r[c00] + (coarse.r[c01] - coarse.r[c00]) * wx) * (1 - wy) +
                           (coarse.r[c10] + (coarse.r[c11] - coarse.r[c10]) * wx) * wy;
                const cg = (coarse.g[c00] + (coarse.g[c01] - coarse.g[c00]) * wx) * (1 - wy) +
                           (coarse.g[c10] + (coarse.g[c11] - coarse.g[c10]) * wx) * wy;
                const cb = (coarse.b[c00] + (coarse.b[c01] - coarse.b[c00]) * wx) * (1 - wy) +
                           (coarse.b[c10] + (coarse.b[c11] - coarse.b[c10]) * wx) * wy;

                if (wFine > 1e-5) {
                    const rFine = fine.r[i] / wFine;
                    const gFine = fine.g[i] / wFine;
                    const bFine = fine.b[i] / wFine;
                    const blend = clamp(wFine * 2.2, 0, 1);
                    fine.r[i] = cr + (rFine - cr) * blend;
                    fine.g[i] = cg + (gFine - cg) * blend;
                    fine.b[i] = cb + (bFine - cb) * blend;
                    fine.wt[i] = Math.max(wFine, 0.35);
                } else {
                    fine.r[i] = cr; fine.g[i] = cg; fine.b[i] = cb;
                    fine.wt[i] = 0.25;
                }
            }
        }
    }

    // Bước 2: 10 vòng khuếch tán cục bộ 8 hướng có trọng số trên vùng chuyển tiếp (0 < alpha < 0.98)
    const transIdx = [];
    for (let y = 1; y < height - 1; y++) {
        const row = y * width;
        for (let x = 1; x < width - 1; x++) {
            const i = row + x;
            if (!isCore[i] && alpha[i] > 0.002) {
                transIdx.push(i);
            }
        }
    }

    const nextR = new Float32Array(l0R);
    const nextG = new Float32Array(l0G);
    const nextB = new Float32Array(l0B);
    const nextW = new Float32Array(l0W);

    for (let iter = 0; iter < 10; iter++) {
        for (let idx = 0; idx < transIdx.length; idx++) {
            const i = transIdx[idx];
            let sR = l0R[i] * l0W[i] * 1.5;
            let sG = l0G[i] * l0W[i] * 1.5;
            let sB = l0B[i] * l0W[i] * 1.5;
            let sW = l0W[i] * 1.5;

            const iL = i - 1, iR = i + 1, iU = i - width, iD = i + width;
            let nw = l0W[iL]; sR += l0R[iL] * nw; sG += l0G[iL] * nw; sB += l0B[iL] * nw; sW += nw;
            nw = l0W[iR];     sR += l0R[iR] * nw; sG += l0G[iR] * nw; sB += l0B[iR] * nw; sW += nw;
            nw = l0W[iU];     sR += l0R[iU] * nw; sG += l0G[iU] * nw; sB += l0B[iU] * nw; sW += nw;
            nw = l0W[iD];     sR += l0R[iD] * nw; sG += l0G[iD] * nw; sB += l0B[iD] * nw; sW += nw;

            const iUL = iU - 1, iUR = iU + 1, iDL = iD - 1, iDR = iD + 1;
            nw = l0W[iUL] * 0.707; sR += l0R[iUL] * nw; sG += l0G[iUL] * nw; sB += l0B[iUL] * nw; sW += nw;
            nw = l0W[iUR] * 0.707; sR += l0R[iUR] * nw; sG += l0G[iUR] * nw; sB += l0B[iUR] * nw; sW += nw;
            nw = l0W[iDL] * 0.707; sR += l0R[iDL] * nw; sG += l0G[iDL] * nw; sB += l0B[iDL] * nw; sW += nw;
            nw = l0W[iDR] * 0.707; sR += l0R[iDR] * nw; sG += l0G[iDR] * nw; sB += l0B[iDR] * nw; sW += nw;

            if (sW > 1e-6) {
                nextR[i] = sR / sW;
                nextG[i] = sG / sW;
                nextB[i] = sB / sW;
                nextW[i] = Math.min(0.95, sW / 7.5);
            }
        }
        for (let idx = 0; idx < transIdx.length; idx++) {
            const i = transIdx[idx];
            l0R[i] = nextR[i];
            l0G[i] = nextG[i];
            l0B[i] = nextB[i];
            l0W[i] = nextW[i];
        }
    }

    return { cleanR: l0R, cleanG: l0G, cleanB: l0B, isCore };
}

/**
 * Giải tách nền Porter-Duff kết hợp kéo mạnh về F_clean ở vùng chuyển tiếp (0 < alpha < 0.98),
 * đồng thời kẹp độ sáng (clamping) để pixel viền tóc tối không bao giờ sáng hơn F_clean do sót nền #808080.
 */
function applyPhysicsColorDecontamination(data, alphaFinal, alphaPreCurve, bgR, bgG, bgB, cleanR, cleanG, cleanB, total) {
    for (let i = 0; i < total; i++) {
        const p = i * 4;
        const aFinal = alphaFinal[i];

        if (aFinal <= 0) {
            data[p] = 0;
            data[p + 1] = 0;
            data[p + 2] = 0;
            data[p + 3] = 0;
            continue;
        }

        if (aFinal >= 0.98) {
            data[p + 3] = 255;
            continue;
        }

        const r = data[p], g = data[p + 1], b = data[p + 2];
        const br = bgR[i], bg = bgG[i], bb = bgB[i];
        const cr = cleanR[i], cg = cleanG[i], cb = cleanB[i];

        const aUnmix = Math.max(alphaPreCurve[i], aFinal, 0.08);
        const oma = 1 - aUnmix;
        const dCB = calcLumaChromaDiff(r, g, b, br, bg, bb);

        // Hệ số kéo mạnh về F_clean khi alpha giảm ở vùng viền bán trong suốt
        const reg = 0.65 * oma * oma + 0.12 * oma;
        const denom = aUnmix * aUnmix + reg;

        let fr = clamp((aUnmix * (r - oma * br) + reg * cr) / denom, 0, 255);
        let fg = clamp((aUnmix * (g - oma * bg) + reg * cg) / denom, 0, 255);
        let fb = clamp((aUnmix * (b - oma * bb) + reg * cb) / denom, 0, 255);

        // Nhận diện sợi tóc ngược sáng thực sự (sáng/ấm vượt hẳn nền #808080) để giữ ánh nắng vàng,
        // còn mọi viền tóc tối bị pha nền #808080 đều bị kẹp độ sáng <= F_clean tuyệt đối!
        const yClean = 0.299 * cr + 0.587 * cg + 0.114 * cb;
        const yBg = 0.299 * br + 0.587 * bg + 0.114 * bb;
        const rimSignal = Math.max(0, r - br - 14, g - bg - 14, (dCB.dc - 13.5) * 1.6);
        const rimWeight = clamp(rimSignal / 22, 0, 1);

        if (yClean < yBg - 4 && rimWeight < 1) {
            const margin = aFinal > 0.86 ? ((aFinal - 0.86) / 0.12) * 3.5 : 0.0;
            let cFr = cr < br ? Math.min(fr, cr + margin) : fr;
            let cFg = cg < bg ? Math.min(fg, cg + margin) : fg;
            let cFb = cb < bb ? Math.min(fb, cb + margin) : fb;

            const yF = 0.299 * cFr + 0.587 * cFg + 0.114 * cFb;
            const yMax = yClean + margin;
            if (yF > yMax && yF > 1e-4) {
                const scale = yMax / yF;
                cFr *= scale;
                cFg *= scale;
                cFb *= scale;
            }

            fr = cFr + (fr - cFr) * rimWeight;
            fg = cFg + (fg - cFg) * rimWeight;
            fb = cFb + (fb - cFb) * rimWeight;
        } else if (yClean > yBg + 10) {
            // Bảo vệ đối xứng cho tà áo lụa trắng không bị tối đi bởi cặn xám #808080 trên nền sáng
            const margin = aFinal > 0.85 ? ((aFinal - 0.85) / 0.13) * 5.0 : 2.0;
            if (cr > br + 8 && r >= br - 4) fr = Math.max(fr, cr - margin);
            if (cg > bg + 8 && g >= bg - 4) fg = Math.max(fg, cg - margin);
            if (cb > bb + 8 && b >= bb - 4) fb = Math.max(fb, cb - margin);
        }

        data[p] = Math.round(clamp(fr, 0, 255));
        data[p + 1] = Math.round(clamp(fg, 0, 255));
        data[p + 2] = Math.round(clamp(fb, 0, 255));
        data[p + 3] = Math.round(aFinal * 255);
    }
}

let aiEnginePromise = null;

/**
 * Khởi tạo và cache mô hình AI briaai/RMBG-1.4 vào thư mục .cache/ nội bộ để chạy hoàn toàn offline.
 */
async function getAiSegmentationEngine() {
    if (aiEnginePromise) return aiEnginePromise;

    aiEnginePromise = (async () => {
        if (!fs.existsSync(MODEL_CACHE_DIR)) {
            fs.mkdirSync(MODEL_CACHE_DIR, { recursive: true });
        }

        const tfEntry = require.resolve('@huggingface/transformers');
        const { AutoModel, AutoProcessor, env, RawImage } = await import(pathToFileURL(tfEntry).href);

        env.cacheDir = MODEL_CACHE_DIR;
        env.useFSCache = true;
        env.allowLocalModels = true;
        env.logLevel = 'error';

        const cachedOnnx = path.join(MODEL_CACHE_DIR, 'briaai', 'RMBG-1.4', 'onnx', 'model.onnx');
        const hasLocalCache = fs.existsSync(cachedOnnx);

        if (!hasLocalCache) {
            console.log(`Đang tải model AI "${AI_MODEL_ID}" lần đầu vào .cache/ (các lần sau chạy offline 100%)...`);
        }

        const origWarn = console.warn;
        console.warn = (...args) => {
            if (typeof args[0] === 'string' && args[0].includes('Unknown model class')) return;
            origWarn.apply(console, args);
        };

        try {
            const model = await AutoModel.from_pretrained(AI_MODEL_ID, {
                dtype: 'fp32',
                local_files_only: hasLocalCache,
            });
            const processor = await AutoProcessor.from_pretrained(AI_MODEL_ID, {
                local_files_only: hasLocalCache,
                config: {
                    do_normalize: true,
                    do_pad: false,
                    do_rescale: true,
                    do_resize: true,
                    image_mean: [0.5, 0.5, 0.5],
                    feature_extractor_type: 'ImageFeatureExtractor',
                    image_std: [1, 1, 1],
                    resample: 2,
                    rescale_factor: 0.00392156862745098,
                    size: { width: 1024, height: 1024 },
                },
            });
            return { model, processor, RawImage };
        } finally {
            console.warn = origWarn;
        }
    })();

    return aiEnginePromise;
}

/**
 * Pipeline Hybrid (AI Segmentation briaai/RMBG-1.4 + Physics #808080 Color Decontamination):
 *   1. Suy luận Alpha chất lượng cao từ RMBG-1.4 (tự động đục sạch kẽ tóc bay, kẽ tóc mái, khe tay)
 *   2. Fit mặt nền mượt B(x,y) từ vùng nền AI chắc chắn để bù chính xác gradient/vignette nền #808080
 *   3. Color Guided Filter (r=3) bám sát sợi tóc 1px ở độ phân giải gốc
 *   4. Khuếch tán Pull-Push + 10-pass tìm F_clean thuần khiết chỉ từ lõi đục (alpha >= 0.96)
 *   5. Hiệu chỉnh alpha vật lý trên nền #808080 + S-curve (alpha < 0.06 -> 0) + Khử ám màu Porter-Duff & Clamping
 */
async function hybridRemoveBackgroundAI(image) {
    const { width, height, data } = image.bitmap;
    const total = width * height;

    // Kiểm tra nhanh nếu ảnh đầu vào đã tách nền sẵn
    const borderInfo = detectDominantBorderBg(data, width, height);
    if (borderInfo.alreadyTransparent) {
        return { skipped: true, holesRemoved: 0, mode: 'ai' };
    }

    const { model, processor, RawImage } = await getAiSegmentationEngine();

    // 1. Chạy suy luận AI RMBG-1.4 và nội suy Float32 mượt về kích thước gốc
    const rgb = new Uint8ClampedArray(total * 3);
    for (let i = 0; i < total; i++) {
        const p = i * 4;
        rgb[i * 3] = data[p];
        rgb[i * 3 + 1] = data[p + 1];
        rgb[i * 3 + 2] = data[p + 2];
    }
    const rawImg = new RawImage(rgb, width, height, 3);
    const { pixel_values } = await processor(rawImg);
    const { output } = await model({ input: pixel_values });

    const outData = output.data;
    const mh = output.dims[2];
    const mw = output.dims[3];
    let mn = Infinity, mx = -Infinity;
    for (let i = 0; i < outData.length; i++) {
        const v = outData[i];
        if (v < mn) mn = v;
        if (v > mx) mx = v;
    }
    const span = mx - mn > 1e-6 ? mx - mn : 1;
    const normPred = new Float32Array(outData.length);
    for (let i = 0; i < outData.length; i++) {
        normPred[i] = (outData[i] - mn) / span;
    }
    const alphaAi = resizeFloatMaskBilinear(normPred, mw, mh, width, height);

    // 2. Ước lượng mặt nền mượt B(x,y) từ tập pixel nền chắc chắn theo AI
    let bg0 = borderInfo.bg0;
    if (!bg0) {
        let sr = 0, sg = 0, sb = 0, cnt = 0;
        for (let i = 0; i < total; i += 4) {
            if (alphaAi[i] < 0.01) {
                const p = i * 4;
                sr += data[p]; sg += data[p + 1]; sb += data[p + 2]; cnt++;
            }
        }
        bg0 = cnt > 0 ? { r: sr / cnt, g: sg / cnt, b: sb / cnt } : { r: 128, g: 128, b: 128 };
    }

    const sureBgMask = new Uint8Array(total);
    for (let i = 0; i < total; i++) {
        if (alphaAi[i] < 0.015) {
            const p = i * 4;
            if (Math.hypot(data[p] - bg0.r, data[p + 1] - bg0.g, data[p + 2] - bg0.b) <= 24) {
                sureBgMask[i] = 1;
            }
        }
    }
    const { bgR, bgG, bgB, sigmaY, sigmaC } = fitBackgroundSurface(data, sureBgMask, width, height, bg0);
    const hasKnownBg = sigmaY <= 8.5 && sigmaC <= 6.5;

    // Nếu người dùng truyền --keep-watermark, khôi phục alpha cho ngôi sao 4 cánh góc phải dưới bị RMBG-1.4 ẩn đi
    if (!FILTER_FLOW_WATERMARK && hasKnownBg) {
        const xStart = Math.floor(width * 0.72);
        const yStart = Math.floor(height * 0.65);
        for (let y = yStart; y < height; y++) {
            const row = y * width;
            for (let x = xStart; x < width; x++) {
                const i = row + x;
                if (alphaAi[i] >= 0.5) continue;
                const p = i * 4;
                const r = data[p], g = data[p + 1], b = data[p + 2];
                const sat = Math.max(r, g, b) - Math.min(r, g, b);
                const lum = 0.299 * r + 0.587 * g + 0.114 * b;
                const bgLum = 0.299 * bgR[i] + 0.587 * bgG[i] + 0.114 * bgB[i];
                if (sat <= 14 && lum >= bgLum + 18) {
                    const aStar = clamp((lum - bgLum) / Math.max(20, 235 - bgLum), 0, 1);
                    if (aStar > alphaAi[i]) alphaAi[i] = aStar;
                }
            }
        }
    }

    // 3. Tinh chỉnh cạnh 1px bằng Color Guided Filter và xác định lõi sâu bên trong vật thể
    const alphaGuided = colorGuidedFilter(data, alphaAi, width, height, 3, 0.0003);
    const solidMask = new Uint8Array(total);
    for (let i = 0; i < total; i++) {
        if (alphaAi[i] >= 0.88) solidMask[i] = 1;
    }
    const distFromEdge = computeDistanceTransform(solidMask, width, height, 0);

    const alphaWork = new Float32Array(total);
    for (let i = 0; i < total; i++) {
        if (alphaAi[i] <= 0.004) {
            alphaWork[i] = 0;
        } else if (distFromEdge[i] >= 4.0 && alphaAi[i] >= 0.97) {
            alphaWork[i] = 1;
        } else {
            alphaWork[i] = alphaGuided[i];
        }
    }

    // 4. Tìm màu tiền cảnh thuần F_clean chỉ từ các pixel lõi đục (alpha >= 0.96)
    const { cleanR, cleanG, cleanB } = computeCleanForegroundFromCore(data, alphaWork, width, height);

    // 5. Hiệu chỉnh Alpha vật lý theo nền #808080 đã biết + Áp dụng S-curve (alpha < 0.06 -> 0)
    const sens = clamp(CONFIG.sensitivity, 0.5, 2.0);
    const noiseY = Math.max(4.5, 2.8 * sigmaY) * sens;
    const noiseC = Math.max(3.8, 2.6 * sigmaC) * sens;
    const pocketTolY = 11.5 * sens;
    const pocketTolC = 8.8 * sens;

    const alphaPreCurve = new Float32Array(total);
    const alphaFinal = new Float32Array(total);

    for (let y = 0; y < height; y++) {
        const rowOff = y * width;
        for (let x = 0; x < width; x++) {
            const i = rowOff + x;
            let a = alphaWork[i];
            if (a <= 0.005) {
                alphaPreCurve[i] = 0;
                alphaFinal[i] = 0;
                continue;
            }

            // Chỉ hiệu chỉnh vật lý tại vùng chuyển tiếp / kẽ tóc / viền biên (< 4px tới biên hoặc alpha < 0.98)
            if (hasKnownBg && distFromEdge[i] < 4.0 && a < 0.98) {
                const p = i * 4;
                const r = data[p], g = data[p + 1], b = data[p + 2];
                const br = bgR[i], bg = bgG[i], bb = bgB[i];
                const cr = cleanR[i], cg = cleanG[i], cb = cleanB[i];

                const dCB = calcLumaChromaDiff(r, g, b, br, bg, bb);
                const dfr = cr - br, dfg = cg - bg, dfb = cb - bb;
                const dFB2 = dfr * dfr + dfg * dfg + dfb * dfb;
                const dFB = Math.sqrt(dFB2);

                let maxGrad = 0;
                if (x > 0 && x < width - 1 && y > 0 && y < height - 1) {
                    const n0 = (i - 1) * 4, n1 = (i + 1) * 4, n2 = (i - width) * 4, n3 = (i + width) * 4;
                    maxGrad = Math.max(
                        Math.hypot(data[n0] - r, data[n0 + 1] - g, data[n0 + 2] - b),
                        Math.hypot(data[n1] - r, data[n1 + 1] - g, data[n1 + 2] - b),
                        Math.hypot(data[n2] - r, data[n2 + 1] - g, data[n2 + 2] - b),
                        Math.hypot(data[n3] - r, data[n3 + 1] - g, data[n3 + 2] - b)
                    );
                }

                if (dFB >= 36 && Math.abs(dCB.dy) <= noiseY && dCB.dc <= noiseC) {
                    a = 0;
                } else if (dFB >= 42 && alphaAi[i] < 0.82 && Math.abs(dCB.dy) <= pocketTolY && dCB.dc <= pocketTolC && maxGrad <= 11) {
                    const pocketScore = Math.max(Math.abs(dCB.dy) / pocketTolY, dCB.dc / pocketTolC);
                    if (pocketScore < 0.75) a = 0;
                    else a *= ((pocketScore - 0.75) / 0.25) * 0.35;
                } else if (dFB >= 42) {
                    const drC = r - br, dgC = g - bg, dbC = b - bb;
                    const aLin = clamp((drC * dfr + dgC * dfg + dbC * dfb) / dFB2, 0, 1);
                    const er = drC - aLin * dfr;
                    const eg = dgC - aLin * dfg;
                    const eb = dbC - aLin * dfb;
                    const ePerp = Math.sqrt(er * er + eg * eg + eb * eb);

                    if (ePerp < 22) {
                        const wLine = clamp(1 - (ePerp - 9) / 13, 0, 1);
                        const aCap = Math.min(a, aLin * 1.06 + 0.008);
                        a = a + (aCap - a) * wLine;
                    }
                }
            }

            alphaPreCurve[i] = a;
            alphaFinal[i] = distFromEdge[i] >= 4.0 && a >= 0.98 ? 1 : applyAlphaSCurve(a);
        }
    }

    // 6. Khử ám màu nền #808080 mạnh (Porter-Duff + kéo về F_clean + kẹp độ sáng viền tóc tối)
    applyPhysicsColorDecontamination(data, alphaFinal, alphaPreCurve, bgR, bgG, bgB, cleanR, cleanG, cleanB, total);

    return { skipped: false, holesRemoved: 0, mode: 'ai' };
}

/**
 * Bộ điều phối tách nền theo cờ --mode=ai (mặc định) hoặc --mode=fast (thuần JS).
 */
async function smartRemoveBackground(image) {
    if (USE_FAST_MODE) {
        return smartRemoveBackgroundFast(image);
    }
    try {
        return await hybridRemoveBackgroundAI(image);
    } catch (err) {
        console.warn(` [!] Không thể chạy chế độ AI (${err.message}), tự động chuyển sang --mode=fast...`);
        return smartRemoveBackgroundFast(image);
    }
}

/**
 * Ghép ảnh RGBA đã tách nền lên nền tối #1e1e1e để kiểm chứng trực quan viền tóc bay & kẽ tóc mái.
 */
function compositeOnDarkBg(rgbaImage, pad = 16, bgVal = 0x1e) {
    const { width: sw, height: sh, data: src } = rgbaImage.bitmap;
    const dw = sw + pad * 2;
    const dh = sh + pad * 2;
    const preview = new Jimp({ width: dw, height: dh, color: ((bgVal << 24) | (bgVal << 16) | (bgVal << 8) | 0xff) >>> 0 });
    const dst = preview.bitmap.data;

    for (let y = 0; y < sh; y++) {
        const sRow = y * sw;
        const dRow = (y + pad) * dw + pad;
        for (let x = 0; x < sw; x++) {
            const sp = (sRow + x) * 4;
            const a = src[sp + 3] / 255;
            if (a <= 0) continue;
            const dp = (dRow + x) * 4;
            const oma = 1 - a;
            dst[dp] = Math.round(src[sp] * a + bgVal * oma);
            dst[dp + 1] = Math.round(src[sp + 1] * a + bgVal * oma);
            dst[dp + 2] = Math.round(src[sp + 2] * a + bgVal * oma);
            dst[dp + 3] = 255;
        }
    }
    return preview;
}

// ============================================================================
// BƯỚC 7: TÁCH CỤM VẬT THỂ SẠCH & LỌC WATERMARK GOOGLE FLOW
// ============================================================================

/**
 * Nhận diện watermark ngôi sao 4 cánh trung tính đặc trưng của Google Flow / Gemini ở góc dưới bên phải.
 */
function isGoogleFlowWatermark(comp, imgWidth, imgHeight, data) {
    if (!FILTER_FLOW_WATERMARK) return false;
    const w = comp.maxX - comp.minX + 1;
    const h = comp.maxY - comp.minY + 1;
    const area = comp.pixels.length;

    // Nằm gọn ở góc dưới bên phải, kích thước nhỏ ~24..100px, gần vuông, tỷ lệ lấp đầy hình sao ~0.22..0.52
    if (comp.minX < imgWidth * 0.72 || comp.minY < imgHeight * 0.65) return false;
    if (w < 18 || h < 18 || w > 110 || h > 110 || area > 4500) return false;

    const aspect = w / h;
    if (aspect < 0.80 || aspect > 1.25) return false;

    const fillRatio = area / (w * h);
    if (fillRatio < 0.22 || fillRatio > 0.54) return false;

    // Ngôi sao watermark luôn có màu xám sáng/trắng trung tính (độ bão hòa cực thấp)
    let satSum = 0, lumSum = 0, cnt = 0;
    for (let i = 0; i < comp.pixels.length; i++) {
        const p = comp.pixels[i] * 4;
        if (data[p + 3] < 120) continue;
        const r = data[p], g = data[p + 1], b = data[p + 2];
        satSum += Math.max(r, g, b) - Math.min(r, g, b);
        lumSum += 0.299 * r + 0.587 * g + 0.114 * b;
        cnt++;
    }
    if (cnt === 0) return false;
    const meanSat = satSum / cnt;
    const meanLum = lumSum / cnt;

    return meanSat <= 12 && meanLum >= 145;
}

/**
 * Tính khoảng cách ngắn nhất giữa 2 hình chữ nhật bao (bounding box).
 */
function bboxGap(a, b) {
    const dx = Math.max(0, a.minX - b.maxX, b.minX - a.maxX);
    const dy = Math.max(0, a.minY - b.maxY, b.minY - a.maxY);
    return Math.hypot(dx, dy);
}

/**
 * Tìm các cụm vật thể độc lập, tự động gộp các đầu sợi tóc bay mảnh gần nhân vật chính,
 * lọc bụi nhiễu & watermark, rồi xuất từng file PNG sạch (không bị lem pixel từ vật thể khác).
 */
async function processImage(filePath, baseName) {
    const t0 = Date.now();
    console.log(`Đang xử lý: ${baseName}...`);

    const image = await Jimp.read(filePath);
    const info = await smartRemoveBackground(image);

    const { width, height, data } = image.bitmap;
    const total = width * height;
    const visited = new Uint8Array(total);
    const queue = new Int32Array(total * 2);
    const rawComponents = [];

    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const idx = y * width + x;
            if (visited[idx] || data[idx * 4 + 3] <= COMPONENT_ALPHA_THRESHOLD) continue;

            let head = 0, tail = 0;
            visited[idx] = 1;
            queue[tail++] = x;
            queue[tail++] = y;

            let minX = x, maxX = x, minY = y, maxY = y;
            const pixels = [];

            while (head < tail) {
                const cx = queue[head++];
                const cy = queue[head++];
                const ci = cy * width + cx;
                pixels.push(ci);

                if (cx < minX) minX = cx;
                if (cx > maxX) maxX = cx;
                if (cy < minY) minY = cy;
                if (cy > maxY) maxY = cy;

                // Quét bán kính 2px để nối các chi tiết/sợi tóc mảnh liền kề
                const y0 = Math.max(0, cy - 2), y1 = Math.min(height - 1, cy + 2);
                const x0 = Math.max(0, cx - 2), x1 = Math.min(width - 1, cx + 2);
                for (let ny = y0; ny <= y1; ny++) {
                    const rowOff = ny * width;
                    for (let nx = x0; nx <= x1; nx++) {
                        const ni = rowOff + nx;
                        if (!visited[ni] && data[ni * 4 + 3] > COMPONENT_ALPHA_THRESHOLD) {
                            visited[ni] = 1;
                            queue[tail++] = nx;
                            queue[tail++] = ny;
                        }
                    }
                }
            }

            rawComponents.push({ minX, maxX, minY, maxY, pixels });
        }
    }

    // Gộp các đầu sợi tóc bay nhỏ rời rạc (< 300px) nằm sát một vật thể lớn (khoảng cách <= 16px)
    const majorComps = [];
    const minorComps = [];
    let watermarkSkipped = 0;

    for (const comp of rawComponents) {
        if (isGoogleFlowWatermark(comp, width, height, data)) {
            watermarkSkipped++;
            continue;
        }
        const w = comp.maxX - comp.minX + 1;
        const h = comp.maxY - comp.minY + 1;
        if (w >= MIN_OBJECT_SIZE && h >= MIN_OBJECT_SIZE && comp.pixels.length >= 120) {
            majorComps.push(comp);
        } else if (comp.pixels.length >= 6) {
            minorComps.push(comp);
        }
    }

    for (const frag of minorComps) {
        let bestParent = null;
        let bestGap = 16;
        for (const parent of majorComps) {
            if (parent.pixels.length < 1500) continue;
            const gap = bboxGap(frag, parent);
            if (gap <= bestGap) {
                bestGap = gap;
                bestParent = parent;
            }
        }
        if (bestParent) {
            for (let i = 0; i < frag.pixels.length; i++) {
                bestParent.pixels.push(frag.pixels[i]);
            }
            if (frag.minX < bestParent.minX) bestParent.minX = frag.minX;
            if (frag.maxX > bestParent.maxX) bestParent.maxX = frag.maxX;
            if (frag.minY < bestParent.minY) bestParent.minY = frag.minY;
            if (frag.maxY > bestParent.maxY) bestParent.maxY = frag.maxY;
        }
    }

    // Sắp xếp ổn định từ trên xuống dưới, trái sang phải
    majorComps.sort((a, b) => (Math.abs(a.minY - b.minY) > 40 ? a.minY - b.minY : a.minX - b.minX));

    let objectCount = 0;
    for (const comp of majorComps) {
        // Mở rộng 1px để lấy trọn các pixel bán trong suốt (alpha 1..12) sát rìa cụm
        const minX = Math.max(0, comp.minX - 1);
        const minY = Math.max(0, comp.minY - 1);
        const maxX = Math.min(width - 1, comp.maxX + 1);
        const maxY = Math.min(height - 1, comp.maxY + 1);
        const objWidth = maxX - minX + 1;
        const objHeight = maxY - minY + 1;

        // Vẽ riêng pixel thuộc cụm này (và vành mờ 1px sát nó) lên canvas mới sạch hoàn toàn
        const outImg = new Jimp({ width: objWidth, height: objHeight, color: 0x00000000 });
        const outData = outImg.bitmap.data;
        const written = new Uint8Array(objWidth * objHeight);

        const copyPixel = (gx, gy) => {
            const lx = gx - minX;
            const ly = gy - minY;
            if (lx < 0 || lx >= objWidth || ly < 0 || ly >= objHeight) return;
            const li = ly * objWidth + lx;
            if (written[li]) return;
            const sp = (gy * width + gx) * 4;
            if (data[sp + 3] === 0) return;
            written[li] = 1;
            const dp = li * 4;
            outData[dp] = data[sp];
            outData[dp + 1] = data[sp + 1];
            outData[dp + 2] = data[sp + 2];
            outData[dp + 3] = data[sp + 3];
        };

        for (let i = 0; i < comp.pixels.length; i++) {
            const ci = comp.pixels[i];
            const gx = ci % width;
            const gy = (ci - gx) / width;
            copyPixel(gx, gy);
            // Lấy kèm viền lông tơ siêu mờ (alpha 1..12) giáp trực tiếp pixel vật thể
            if (gx > minX) copyPixel(gx - 1, gy);
            if (gx < maxX) copyPixel(gx + 1, gy);
            if (gy > minY) copyPixel(gx, gy - 1);
            if (gy < maxY) copyPixel(gx, gy + 1);
        }

        objectCount++;
        const itemStem = `${baseName}_item_${String(objectCount).padStart(2, '0')}`;
        const outName = `${itemStem}.png`;
        await outImg.write(path.join(OUTPUT_DIR, outName));

        if (DEBUG_PREVIEW) {
            const previewImg = compositeOnDarkBg(outImg, 16, 0x1e);
            await previewImg.write(path.join(PREVIEW_DIR, `${itemStem}_dark_1e1e1e.png`));
        }
    }

    const elapsed = ((Date.now() - t0) / 1000).toFixed(2);
    const notes = [`mode: ${info.mode || (USE_FAST_MODE ? 'fast' : 'ai')}`];
    if (info.holesRemoved > 0) notes.push(`đục ${info.holesRemoved} lỗ nền kín`);
    if (watermarkSkipped > 0) notes.push(`lọc ${watermarkSkipped} watermark`);
    const noteStr = notes.length ? ` (${notes.join(', ')})` : '';
    console.log(` -> Đã tách được ${objectCount} vật thể từ ${baseName} trong ${elapsed}s${noteStr}`);
}

async function run() {
    const files = fs.readdirSync(INPUT_DIR).filter(f => /\.(png|jpe?g|webp)$/i.test(f));
    if (files.length === 0) {
        console.log('Hãy bỏ ảnh từ Google Flow vào thư mục "raw_images" trước khi chạy!');
        return;
    }

    if (!USE_FAST_MODE) {
        await getAiSegmentationEngine();
    }

    for (const file of files) {
        const ext = path.extname(file);
        const baseName = path.basename(file, ext);
        await processImage(path.join(INPUT_DIR, file), baseName);
    }
    console.log('\nHoàn tất! Kiểm tra kết quả trong thư mục "cut_assets".');
    if (DEBUG_PREVIEW) {
        console.log(`Ảnh kiểm chứng nền tối #1e1e1e đã được xuất vào: "${PREVIEW_DIR}".`);
    }
}

if (require.main === module) {
    run().catch(err => {
        console.error('Lỗi khi xử lý ảnh:', err);
        process.exit(1);
    });
}

module.exports = {
    compositeOnDarkBg,
    smartRemoveBackground,
    smartRemoveBackgroundFast,
    hybridRemoveBackgroundAI,
};
