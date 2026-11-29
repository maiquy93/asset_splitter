const { Jimp } = require('jimp');
const fs = require('fs');
const path = require('path');

// Cấu hình thư mục
const INPUT_DIR = path.join(__dirname, 'raw_images');   // Nơi bỏ ảnh tải từ Google Flow vào
const OUTPUT_DIR = path.join(__dirname, 'cut_assets');  // Nơi xuất ra từng file PNG lẻ

// Ngưỡng sai số màu nền (tăng lên 25-30 nếu còn viền xám, giảm xuống 10 nếu bị ăn vào vật thể)
const COLOR_TOLERANCE = 22;
// Kích thước tối thiểu (pixel) để lọc bỏ các hạt bụi nhiễu nhỏ
const MIN_OBJECT_SIZE = 24;

if (!fs.existsSync(INPUT_DIR)) fs.mkdirSync(INPUT_DIR);
if (!fs.existsSync(OUTPUT_DIR)) fs.mkdirSync(OUTPUT_DIR);

// Kiểm tra 2 màu có gần giống nhau không
function isSimilarColor(c1, c2, tolerance) {
    return (
        Math.abs(c1.r - c2.r) <= tolerance &&
        Math.abs(c1.g - c2.g) <= tolerance &&
        Math.abs(c1.b - c2.b) <= tolerance
    );
}

// Thuật toán Flood-Fill từ 4 góc ảnh để chỉ xóa nền ngoài, bảo vệ màu xám bên trong mái ngói/tường đá
function removeOuterBackground(image) {
    const width = image.bitmap.width;
    const height = image.bitmap.height;
    const data = image.bitmap.data;
    const visited = new Uint8Array(width * height);

    // Lấy màu nền chuẩn tại góc trên cùng bên trái (0,0)
    const bgColor = { r: data[0], g: data[1], b: data[2] };

    const queue = [];
    // Đẩy toàn bộ viền ngoài cùng của bức ảnh vào hàng đợi
    for (let x = 0; x < width; x++) {
        queue.push(x, 0);
        queue.push(x, height - 1);
    }
    for (let y = 0; y < height; y++) {
        queue.push(0, y);
        queue.push(width - 1, y);
    }

    while (queue.length > 0) {
        const y = queue.pop();
        const x = queue.pop();

        if (x < 0 || x >= width || y < 0 || y >= height) continue;
        const idx = y * width + x;
        if (visited[idx]) continue;
        visited[idx] = 1;

        const pIdx = idx * 4;
        const currentColor = { r: data[pIdx], g: data[pIdx + 1], b: data[pIdx + 2] };

        if (isSimilarColor(currentColor, bgColor, COLOR_TOLERANCE)) {
            // Biến pixel nền thành trong suốt
            data[pIdx + 3] = 0;

            // Lan sang 4 hướng xung quanh
            queue.push(x + 1, y);
            queue.push(x - 1, y);
            queue.push(x, y + 1);
            queue.push(x, y - 1);
        }
    }
}

// Tìm các cụm vật thể độc lập (Bounding Boxes) và xuất từng file PNG
async function processImage(filePath, baseName) {
    console.log(`Đang xử lý: ${baseName}...`);
    const image = await Jimp.read(filePath);
    removeOuterBackground(image);

    const width = image.bitmap.width;
    const height = image.bitmap.height;
    const data = image.bitmap.data;
    const visited = new Uint8Array(width * height);
    let objectCount = 0;

    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const idx = y * width + x;
            const alpha = data[idx * 4 + 3];

            // Tìm thấy điểm ảnh thuộc vật thể chưa được duyệt
            if (alpha > 10 && !visited[idx]) {
                let minX = x, maxX = x, minY = y, maxY = y;
                const queue = [x, y];
                visited[idx] = 1;

                while (queue.length > 0) {
                    const cy = queue.pop();
                    const cx = queue.pop();

                    if (cx < minX) minX = cx;
                    if (cx > maxX) maxX = cx;
                    if (cy < minY) minY = cy;
                    if (cy > maxY) maxY = cy;

                    // Quét 8 hướng xung quanh (gộp cả các chi tiết gần nhau trong bán kính 2px)
                    for (let dy = -2; dy <= 2; dy++) {
                        for (let dx = -2; dx <= 2; dx++) {
                            const nx = cx + dx;
                            const ny = cy + dy;
                            if (nx >= 0 && nx < width && ny >= 0 && ny < height) {
                                const nIdx = ny * width + nx;
                                if (!visited[nIdx] && data[nIdx * 4 + 3] > 10) {
                                    visited[nIdx] = 1;
                                    queue.push(nx, ny);
                                }
                            }
                        }
                    }
                }

                const objWidth = maxX - minX + 1;
                const objHeight = maxY - minY + 1;

                // Bỏ qua các chấm nhiễu nhỏ hoặc watermark ngôi sao nhỏ ở góc ảnh Google Flow
                if (objWidth >= MIN_OBJECT_SIZE && objHeight >= MIN_OBJECT_SIZE) {
                    objectCount++;
                    const cropped = image.clone().crop({
                        x: minX,
                        y: minY,
                        w: objWidth,
                        h: objHeight
                    });

                    const outName = `${baseName}_item_${String(objectCount).padStart(2, '0')}.png`;
                    await cropped.write(path.join(OUTPUT_DIR, outName));
                }
            }
        }
    }
    console.log(` -> Đã tách được ${objectCount} vật thể từ ${baseName}`);
}

async function run() {
    const files = fs.readdirSync(INPUT_DIR).filter(f => /\.(png|jpg|jpeg|webp)$/i.test(f));
    if (files.length === 0) {
        console.log('Hãy bỏ ảnh từ Google Flow vào thư mục "raw_images" trước khi chạy!');
        return;
    }

    for (const file of files) {
        const ext = path.extname(file);
        const baseName = path.basename(file, ext);
        await processImage(path.join(INPUT_DIR, file), baseName);
    }
    console.log('\nHoàn tất! Kiểm tra kết quả trong thư mục "cut_assets".');
}

run();