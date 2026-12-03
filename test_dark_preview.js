const { Jimp } = require('jimp');
const fs = require('fs');
const path = require('path');
const { compositeOnDarkBg } = require('./split');

function getCliArg(prefix) {
    const found = process.argv.slice(2).find(a => a.startsWith(prefix));
    return found ? found.slice(prefix.length) : null;
}

const ASSETS_DIR = path.resolve(getCliArg('--in=') || path.join(__dirname, 'cut_assets'));
const PREVIEW_DIR = path.resolve(getCliArg('--out=') || path.join(__dirname, 'debug_preview'));

/**
 * Đo chỉ số viền xám trung tính (#808080 halo) trên các pixel bán trong suốt (15 <= alpha <= 230)
 * nằm giáp vùng lõi tối (tóc đen/nâu đậm) để kiểm chứng định lượng bên cạnh ảnh trực quan #1e1e1e.
 */
function analyzeEdgeHalo(image) {
    const { width, height, data } = image.bitmap;
    let semiCount = 0;
    let grayHaloCount = 0;

    for (let y = 2; y < height - 2; y++) {
        const row = y * width;
        for (let x = 2; x < width - 2; x++) {
            const i = row + x;
            const p = i * 4;
            const a = data[p + 3];
            if (a < 15 || a > 230) continue;
            semiCount++;

            const r = data[p], g = data[p + 1], b = data[p + 2];
            const lum = 0.299 * r + 0.587 * g + 0.114 * b;
            const sat = Math.max(r, g, b) - Math.min(r, g, b);

            // Kiểm tra lân cận 5x5 có lõi tóc tối đục (alpha >= 245, lum <= 50) hay không
            let nearDarkCore = false;
            let nearBrightCore = false;
            for (let dy = -2; dy <= 2; dy++) {
                for (let dx = -2; dx <= 2; dx++) {
                    const np = ((y + dy) * width + (x + dx)) * 4;
                    if (data[np + 3] < 245) continue;
                    const nLum = 0.299 * data[np] + 0.587 * data[np + 1] + 0.114 * data[np + 2];
                    if (nLum <= 50) nearDarkCore = true;
                    if (nLum >= 95) nearBrightCore = true;
                }
            }

            // Pixel bán trong suốt cạnh lõi tối thuần túy mà vẫn mang màu xám sáng trung tính (#808080) -> gray halo
            if (nearDarkCore && !nearBrightCore && sat <= 12 && lum >= 75) {
                grayHaloCount++;
            }
        }
    }

    const haloRatio = semiCount > 0 ? (grayHaloCount / semiCount) * 100 : 0;
    return { semiCount, grayHaloCount, haloRatio };
}

async function runPreviewTest() {
    if (!fs.existsSync(ASSETS_DIR)) {
        console.error(`Không tìm thấy thư mục "${ASSETS_DIR}". Hãy chạy "node split.js" trước!`);
        process.exit(1);
    }
    if (!fs.existsSync(PREVIEW_DIR)) {
        fs.mkdirSync(PREVIEW_DIR, { recursive: true });
    }

    const files = fs.readdirSync(ASSETS_DIR).filter(f => /\.png$/i.test(f));
    if (files.length === 0) {
        console.log(`Chưa có file PNG nào trong "${ASSETS_DIR}". Hãy chạy "node split.js" trước!`);
        return;
    }

    console.log(`Đang ghép ${files.length} ảnh từ "${path.basename(ASSETS_DIR)}" lên nền tối #1e1e1e...`);
    for (const file of files) {
        const fullPath = path.join(ASSETS_DIR, file);
        const img = await Jimp.read(fullPath);
        const preview = compositeOnDarkBg(img, 20, 0x1e);

        const stem = path.basename(file, '.png');
        const outPath = path.join(PREVIEW_DIR, `${stem}_dark_1e1e1e.png`);
        await preview.write(outPath);

        const stats = analyzeEdgeHalo(img);
        console.log(
            ` [OK] ${file} -> ${path.basename(outPath)} | ` +
            `Biên bán trong suốt: ${stats.semiCount} px | Gray halo cạnh tóc tối: ${stats.grayHaloCount} px (${stats.haloRatio.toFixed(2)}%)`
        );
    }

    console.log(`\nHoàn tất kiểm chứng! Xem ảnh ghép nền tối #1e1e1e tại: "${PREVIEW_DIR}"`);
}

runPreviewTest().catch(err => {
    console.error('Lỗi khi tạo ảnh preview nền tối:', err);
    process.exit(1);
});
