const { Jimp, ResizeStrategy } = require('jimp');
const fs = require('fs');
const path = require('path');

// ============================================================================
// CẤU HÌNH MẶC ĐỊNH - BATCH ANIMATION PROCESSOR (PHASER 3 ATLAS)
// Chuẩn art trong game:
//   - Quái vật (monster - mặc định): chuẩn hiển thị 128x128px, scale tối đa 3x -> texture tối ưu 384px
//   - Nhân vật (character/player)  : chuẩn hiển thị 64x64px,  scale tối đa 3x -> texture tối ưu 192px
//
// Cách chạy:
//   node split_anim.js                                  (mặc định: quái 128x128, auto frame, max 3x -> 384px, Lanczos)
//   node split_anim.js --type=monster                   (quái chuẩn 128x128, max 3x -> tối đa 384px)
//   node split_anim.js --type=character                 (nhân vật chuẩn 64x64, max 3x -> tối đa 192px)
//   node split_anim.js --type=character --max-scale=2   (nhân vật 64x64, max 2x -> tối đa 128px)
//   node split_anim.js --frames=auto                    (tự động đếm đúng số frame thực tế trên từng sheet)
//   node split_anim.js --frames=6 --height=384          (chỉ định cứng số frame & chiều cao texture)
//   node split_anim.js --fit=box --square               (ép vừa khung vuông, xuất ô frame vuông cố định)
//   node split_anim.js --filter=mitchell                (đổi thuật toán lọc: lanczos|lanczos2|mitchell|bicubic|nearest)
//   node split_anim.js --allow-upscale                  (cho phép phóng to nếu ảnh gốc nhỏ hơn target)
//   node split_anim.js 6 256                            (tương thích cú pháp cũ: 6 frame, chiều cao 256px)
//   node split_anim.js --help                           (xem hướng dẫn đầy đủ)
// ============================================================================
const INPUT_DIR = path.join(__dirname, 'raw_anim');
const OUTPUT_DIR = path.join(__dirname, 'cut_anim');

const PRESETS = {
    monster: {
        name: 'monster',
        baseSize: 128,              // Chuẩn kích thước hiển thị gốc 1x của quái vật (128x128px)
        maxScale: 3,                // Hệ số phóng to tối đa theo cấp độ quái (3x -> 384px)
    },
    character: {
        name: 'character',
        baseSize: 64,               // Chuẩn kích thước hiển thị gốc 1x của nhân vật (64x64px)
        maxScale: 3,                // Hệ số phóng to tối đa khi zoom/scale (3x -> 192px)
    },
};

const PRESET_ALIASES = {
    monster: 'monster',
    mob: 'monster',
    enemy: 'monster',
    boss: 'monster',
    quai: 'monster',
    character: 'character',
    char: 'character',
    player: 'character',
    hero: 'character',
    npc: 'character',
};

const FILTER_STRATEGIES = {
    lanczos: ResizeStrategy.LANCZOS,
    lanczos2: ResizeStrategy.LANCZOS2,
    mitchell: ResizeStrategy.MITCHELL,
    bicubic: ResizeStrategy.BICUBIC,
    hermite: ResizeStrategy.HERMITE,
    bilinear: ResizeStrategy.BILINEAR,
    nearest: ResizeStrategy.NEAREST_NEIGHBOR,
};

const DEFAULT_PRESET = 'monster';
const DEFAULT_FRAME_COUNT = null;   // null = chế độ auto (tự động nhận diện số frame thực tế trên từng sheet)
const DEFAULT_MAX_SCALE = PRESETS[DEFAULT_PRESET].maxScale;
const DEFAULT_TARGET_HEIGHT = PRESETS[DEFAULT_PRESET].baseSize * DEFAULT_MAX_SCALE; // 384px
const DEFAULT_FILTER = 'lanczos';   // Lọc Lanczos + Premultiplied Alpha giữ sắc nét chi tiết, không vỡ hạt
const DEFAULT_FIT_MODE = 'height';  // 'height' (đồng bộ chiều cao giữa idle/attack) | 'box' (vừa khung vuông)
const STANDARD_GRAY_BG = { r: 128, g: 128, b: 128 }; // Nền xám trung tính mặc định #808080
const COLOR_TOLERANCE = 28;         // Ngưỡng sai lệch màu khi Flood-Fill xóa nền 4 cạnh (mỗi kênh RGB)
const DEFRINGE_TOLERANCE = 40;      // Ngưỡng màu gần nền cho lượt de-fringe 1px chống viền xám bẩn
const DEFRINGE_MAX_SAT = 15;        // Độ bão hòa tối đa max(R,G,B)-min(R,G,B) khi de-fringe
const INNER_HOLE_CHANNEL_TOL = 22;  // Ngưỡng lệch mỗi kênh RGB khi đục lỗ nền kín bên trong sprite
const INNER_HOLE_MAX_SAT = 14;      // Ngưỡng độ bão hòa màu trung tính cho lỗ nền kín
const ALPHA_THRESHOLD = 10;         // Ngưỡng alpha xác định pixel đục (foreground)
const WATERMARK_BOX_SIZE = 150;     // Vùng quét watermark góc dưới bên phải (150x150px)
const MIN_COMPONENT_AREA = 12;      // Bỏ bụi nhiễu liên thông 8-hướng < 12px
const SPLIT_MARGIN_RATIO = 0.20;    // Bỏ 20% hai đầu mép cụm khi tìm rãnh mỏng nhất để tách 2 frame dính nhau
const FOOT_BAND_RATIO = 0.15;       // 15% dải chiều cao sát đáy để tính tâm chân/gốc (footCenterX)
const PADDING = 4;                  // Padding 4px xung quanh canvas chuẩn trước khi xuất
const SUPPORTED_EXT_REGEX = /\.(png|jpe?g|webp)$/i;

// ============================================================================
// TIỆN ÍCH PARSE THAM SỐ, TÊN FILE & CẤU HÌNH ENTITY
// ============================================================================

function printUsage() {
    console.log(`
Sử dụng: node split_anim.js [tùy chọn] [frameCount|auto] [targetHeight]

Preset chuẩn art game:
  --type=monster    (mặc định) Quái vật chuẩn 128x128px, maxScale=3x -> texture tối đa 384px
  --type=character  Nhân vật chuẩn 64x64px,  maxScale=3x -> texture tối đa 192px
  (--preset=..., --monster, --character, --char, --player cũng được hỗ trợ)

Tùy chọn kích thước & chất lượng:
  --frames=<N|auto>     Số frame mỗi sheet (mặc định: auto - tự động đếm số frame thực tế)
  --base-size=<PX>      Kích thước hiển thị gốc 1x (mặc định: 128 cho monster, 64 cho character)
  --max-scale=<M>       Hệ số phóng to tối đa trong game (mặc định: ${DEFAULT_MAX_SCALE})
  --height=<H>          Ghi đè trực tiếp chiều cao texture đích (px)
  --filter=<NAME>       Bộ lọc resize: lanczos (mặc định), lanczos2, mitchell, bicubic, hermite, bilinear, nearest
  --fit=<height|box>    Cách tính tỷ lệ: height (mặc định, đồng bộ chiều cao theo idle) hoặc box (vừa khung vuông)
  --allow-upscale       Cho phép phóng to nếu frame gốc nhỏ hơn target (mặc định: giữ nguyên độ phân giải gốc)
  --square              Đóng khung mỗi frame thành ô vuông (khóa tâm chân ngang, sát đáy chân)
  --help, -h            Hiển thị hướng dẫn này
`.trim());
}

/**
 * Parse tham số dòng lệnh:
 *   node split_anim.js [--type=monster|character] [--frames=auto|6] [--max-scale=3] [--filter=lanczos] ...
 * Vẫn tương thích ngược cú pháp cũ:
 *   node split_anim.js <frameCount> <targetHeight>
 */
function parseCliOptions(argv) {
    let preset = DEFAULT_PRESET;
    let frameCount = DEFAULT_FRAME_COUNT;
    let baseSize = null;
    let maxScale = null;
    let explicitTargetHeight = null;
    let filter = DEFAULT_FILTER;
    let fitMode = DEFAULT_FIT_MODE;
    let allowUpscale = false;
    let square = false;
    let help = false;
    const positionalArgs = [];

    for (const arg of argv.slice(2)) {
        if (arg === '--help' || arg === '-h') {
            help = true;
        } else if (arg.toLowerCase() === 'auto') {
            positionalArgs.push('auto');
        } else if (/^\d+$/.test(arg)) {
            const n = parseInt(arg, 10);
            if (n > 0) positionalArgs.push(n);
        } else if (arg === '--monster' || arg === '--mob' || arg === '--boss') {
            preset = 'monster';
        } else if (arg === '--character' || arg === '--char' || arg === '--player') {
            preset = 'character';
        } else if (arg.startsWith('--type=') || arg.startsWith('--preset=')) {
            const raw = arg.slice(arg.indexOf('=') + 1).trim().toLowerCase();
            if (PRESET_ALIASES[raw]) {
                preset = PRESET_ALIASES[raw];
            } else {
                console.warn(`Cảnh báo: Không nhận diện được preset "${raw}", dùng mặc định "${DEFAULT_PRESET}".`);
            }
        } else if (arg.startsWith('--frames=')) {
            const raw = arg.slice('--frames='.length).trim().toLowerCase();
            if (raw === 'auto') {
                frameCount = null;
            } else {
                const n = parseInt(raw, 10);
                if (Number.isFinite(n) && n > 0) {
                    frameCount = n;
                } else {
                    console.warn(`Cảnh báo: Giá trị --frames="${raw}" không hợp lệ, dùng mặc định "auto".`);
                }
            }
        } else if (arg.startsWith('--base-size=') || arg.startsWith('--base=')) {
            const px = parseInt(arg.slice(arg.indexOf('=') + 1), 10);
            if (Number.isFinite(px) && px > 0) baseSize = px;
        } else if (arg.startsWith('--max-scale=') || arg.startsWith('--scale=')) {
            const s = parseFloat(arg.slice(arg.indexOf('=') + 1));
            if (Number.isFinite(s) && s > 0) maxScale = s;
        } else if (arg.startsWith('--height=') || arg.startsWith('--target-height=')) {
            const h = parseInt(arg.slice(arg.indexOf('=') + 1), 10);
            if (Number.isFinite(h) && h > 0) explicitTargetHeight = h;
        } else if (arg.startsWith('--filter=')) {
            const f = arg.slice('--filter='.length).trim().toLowerCase();
            if (FILTER_STRATEGIES[f]) {
                filter = f;
            } else {
                console.warn(`Cảnh báo: Không hỗ trợ bộ lọc "${f}", dùng mặc định "${DEFAULT_FILTER}".`);
            }
        } else if (arg.startsWith('--fit=')) {
            const mode = arg.slice('--fit='.length).trim().toLowerCase();
            if (mode === 'height' || mode === 'box') {
                fitMode = mode;
            } else {
                console.warn(`Cảnh báo: Không hỗ trợ fit mode "${mode}", dùng mặc định "${DEFAULT_FIT_MODE}".`);
            }
        } else if (arg === '--allow-upscale' || arg === '--exact-size') {
            allowUpscale = true;
        } else if (arg === '--no-upscale') {
            allowUpscale = false;
        } else if (arg === '--square') {
            square = true;
        }
    }

    if (positionalArgs.length >= 1) {
        frameCount = positionalArgs[0] === 'auto' ? null : positionalArgs[0];
    }
    if (positionalArgs.length >= 2 && typeof positionalArgs[1] === 'number') {
        explicitTargetHeight = positionalArgs[1];
    }

    const presetConfig = PRESETS[preset] || PRESETS[DEFAULT_PRESET];
    const resolvedBaseSize = baseSize ?? presetConfig.baseSize;
    const resolvedMaxScale = maxScale ?? presetConfig.maxScale;
    const targetHeight = explicitTargetHeight ?? Math.max(1, Math.round(resolvedBaseSize * resolvedMaxScale));

    return {
        preset: presetConfig.name,
        frameCount,
        baseSize: resolvedBaseSize,
        maxScale: resolvedMaxScale,
        targetHeight,
        filter,
        fitMode,
        allowUpscale,
        square,
        help,
    };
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
 * Lưu kèm `sprite_metrics` (baseSize, maxScale, displayScale từng action) để Phaser 3 scale chuẩn.
 */
function updateEntityConfig(entityDir, entityId, processedItems, spriteOptions = null) {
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
    const existingActionMetrics =
        existing.sprite_metrics &&
        typeof existing.sprite_metrics.actions === 'object' &&
        existing.sprite_metrics.actions !== null
            ? { ...existing.sprite_metrics.actions }
            : {};

    for (const entry of processedItems) {
        const actionName = typeof entry === 'string' ? entry : entry && entry.action;
        if (!actionName) continue;
        if (!mergedActions.includes(actionName)) {
            mergedActions.push(actionName);
        }
        if (entry && typeof entry === 'object') {
            existingActionMetrics[actionName] = {
                frameW: entry.frameW,
                frameH: entry.frameH,
                displayScale: entry.displayScale,
                frames: entry.frames,
            };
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

    if (spriteOptions) {
        config.sprite_metrics = {
            preset: spriteOptions.preset,
            baseSize: spriteOptions.baseSize,
            maxScale: spriteOptions.maxScale,
            targetHeight: spriteOptions.targetHeight,
            fitMode: spriteOptions.fitMode,
            filter: spriteOptions.filter,
            actions: existingActionMetrics,
        };
    }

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

function getColorSaturation(r, g, b) {
    return Math.max(r, g, b) - Math.min(r, g, b);
}

// ============================================================================
// BƯỚC 1: TIỀN XỬ LÝ - TÁCH NỀN 2-PASS (ƯU TIÊN #808080) + XÓA WATERMARK GÓC DƯỚI PHẢI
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
 * Ưu tiên nhận diện nền chuẩn #808080 (RGB 128,128,128) nếu phần lớn pixel 4 cạnh
 * nằm gần màu xám trung tính này; trả về tâm xám thực tế của biên ảnh để khớp độ lệch nhẹ từ AI.
 */
function detectStandardGrayBorderBg(data, width, height) {
    let total = 0;
    let transparent = 0;
    let nearGrayCount = 0;
    let sumR = 0;
    let sumG = 0;
    let sumB = 0;

    const sample = (x, y) => {
        const p = (y * width + x) * 4;
        total++;
        if (data[p + 3] <= ALPHA_THRESHOLD) {
            transparent++;
            return;
        }
        const r = data[p], g = data[p + 1], b = data[p + 2];
        if (isSimilarColor(r, g, b, STANDARD_GRAY_BG, 20) && getColorSaturation(r, g, b) <= DEFRINGE_MAX_SAT) {
            nearGrayCount++;
            sumR += r;
            sumG += g;
            sumB += b;
        }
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
        return { alreadyTransparent: true, bgColor: null };
    }

    const opaque = total - transparent;
    if (opaque > 0 && nearGrayCount / opaque >= 0.5) {
        return {
            alreadyTransparent: false,
            bgColor: {
                r: Math.round(sumR / nearGrayCount),
                g: Math.round(sumG / nearGrayCount),
                b: Math.round(sumB / nearGrayCount),
                isStandardGray: true,
            },
        };
    }

    return { alreadyTransparent: false, bgColor: null };
}

/**
 * Tách nền 2-Pass (KHÔNG dùng Global Color Key để bảo vệ chi tiết xám/giáp/đá bên trong sprite):
 *  - Ưu tiên nhận diện nền chuẩn #808080 nếu phần lớn 4 cạnh nằm gần màu này; fallback detectBorderBgColor.
 *  - Pass 1: Flood-Fill BFS từ 4 cạnh (mặc định tolerance = 28), sau đó de-fringe nhẹ 1px ở biên giáp vùng trong suốt.
 *  - Pass 2: Đục lỗ nền kín bên trong thân/lá/rễ (mỗi kênh <= 22, trung tính <= 14, meanDist <= 16, stdDev <= 12, contrast >= 0.40).
 */
function removeBackgroundFloodFill(image, tolerance = COLOR_TOLERANCE) {
    const { width, height, data } = image.bitmap;
    const grayCheck = detectStandardGrayBorderBg(data, width, height);
    if (grayCheck.alreadyTransparent) {
        return { bgColor: null, innerHolesRemoved: 0, defringeRemoved: 0 };
    }

    let bgColor = grayCheck.bgColor;
    if (!bgColor) {
        const fallback = detectBorderBgColor(data, width, height);
        if (!fallback) {
            return { bgColor: null, innerHolesRemoved: 0, defringeRemoved: 0 };
        }
        bgColor = { ...fallback, isStandardGray: false };
    }

    const isNeutralBg = bgColor.isStandardGray || getColorSaturation(bgColor.r, bgColor.g, bgColor.b) <= DEFRINGE_MAX_SAT;
    const total = width * height;
    const visited = new Uint8Array(total);
    const queue = new Int32Array(total * 2);
    let head = 0;
    let tail = 0;

    // Pass 1: Flood-Fill BFS từ 4 cạnh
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

    // Lượt de-fringe nhẹ 1px ở các pixel biên giáp vùng trong suốt (tránh viền xám bẩn quanh sprite)
    let defringeRemoved = 0;
    const defringeTol = Math.max(tolerance + 12, DEFRINGE_TOLERANCE);
    const isGrayFringePixel = (r, g, b) => {
        if (getColorSaturation(r, g, b) > DEFRINGE_MAX_SAT) return false;
        return (
            isSimilarColor(r, g, b, bgColor, defringeTol) ||
            (bgColor.isStandardGray && isSimilarColor(r, g, b, STANDARD_GRAY_BG, defringeTol))
        );
    };

    if (isNeutralBg) {
        const fringeToClear = [];
        for (let y = 0; y < height; y++) {
            for (let x = 0; x < width; x++) {
                const idx = y * width + x;
                const p = idx * 4;
                if (data[p + 3] <= ALPHA_THRESHOLD) continue;

                const touchesTransparent =
                    (x > 0 && data[(idx - 1) * 4 + 3] <= ALPHA_THRESHOLD) ||
                    (x + 1 < width && data[(idx + 1) * 4 + 3] <= ALPHA_THRESHOLD) ||
                    (y > 0 && data[(idx - width) * 4 + 3] <= ALPHA_THRESHOLD) ||
                    (y + 1 < height && data[(idx + width) * 4 + 3] <= ALPHA_THRESHOLD);

                if (touchesTransparent && isGrayFringePixel(data[p], data[p + 1], data[p + 2])) {
                    fringeToClear.push(idx);
                }
            }
        }
        for (let i = 0; i < fringeToClear.length; i++) {
            data[fringeToClear[i] * 4 + 3] = 0;
        }
        defringeRemoved += fringeToClear.length;
    }

    // Pass 2: Đục các lỗ nền khép kín bị kẹt bên trong thân/lá/rễ
    let innerHolesRemoved = 0;
    const holeVis = new Uint8Array(total);
    const removedHolePixels = [];
    const contrastSq = 24 * 24;

    const isHoleCandidate = (r, g, b) => {
        if (!isSimilarColor(r, g, b, bgColor, INNER_HOLE_CHANNEL_TOL)) return false;
        if (isNeutralBg && getColorSaturation(r, g, b) > INNER_HOLE_MAX_SAT) return false;
        return true;
    };

    for (let y = 1; y < height - 1; y++) {
        for (let x = 1; x < width - 1; x++) {
            const startIdx = y * width + x;
            if (data[startIdx * 4 + 3] <= ALPHA_THRESHOLD || holeVis[startIdx]) continue;
            const sp = startIdx * 4;
            if (!isHoleCandidate(data[sp], data[sp + 1], data[sp + 2])) continue;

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
                    const nr = data[np], ng = data[np + 1], nb = data[np + 2];
                    if (isHoleCandidate(nr, ng, nb)) {
                        if (!holeVis[ni]) {
                            holeVis[ni] = 1;
                            queue[t++] = nx;
                            queue[t++] = ny;
                        }
                    } else {
                        borderTotal++;
                        const dr = nr - bgColor.r;
                        const dg = ng - bgColor.g;
                        const db = nb - bgColor.b;
                        if (dr * dr + dg * dg + db * db >= contrastSq) borderContrast++;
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

            if (meanDist <= 16 && stdDev <= 12 && contrastRatio >= 0.40) {
                innerHolesRemoved++;
                for (let i = 0; i < pixels.length; i++) {
                    const pi = pixels[i];
                    data[pi * 4 + 3] = 0;
                    removedHolePixels.push(pi);
                }
            }
        }
    }

    // De-fringe nhẹ 1px xung quanh miệng các lỗ nền kín vừa đục để sạch viền xám trong hốc lá/rễ
    if (isNeutralBg && removedHolePixels.length > 0) {
        const innerFringe = [];
        const checked = new Uint8Array(total);
        for (let i = 0; i < removedHolePixels.length; i++) {
            const ci = removedHolePixels[i];
            const cx = ci % width;
            const cy = (ci - cx) / width;
            const neighbors = [
                cx > 0 ? ci - 1 : -1,
                cx + 1 < width ? ci + 1 : -1,
                cy > 0 ? ci - width : -1,
                cy + 1 < height ? ci + width : -1,
            ];
            for (let d = 0; d < 4; d++) {
                const ni = neighbors[d];
                if (ni < 0 || checked[ni]) continue;
                checked[ni] = 1;
                const np = ni * 4;
                if (data[np + 3] > ALPHA_THRESHOLD && isGrayFringePixel(data[np], data[np + 1], data[np + 2])) {
                    innerFringe.push(ni);
                }
            }
        }
        for (let i = 0; i < innerFringe.length; i++) {
            data[innerFringe[i] * 4 + 3] = 0;
        }
        defringeRemoved += innerFringe.length;
    }

    return { bgColor, innerHolesRemoved, defringeRemoved };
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
// BƯỚC 2: BLOB-FIRST FRAME EXTRACTION (HỖ TRỢ --frames=auto & --frames=<N>)
// ============================================================================

function buildFrameCluster(pixels, width) {
    let minX = width;
    let maxX = -1;
    let minY = Infinity;
    let maxY = -1;

    for (let i = 0; i < pixels.length; i++) {
        const idx = pixels[i];
        const px = idx % width;
        const py = (idx - px) / width;
        if (px < minX) minX = px;
        if (px > maxX) maxX = px;
        if (py < minY) minY = py;
        if (py > maxY) maxY = py;
    }

    return {
        pixels,
        minX,
        maxX,
        minY,
        maxY,
        w: maxX - minX + 1,
        h: maxY - minY + 1,
        area: pixels.length,
    };
}

function bboxDistance(a, b) {
    const dx = Math.max(0, a.minX - b.maxX, b.minX - a.maxX);
    const dy = Math.max(0, a.minY - b.maxY, b.minY - a.maxY);
    return Math.hypot(dx, dy);
}

function mergeTwoClusters(a, b) {
    const mergedPixels = a.pixels.concat(b.pixels);
    const minX = Math.min(a.minX, b.minX);
    const maxX = Math.max(a.maxX, b.maxX);
    const minY = Math.min(a.minY, b.minY);
    const maxY = Math.max(a.maxY, b.maxY);
    return {
        pixels: mergedPixels,
        minX,
        maxX,
        minY,
        maxY,
        w: maxX - minX + 1,
        h: maxY - minY + 1,
        area: mergedPixels.length,
    };
}

/**
 * Quét mật độ cột pixel bên trong RIÊNG một cụm (bỏ 20% hai đầu mép) để tìm rãnh mỏng nhất.
 * Kết hợp kiểm tra vùng chân (30% sát đáy) để tránh cắt nhầm vào thân khi phần đầu/lá của 2 frame chồng lên nhau.
 */
function analyzeClusterSplit(cluster, width) {
    const { pixels, minX, maxY, w, h } = cluster;
    if (w < 6) return null;

    const col = new Int32Array(w);
    const botCol = new Int32Array(w);
    const botMinY = maxY - Math.floor(h * 0.30);

    for (let i = 0; i < pixels.length; i++) {
        const idx = pixels[i];
        const px = idx % width;
        const py = (idx - px) / width;
        const rx = px - minX;
        col[rx]++;
        if (py >= botMinY) botCol[rx]++;
    }

    const margin = Math.max(1, Math.floor(w * SPLIT_MARGIN_RATIO));
    const start = margin;
    const end = w - 1 - margin;
    if (end <= start) return null;

    const mid = (w - 1) / 2;

    // 1. Tìm rãnh mật độ cột mỏng nhất thuần túy trong [20%..80%]
    let minCol = Infinity;
    for (let x = start; x <= end; x++) {
        if (col[x] < minCol) minCol = col[x];
    }

    let fullRelX = Math.floor(mid);
    let fullBestDist = Infinity;
    let x = start;
    while (x <= end) {
        if (col[x] === minCol) {
            const runStart = x;
            while (x + 1 <= end && col[x + 1] === minCol) x++;
            const runMid = Math.floor((runStart + x) / 2);
            const distToMid = Math.abs(runMid - mid);
            if (distToMid < fullBestDist) {
                fullBestDist = distToMid;
                fullRelX = runMid;
            }
        }
        x++;
    }

    let fPeakL = 0;
    let fPeakR = 0;
    for (let k = 0; k < fullRelX; k++) if (col[k] > fPeakL) fPeakL = col[k];
    for (let k = fullRelX + 1; k < w; k++) if (col[k] > fPeakR) fPeakR = col[k];

    // 2. Kiểm tra rãnh ở dải đáy (30% vùng chân/rễ) và rãnh có trọng số đáy
    let bMin = Infinity;
    let bRelX = fullRelX;
    let bBestDist = Infinity;
    for (let k = start; k <= end; k++) {
        const d = Math.abs(k - mid);
        if (botCol[k] < bMin || (botCol[k] === bMin && d < bBestDist)) {
            bMin = botCol[k];
            bRelX = k;
            bBestDist = d;
        }
    }

    let bPeakL = 0;
    let bPeakR = 0;
    for (let k = 0; k < bRelX; k++) if (botCol[k] > bPeakL) bPeakL = botCol[k];
    for (let k = bRelX + 1; k < w; k++) if (botCol[k] > bPeakR) bPeakR = botCol[k];

    let bestWeightedScore = Infinity;
    let weightedRelX = fullRelX;
    let weightedBestDist = Infinity;
    for (let k = start; k <= end; k++) {
        const score = col[k] + botCol[k] * 2;
        const d = Math.abs(k - mid);
        if (score < bestWeightedScore || (score === bestWeightedScore && d < weightedBestDist)) {
            bestWeightedScore = score;
            weightedRelX = k;
            weightedBestDist = d;
        }
    }

    const fRat = minCol / Math.max(1, Math.min(fPeakL, fPeakR));
    const fBal = Math.min(fPeakL, fPeakR) / Math.max(1, Math.max(fPeakL, fPeakR));
    const bRat = bMin / Math.max(1, Math.min(bPeakL, bPeakR));
    const bBal = Math.min(bPeakL, bPeakR) / Math.max(1, Math.max(bPeakL, bPeakR));

    // Nếu rãnh toàn chiều cao đã sâu rõ rệt thì dùng đúng fullRelX; ngược lại ưu tiên weightedRelX tránh cắt vào gốc/thân
    const chosenRelX = fRat <= 0.25 ? fullRelX : weightedRelX;

    return {
        cutX: minX + chosenRelX,
        minCol,
        fRat,
        fBal,
        bRat,
        bBal,
    };
}

function splitClusterAtX(cluster, cutX, width) {
    const leftPixels = [];
    const rightPixels = [];
    for (let i = 0; i < cluster.pixels.length; i++) {
        const idx = cluster.pixels[i];
        if ((idx % width) < cutX) {
            leftPixels.push(idx);
        } else {
            rightPixels.push(idx);
        }
    }
    if (leftPixels.length === 0 || rightPixels.length === 0) return null;
    return [buildFrameCluster(leftPixels, width), buildFrameCluster(rightPixels, width)];
}

/**
 * Tách frame thông minh theo hướng Blob-First (không chia đều ảnh):
 *  1. Gom toàn bộ thành phần liên thông 8-hướng (bỏ bụi nhiễu < 12px).
 *  2. Phân loại cụm chính (area >= max(150, maxArea * 0.08)) và mảnh rời nhỏ,
 *     tự động gộp mảnh rời vào cụm chính gần nhất theo khoảng cách giữa 2 bounding box.
 *  3. Tự tách các cụm bị dính pixel ở chế độ auto (hoặc khớp đúng expectedFrames = N khi chỉ định cứng).
 *  4. Sắp xếp các frame theo thứ tự từ trái sang phải (minX).
 */
function extractFramesSmart(image, expectedFrames = null) {
    const { width, height, data } = image.bitmap;
    const total = width * height;
    const visited = new Uint8Array(total);
    const queue = new Int32Array(total * 2);
    const components = [];

    // 1. Gom toàn bộ thành phần liên thông 8-hướng (bỏ bụi nhiễu < 12px)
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
            while (head < tail) {
                const cx = queue[head++];
                const cy = queue[head++];
                const ci = cy * width + cx;
                compPixels.push(ci);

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

            if (compPixels.length >= MIN_COMPONENT_AREA) {
                components.push(buildFrameCluster(compPixels, width));
            }
        }
    }

    if (components.length === 0) {
        return [];
    }

    // 2. Phân loại cụm chính và mảnh rời nhỏ (giọt nước dãi, tia chém, đạn bắn, lá rơi)
    let maxArea = 0;
    for (let i = 0; i < components.length; i++) {
        if (components[i].area > maxArea) maxArea = components[i].area;
    }
    const mainAreaThreshold = Math.max(150, maxArea * 0.08);

    const mainFrames = [];
    const smallFragments = [];
    for (let i = 0; i < components.length; i++) {
        if (components[i].area >= mainAreaThreshold) {
            mainFrames.push(components[i]);
        } else {
            smallFragments.push(components[i]);
        }
    }

    // Fallback nếu toàn bộ thành phần đều nhỏ hơn 150px (sprite rất nhỏ)
    if (mainFrames.length === 0) {
        let largestIdx = 0;
        for (let i = 1; i < smallFragments.length; i++) {
            if (smallFragments[i].area > smallFragments[largestIdx].area) largestIdx = i;
        }
        mainFrames.push(smallFragments.splice(largestIdx, 1)[0]);
    }

    // Ở chế độ auto (expectedFrames == null), tự tách các cụm bị dính chân/rễ giữa nhiều frame
    // trong khi vẫn giữ nguyên các frame tấn công vươn người lớn (chỉ có 1 gốc thân/chân).
    const hasExplicitTarget = Number.isInteger(expectedFrames) && expectedFrames > 0;
    if (!hasExplicitTarget) {
        let splitHappened = true;
        let safetySteps = 0;
        while (splitHappened && safetySteps < 32) {
            splitHappened = false;
            safetySteps++;

            const sortedWidths = mainFrames.map(c => c.w).sort((a, b) => a - b);
            const medianW = sortedWidths[Math.floor(sortedWidths.length / 2)];

            for (let i = 0; i < mainFrames.length; i++) {
                const c = mainFrames[i];
                const sp = analyzeClusterSplit(c, width);
                if (!sp) continue;

                const isDeepFused =
                    sp.fRat <= 0.25 &&
                    sp.fBal >= 0.60 &&
                    sp.bRat <= 0.35 &&
                    sp.bBal >= 0.50;

                const isOversizedFused =
                    mainFrames.length >= 2 &&
                    c.w >= medianW * 1.85 &&
                    c.w / c.h >= 1.45 &&
                    sp.fRat <= 0.45 &&
                    sp.fBal >= 0.65 &&
                    sp.bRat <= 0.25 &&
                    sp.bBal >= 0.60;

                if (isDeepFused || isOversizedFused) {
                    const parts = splitClusterAtX(c, sp.cutX, width);
                    if (parts) {
                        mainFrames.splice(i, 1, parts[0], parts[1]);
                        splitHappened = true;
                        break;
                    }
                }
            }
        }
    }

    // Gộp mọi mảnh rời nhỏ vào cụm chính gần nhất theo khoảng cách giữa 2 bounding box
    if (smallFragments.length > 0 && mainFrames.length > 0) {
        const coreBoxes = mainFrames.map(m => ({
            minX: m.minX,
            maxX: m.maxX,
            minY: m.minY,
            maxY: m.maxY,
            centerX: (m.minX + m.maxX) / 2,
        }));

        for (let i = 0; i < smallFragments.length; i++) {
            const frag = smallFragments[i];
            const fragCenterX = (frag.minX + frag.maxX) / 2;
            let bestIdx = 0;
            let bestDist = Infinity;
            let bestCenterDist = Infinity;

            for (let j = 0; j < coreBoxes.length; j++) {
                const d = bboxDistance(frag, coreBoxes[j]);
                const cd = Math.abs(fragCenterX - coreBoxes[j].centerX);
                if (d < bestDist - 1e-6 || (Math.abs(d - bestDist) <= 1e-6 && cd < bestCenterDist)) {
                    bestDist = d;
                    bestCenterDist = cd;
                    bestIdx = j;
                }
            }

            mainFrames[bestIdx] = mergeTwoClusters(mainFrames[bestIdx], frag);
        }
    }

    // 3. Xử lý khi user có chỉ định cứng expectedFrames = N
    if (hasExplicitTarget) {
        // Nếu thừa cụm -> lặp lại việc gộp 2 cụm gần nhau nhất theo trục X
        while (mainFrames.length > expectedFrames) {
            let bestA = 0;
            let bestB = 1;
            let bestGapX = Infinity;
            let bestCenterDist = Infinity;

            for (let i = 0; i < mainFrames.length; i++) {
                const a = mainFrames[i];
                const ca = (a.minX + a.maxX) / 2;
                for (let j = i + 1; j < mainFrames.length; j++) {
                    const b = mainFrames[j];
                    const cb = (b.minX + b.maxX) / 2;
                    const gapX = Math.max(0, a.minX - b.maxX, b.minX - a.maxX);
                    const centerDist = Math.abs(ca - cb);
                    if (gapX < bestGapX || (gapX === bestGapX && centerDist < bestCenterDist)) {
                        bestGapX = gapX;
                        bestCenterDist = centerDist;
                        bestA = i;
                        bestB = j;
                    }
                }
            }

            const merged = mergeTwoClusters(mainFrames[bestA], mainFrames[bestB]);
            mainFrames.splice(bestB, 1);
            mainFrames.splice(bestA, 1, merged);
        }

        // Nếu thiếu cụm (2 frame dính pixel vào nhau) -> chỉ chọn cụm rộng nhất để cắt tại rãnh mỏng nhất
        while (mainFrames.length < expectedFrames) {
            let widestIdx = -1;
            let maxW = 0;
            for (let i = 0; i < mainFrames.length; i++) {
                if (mainFrames[i].w > maxW) {
                    maxW = mainFrames[i].w;
                    widestIdx = i;
                }
            }
            if (widestIdx < 0) break;

            const targetCluster = mainFrames[widestIdx];
            const sp = analyzeClusterSplit(targetCluster, width);
            if (!sp) break;

            const parts = splitClusterAtX(targetCluster, sp.cutX, width);
            if (!parts) break;

            mainFrames.splice(widestIdx, 1, parts[0], parts[1]);
        }
    }

    // 4. Sắp xếp các frame theo thứ tự từ trái sang phải (minX)
    mainFrames.sort((a, b) => (a.minX !== b.minX ? a.minX - b.minX : a.minY - b.minY));

    return mainFrames.map((f, index) => ({
        index,
        pixels: f.pixels,
        minX: f.minX,
        maxX: f.maxX,
        minY: f.minY,
        maxY: f.maxY,
        w: f.w,
        h: f.h,
        area: f.area,
    }));
}

// ============================================================================
// BƯỚC 3: CHUẨN HÓA TÂM CHÂN, RESIZE CHẤT LƯỢNG CAO & XUẤT PHASER 3 ATLAS
// ============================================================================

/**
 * Premultiply alpha trước khi nội suy màu để loại bỏ hiện tượng viền tối/bẩn
 * (alpha bleeding) quanh biên các chi tiết sáng và hiệu ứng bán trong suốt.
 */
function premultiplyAlpha(image) {
    const data = image.bitmap.data;
    for (let i = 0; i < data.length; i += 4) {
        const a = data[i + 3];
        if (a === 0) {
            data[i] = 0;
            data[i + 1] = 0;
            data[i + 2] = 0;
        } else if (a < 255) {
            const factor = a / 255;
            data[i] = Math.round(data[i] * factor);
            data[i + 1] = Math.round(data[i + 1] * factor);
            data[i + 2] = Math.round(data[i + 2] * factor);
        }
    }
}

/**
 * Un-premultiply alpha sau khi resize và khử nhiễu alpha cực mờ (<= 2/255)
 * sinh ra do ringing của bộ lọc sắc nét (Lanczos/Bicubic).
 */
function unpremultiplyAlpha(image) {
    const data = image.bitmap.data;
    for (let i = 0; i < data.length; i += 4) {
        const a = data[i + 3];
        if (a <= 2) {
            data[i] = 0;
            data[i + 1] = 0;
            data[i + 2] = 0;
            data[i + 3] = 0;
        } else if (a < 255) {
            const inv = 255 / a;
            data[i] = Math.min(255, Math.round(data[i] * inv));
            data[i + 1] = Math.min(255, Math.round(data[i + 1] * inv));
            data[i + 2] = Math.min(255, Math.round(data[i + 2] * inv));
        }
    }
}

/**
 * Resize frame với thuật toán chất lượng cao (mặc định Lanczos + Premultiplied Alpha).
 * Bỏ qua hoàn toàn nếu kích thước giữ nguyên (giữ 100% pixel ảnh gốc).
 */
function resizeFrameHighQuality(frameCanvas, targetW, targetH, filterName = DEFAULT_FILTER) {
    const srcW = frameCanvas.bitmap.width;
    const srcH = frameCanvas.bitmap.height;
    if (srcW === targetW && srcH === targetH) {
        return;
    }

    const strategy = FILTER_STRATEGIES[filterName] || ResizeStrategy.LANCZOS;
    if (strategy === ResizeStrategy.NEAREST_NEIGHBOR) {
        frameCanvas.resize({ w: targetW, h: targetH, mode: strategy });
        return;
    }

    premultiplyAlpha(frameCanvas);
    frameCanvas.resize({ w: targetW, h: targetH, mode: strategy });
    unpremultiplyAlpha(frameCanvas);
}

/**
 * Tính giá trị trung vị (median) của một mảng số.
 */
function computeMedian(values) {
    if (!Array.isArray(values) || values.length === 0) return 0;
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 1
        ? sorted[mid]
        : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Tính tọa độ tâm chân/gốc (footCenterX) bằng trung bình cộng tọa độ X của các pixel
 * thuộc 15% dải chiều cao sát đáy của frame (vùng gốc rễ / bàn chân).
 */
function computeFootCenterX(frame, imageWidth) {
    const footBandMinY = frame.maxY - Math.floor((frame.h - 1) * FOOT_BAND_RATIO);
    let sumX = 0;
    let count = 0;

    for (let k = 0; k < frame.pixels.length; k++) {
        const idx = frame.pixels[k];
        const sx = idx % imageWidth;
        const sy = (idx - sx) / imageWidth;
        if (sy >= footBandMinY) {
            sumX += sx;
            count++;
        }
    }

    if (count === 0) {
        return Math.round((frame.minX + frame.maxX) / 2);
    }
    return Math.round(sumX / count);
}

/**
 * Tính toán kích thước texture đầu ra bảo toàn chất lượng cho chuẩn game
 * (quái 128x128 scale tối đa 3x -> 384px, nhân vật 64x64 -> 192px).
 * Hỗ trợ truyền `sharedScaleRatio` (và `sharedDisplayScale`) để đồng bộ tỷ lệ tuyệt đối
 * giữa tất cả các action (idle/attack/skill) của cùng một entity.
 */
function computeTargetDimensions(canvasW, canvasH, options) {
    const {
        targetHeight = DEFAULT_TARGET_HEIGHT,
        baseSize = PRESETS[DEFAULT_PRESET].baseSize,
        fitMode = DEFAULT_FIT_MODE,
        allowUpscale = false,
        square = false,
        sharedScaleRatio = null,
        sharedDisplayScale = null,
        refDimOverride = null,
    } = options;

    let scaleRatio;
    if (Number.isFinite(sharedScaleRatio) && sharedScaleRatio > 0) {
        scaleRatio = sharedScaleRatio;
    } else {
        const refDim =
            Number.isFinite(refDimOverride) && refDimOverride > 0
                ? refDimOverride
                : fitMode === 'box'
                    ? Math.max(canvasW, canvasH)
                    : canvasH;
        scaleRatio = targetHeight / refDim;
        if (!allowUpscale && scaleRatio > 1) {
            scaleRatio = 1;
        }
    }

    const contentW = Math.max(1, Math.round(canvasW * scaleRatio));
    const contentH = Math.max(1, Math.round(canvasH * scaleRatio));

    let frameW = contentW;
    let frameH = contentH;
    if (square) {
        const sq = Math.max(contentW, contentH);
        frameW = sq;
        frameH = sq;
    }

    let displayScale;
    if (Number.isFinite(sharedDisplayScale) && sharedDisplayScale > 0) {
        displayScale = sharedDisplayScale;
    } else if (Number.isFinite(refDimOverride) && refDimOverride > 0) {
        const scaledRefDim = Math.max(1, Math.round(refDimOverride * scaleRatio));
        displayScale = Number((baseSize / scaledRefDim).toFixed(4));
    } else {
        const displayRefDim = fitMode === 'box' ? Math.max(contentW, contentH) : contentH;
        displayScale = Number((baseSize / displayRefDim).toFixed(4));
    }

    return {
        scaleRatio,
        contentW,
        contentH,
        frameW,
        frameH,
        displayScale,
    };
}

async function processAnimSheet(filePath, entityDir, entityId, actionName, frameCount, targetHeightOrOptions, extraOptions = {}) {
    const resolvedOptions =
        typeof targetHeightOrOptions === 'object' && targetHeightOrOptions !== null
            ? {
                  preset: DEFAULT_PRESET,
                  baseSize: PRESETS[DEFAULT_PRESET].baseSize,
                  maxScale: DEFAULT_MAX_SCALE,
                  targetHeight: DEFAULT_TARGET_HEIGHT,
                  filter: DEFAULT_FILTER,
                  fitMode: DEFAULT_FIT_MODE,
                  allowUpscale: false,
                  square: false,
                  sharedScaleRatio: null,
                  sharedDisplayScale: null,
                  useMedianHeightRef: false,
                  ...targetHeightOrOptions,
              }
            : {
                  preset: DEFAULT_PRESET,
                  baseSize: PRESETS[DEFAULT_PRESET].baseSize,
                  maxScale: DEFAULT_MAX_SCALE,
                  targetHeight: targetHeightOrOptions || DEFAULT_TARGET_HEIGHT,
                  filter: DEFAULT_FILTER,
                  fitMode: DEFAULT_FIT_MODE,
                  allowUpscale: false,
                  square: false,
                  sharedScaleRatio: null,
                  sharedDisplayScale: null,
                  useMedianHeightRef: false,
                  ...extraOptions,
              };

    const expectedFrames = Number.isInteger(frameCount) && frameCount > 0 ? frameCount : null;
    const {
        preset,
        baseSize,
        maxScale,
        targetHeight,
        filter,
        fitMode,
        allowUpscale,
        square,
        sharedScaleRatio,
        sharedDisplayScale,
        useMedianHeightRef,
    } = resolvedOptions;
    const fileName = path.basename(filePath);
    console.log(
        `\n[${entityId}/${actionName}] Đang xử lý "${fileName}" ` +
        `(N=${expectedFrames ?? 'auto'}, preset=${preset} [${baseSize}px x${maxScale}], targetMax=${targetHeight}px, filter=${filter}` +
        (Number.isFinite(sharedScaleRatio) && sharedScaleRatio > 0 ? `, sharedScale=${sharedScaleRatio.toFixed(4)}` : '') +
        `)...`
    );

    const image = await Jimp.read(filePath);
    const { width, data } = image.bitmap;

    // 1. Tiền xử lý 2-Pass: xóa nền ưu tiên #808080 (tolerance = 28) + de-fringe + đục lỗ kín & xóa watermark góc dưới phải
    const { bgColor, innerHolesRemoved, defringeRemoved } = removeBackgroundFloodFill(image, COLOR_TOLERANCE);
    const removedWatermarks = removeBottomRightWatermark(image);

    if (bgColor) {
        console.log(
            ` -> Đã xóa nền RGB(${bgColor.r}, ${bgColor.g}, ${bgColor.b})` +
            (bgColor.isStandardGray ? ' [chuẩn #808080]' : ' [fallback border]') +
            ` (tolerance=${COLOR_TOLERANCE})` +
            (defringeRemoved > 0 ? ` | De-fringe ${defringeRemoved}px` : '') +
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

    // 2. Tách frame thông minh theo hướng Blob-First (hỗ trợ auto & chỉ định cứng N)
    const trimmedFrames = extractFramesSmart(image, expectedFrames);
    if (trimmedFrames.length === 0) {
        console.warn(` -> Cảnh báo: Không trích xuất được frame nào từ "${fileName}". Bỏ qua.`);
        return null;
    }

    console.log(
        ` -> Tách Blob-First: ${trimmedFrames.length} frame ` +
        `[${trimmedFrames.map((f, idx) => `#${idx + 1}:${f.w}x${f.h}`).join(', ')}]`
    );

    // 3. Khóa tâm chân/gốc (Foot-Anchor Alignment) trên 15% dải chiều cao sát đáy
    let maxLeft = 0;
    let maxRight = 0;
    let maxH = 0;

    for (const f of trimmedFrames) {
        const footCenterX = computeFootCenterX(f, width);
        f.footCenterX = footCenterX;
        const leftExtent = footCenterX - f.minX;
        const rightExtent = f.maxX - footCenterX;
        if (leftExtent > maxLeft) maxLeft = leftExtent;
        if (rightExtent > maxRight) maxRight = rightExtent;
        if (f.h > maxH) maxH = f.h;
    }

    const halfW = Math.max(maxLeft, maxRight);
    const canvasW = halfW * 2 + PADDING * 2;
    const canvasH = maxH + PADDING * 2;
    const anchorX = halfW + PADDING;

    // Nếu entity không có sheet idle và đây là sheet đầu tiên, lấy chiều cao trung vị làm chuẩn tính sharedScaleRatio
    let refDimOverride = null;
    if (!(Number.isFinite(sharedScaleRatio) && sharedScaleRatio > 0) && useMedianHeightRef) {
        const medianH = Math.round(computeMedian(trimmedFrames.map(f => f.h))) + PADDING * 2;
        if (fitMode === 'box') {
            const medianW = Math.round(computeMedian(trimmedFrames.map(f => f.w))) + PADDING * 2;
            refDimOverride = Math.max(medianW, medianH);
        } else {
            refDimOverride = medianH;
        }
    }

    // Tính kích thước đích (đồng bộ sharedScaleRatio giữa các action của cùng entity)
    const {
        scaleRatio,
        contentW,
        contentH,
        frameW,
        frameH,
        displayScale,
    } = computeTargetDimensions(canvasW, canvasH, {
        ...resolvedOptions,
        sharedScaleRatio,
        sharedDisplayScale,
        refDimOverride,
    });

    // Tạo ảnh Texture Atlas ghép ngang toàn bộ frame đã chuẩn hóa (không xuất file frame lẻ)
    const atlasImageName = `${actionName}_atlas.png`;
    const atlasJsonName = `${actionName}_atlas.json`;
    const atlasWidth = frameW * trimmedFrames.length;
    const atlasHeight = frameH;
    const atlasImage = new Jimp({ width: atlasWidth, height: atlasHeight, color: 0x00000000 });
    const atlasData = atlasImage.bitmap.data;

    const atlasFrames = {};
    const cellOffsetX = Math.floor((frameW - contentW) / 2);
    const cellOffsetY = frameH - contentH; // Căn sát đáy chân (pivot y = 1)

    for (let i = 0; i < trimmedFrames.length; i++) {
        const f = trimmedFrames[i];
        const frameCanvas = new Jimp({ width: canvasW, height: canvasH, color: 0x00000000 });
        const dst = frameCanvas.bitmap.data;

        // Dán sao cho footCenterX trùng đúng tâm ngang (halfW + PADDING), sát đáy (canvasH - PADDING - f.h)
        const pasteX = anchorX - (f.footCenterX - f.minX);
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

        // Resize bằng bộ lọc chất lượng cao + Premultiplied Alpha (giữ nguyên nếu kích thước không đổi)
        resizeFrameHighQuality(frameCanvas, contentW, contentH, filter);

        // Chép frame vào đúng ô trong ảnh atlas (căn giữa X, sát đáy Y nếu dùng --square)
        const atlasFrameX = i * frameW;
        const resizedData = frameCanvas.bitmap.data;
        const rowBytes = contentW * 4;
        for (let row = 0; row < contentH; row++) {
            const srcStart = row * rowBytes;
            const dstStart = ((cellOffsetY + row) * atlasWidth + atlasFrameX + cellOffsetX) * 4;
            atlasData.set(resizedData.subarray(srcStart, srcStart + rowBytes), dstStart);
        }

        const frameKey = `${actionName}_frame_${String(i + 1).padStart(2, '0')}`;

        // Định dạng chuẩn Phaser 3 Texture Atlas (JSON Hash) với tâm chân pivot (0.5, 1)
        atlasFrames[frameKey] = {
            frame: { x: atlasFrameX, y: 0, w: frameW, h: frameH },
            rotated: false,
            trimmed: false,
            spriteSourceSize: { x: 0, y: 0, w: frameW, h: frameH },
            sourceSize: { w: frameW, h: frameH },
            pivot: { x: 0.5, y: 1 },
        };
    }

    // Xuất ảnh atlas và file JSON chuẩn Phaser 3 vào cut_anim/<entity_id>/
    await atlasImage.write(path.join(entityDir, atlasImageName));

    const atlasJson = {
        frames: atlasFrames,
        meta: {
            app: 'split_anim.js',
            version: '3.0',
            image: atlasImageName,
            format: 'RGBA8888',
            size: { w: atlasWidth, h: atlasHeight },
            scale: '1',
            preset,
            baseSize,
            maxScale,
            fitMode,
            frameSize: { w: frameW, h: frameH },
            displayScale,
            resizeFilter: scaleRatio === 1 ? 'native' : filter,
        },
    };
    fs.writeFileSync(path.join(entityDir, atlasJsonName), JSON.stringify(atlasJson, null, 2) + '\n', 'utf8');

    const resizeInfo =
        scaleRatio === 1
            ? 'giữ nguyên gốc 100%'
            : `${scaleRatio < 1 ? 'downscale' : 'upscale'} ${scaleRatio.toFixed(2)}x, ${filter}`;
    const displayW1x = Math.round(frameW * displayScale);
    const displayH1x = Math.round(frameH * displayScale);
    const displayWMax = Math.round(frameW * displayScale * maxScale);
    const displayHMax = Math.round(frameH * displayScale * maxScale);

    console.log(
        ` -> Thành công: ${trimmedFrames.length} frame | Foot-Anchor Canvas ${canvasW}x${canvasH}px (halfW=${halfW}) -> ` +
        `Xuất ${frameW}x${frameH}px (${resizeInfo}) | Atlas ${atlasWidth}x${atlasHeight}px\n` +
        ` -> Tương thích game: 1x=${displayW1x}x${displayH1x}px (setScale(${displayScale})), ` +
        `tối đa ${maxScale}x=${displayWMax}x${displayHMax}px (setScale(${Number((displayScale * maxScale).toFixed(4))})) -> ` +
        `cut_anim/${entityId}/${atlasImageName}`
    );

    return {
        action: actionName,
        frames: trimmedFrames.length,
        rawW: canvasW,
        rawH: canvasH,
        frameW,
        frameH,
        displayScale,
        scaleRatio,
        atlasWidth,
        atlasHeight,
        square,
        allowUpscale,
    };
}

// ============================================================================
// ĐIỀU PHỐI BATCH PROCESSOR: QUÉT raw_anim -> GOM NHÓM THEO entity_id -> cut_anim
// ============================================================================
async function run() {
    const cliOptions = parseCliOptions(process.argv);
    if (cliOptions.help) {
        printUsage();
        return;
    }

    const { preset, frameCount, baseSize, maxScale, targetHeight, filter, fitMode, allowUpscale, square } = cliOptions;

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
            `preset=${preset} (chuẩn 1x=${baseSize}px, maxScale=${maxScale}x -> targetMax=${targetHeight}px), ` +
            `frames=${frameCount ?? 'auto'}, filter=${filter}, fit=${fitMode}, ` +
            `${allowUpscale ? 'allowUpscale' : 'noUpscale'}${square ? ', square' : ''} ===`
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

            // Đồng bộ tỷ lệ scale (sharedScaleRatio) chuẩn theo idle (hoặc chiều cao trung vị sheet đầu tiên nếu không có idle)
            const hasIdle = items.some(item => item.action === 'idle');
            let sharedScaleRatio = null;
            let sharedDisplayScale = null;
            const succeededResults = [];

            for (const item of items) {
                const filePath = path.join(INPUT_DIR, item.file);
                const sheetOptions = {
                    ...cliOptions,
                    sharedScaleRatio,
                    sharedDisplayScale,
                    useMedianHeightRef: !hasIdle && sharedScaleRatio === null,
                };
                const result = await processAnimSheet(
                    filePath,
                    entityDir,
                    entityId,
                    item.action,
                    frameCount,
                    sheetOptions
                );
                if (result) {
                    if (sharedScaleRatio === null) {
                        sharedScaleRatio = result.scaleRatio;
                        sharedDisplayScale = result.displayScale;
                    }
                    succeededResults.push(result);
                    totalProcessed++;
                }
            }

            if (succeededResults.length > 0) {
                const config = updateEntityConfig(entityDir, entityId, succeededResults, cliOptions);
                console.log(
                    `\n[${entityId}] Đã cập nhật cut_anim/${entityId}/entity_config.json ` +
                    `(name="${config.name}", actions=[${config.actions.join(', ')}], baseSize=${baseSize}px, maxScale=${maxScale}x, ` +
                    `sharedScale=${sharedScaleRatio !== null ? sharedScaleRatio.toFixed(4) : 'auto'})`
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
    PRESETS,
    FILTER_STRATEGIES,
    printUsage,
    parseCliOptions,
    sanitizeSlug,
    parseEntityAndAction,
    formatEntityDisplayName,
    updateEntityConfig,
    removeBackgroundFloodFill,
    removeBottomRightWatermark,
    extractFramesSmart,
    computeMedian,
    computeFootCenterX,
    premultiplyAlpha,
    unpremultiplyAlpha,
    resizeFrameHighQuality,
    computeTargetDimensions,
    processAnimSheet,
    run,
};
