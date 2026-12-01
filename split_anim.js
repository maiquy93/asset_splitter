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

// Danh sách hành động chuẩn & hậu tố hợp lệ để tách chính xác <entity_id>_<action>
// kể cả khi tên quái/nhân vật có 3, 4, 5+ từ (vd: huyet_hoe_yeu, thiet_bi_co_thu, bach_cot_tinh_vuong_boss)
// và action có nhiều thành phần (vd: skill_1, skill_2, attack_heavy_1, walk_left, special_attack, tan_cong_1).
const PRIMARY_ACTION_WORDS = new Set([
    // Đứng yên / di chuyển
    'idle', 'stand', 'standing', 'breathe', 'breathing', 'wait', 'waiting', 'rest', 'resting',
    'walk', 'walking', 'run', 'running', 'sprint', 'sprinting', 'move', 'moving',
    'patrol', 'chase', 'flee', 'retreat', 'advance',
    'fly', 'flying', 'hover', 'hovering', 'glide', 'gliding', 'float', 'floating',
    'swim', 'swimming', 'climb', 'climbing', 'crawl', 'crawling', 'crouch', 'crouching',
    'sneak', 'sneaking', 'jump', 'jumping', 'leap', 'leaping', 'hop', 'fall', 'falling',
    'land', 'landing', 'dash', 'dashing', 'dodge', 'dodging', 'evade', 'evading',
    'roll', 'rolling', 'slide', 'sliding', 'blink', 'teleport', 'teleporting', 'warp',
    'burrow', 'emerge', 'spawn', 'spawning', 'despawn', 'appear', 'disappear', 'vanish',
    'turn', 'turning', 'sit', 'sitting', 'sleep', 'sleeping', 'wake', 'waking',

    // Tấn công / kỹ năng / chiến đấu
    'attack', 'attacking', 'atk', 'hit', 'hitting', 'strike', 'striking',
    'slash', 'slashing', 'stab', 'stabbing', 'thrust', 'swing', 'swinging',
    'chop', 'bash', 'smash', 'smashing', 'slam', 'slamming', 'stomp', 'stomping',
    'punch', 'punching', 'kick', 'kicking', 'bite', 'biting', 'claw', 'clawing',
    'scratch', 'whip', 'sweep', 'cleave', 'lunge', 'pounce', 'grab', 'grabbing',
    'shoot', 'shooting', 'shot', 'fire', 'firing', 'throw', 'throwing', 'toss',
    'spit', 'spitting', 'breath', 'beam', 'laser', 'blast', 'bolt', 'wave', 'nova',
    'explode', 'explosion', 'detonate', 'erupt', 'eruption',
    'skill', 'sk', 'spell', 'cast', 'casting', 'channel', 'channeling', 'magic',
    'ult', 'ultimate', 'special', 'super', 'combo', 'finisher', 'burst', 'barrage', 'volley',
    'charge', 'charging', 'spin', 'spinning', 'whirlwind', 'push', 'pull',
    'roar', 'roaring', 'howl', 'howling', 'scream', 'shriek', 'taunt', 'taunting',
    'summon', 'summoning', 'revive', 'resurrect', 'transform', 'transforming', 'morph', 'evolve',
    'enrage', 'enraging', 'berserk', 'rage', 'buff', 'debuff', 'heal', 'healing', 'cure',
    'shield', 'barrier', 'curse', 'poison', 'burn', 'freeze', 'shock', 'zap', 'drain', 'absorb',

    // Phòng thủ / trúng đòn / tử vong / tương tác
    'block', 'blocking', 'guard', 'guarding', 'defend', 'defending', 'parry', 'parrying', 'counter',
    'hurt', 'damage', 'damaged', 'dmg', 'pain', 'flinch', 'stagger', 'stun', 'stunned', 'dizzy',
    'knockback', 'knockdown', 'frozen',
    'die', 'dying', 'death', 'dead', 'defeat', 'defeated', 'ko',
    'victory', 'win', 'winning', 'celebrate', 'lose', 'intro', 'outro',
    'interact', 'talk', 'talking', 'eat', 'eating', 'drink', 'drinking',
    'work', 'mine', 'mining', 'fish', 'fishing', 'dig', 'digging', 'gather', 'craft',
    'open', 'close', 'carry', 'pickup', 'drop', 'equip', 'reload', 'aim', 'aiming', 'draw', 'sheathe',

    // Từ khóa action tiếng Việt không dấu ít trùng tên quái
    'chieu',
]);

// Các action cốt lõi xác nhận một entity độc lập khi đối chiếu hàng loạt
const CORE_ENTITY_ACTION_ROOTS = new Set([
    'idle', 'stand', 'standing', 'walk', 'walking', 'run', 'running', 'move', 'moving',
    'fly', 'flying', 'swim', 'swimming',
    'attack', 'attacking', 'atk', 'skill', 'sk', 'spell', 'cast', 'casting',
    'ult', 'ultimate', 'special', 'combo',
    'die', 'dying', 'death', 'dead', 'hurt', 'damage', 'damaged', 'dmg',
    'spawn', 'jump', 'jumping', 'dash', 'dashing', 'dodge', 'block', 'guard', 'defend', 'parry',
    'tan_cong', 'di_chuyen', 'dung_yen', 'ky_nang', 'tuyet_chieu', 'tu_vong', 'phong_thu', 'bi_danh',
]);

// Action gốc có thể ôm thêm từ action/mô tả phía sau (vd: skill_1_hit, skill_heal_2, attack_slash_1, special_roar)
const UMBRELLA_ACTION_HEADS = new Set([
    'skill', 'sk', 'attack', 'atk', 'spell', 'cast',
    'ult', 'ultimate', 'special', 'combo',
]);

// Action container rất đặc trưng: nếu đứng ngay trước cụm action tùy chỉnh (vd: huyet_hoe_yeu_skill_root_1) vẫn gom vào action
const STRONG_ACTION_CONTAINERS = new Set([
    'skill', 'sk', 'spell', 'ult', 'ultimate',
]);

const ACTION_DIRECTION_WORDS = new Set([
    'up', 'down', 'left', 'right', 'front', 'back', 'side', 'top', 'bottom',
    'north', 'south', 'east', 'west', 'ne', 'nw', 'se', 'sw', 'n', 's', 'e', 'w',
    'forward', 'backward', 'fwd', 'bwd', 'diag', 'diagonal',
    'trai', 'phai', 'len', 'xuong', 'truoc', 'sau', 'ngang',
]);

const FALLBACK_DIRECTION_WORDS = new Set([
    'up', 'down', 'left', 'right', 'front', 'back', 'side',
    'north', 'south', 'east', 'west', 'ne', 'nw', 'se', 'sw',
    'forward', 'backward', 'fwd', 'bwd',
    'trai', 'phai', 'len', 'xuong', 'truoc', 'sau',
]);

const ACTION_PHASE_WORDS = new Set([
    'start', 'begin', 'init', 'intro', 'prep', 'prepare', 'windup', 'anticipation', 'ready',
    'mid', 'middle', 'loop', 'hold', 'active', 'release', 'impact', 'hit',
    'end', 'finish', 'outro', 'recover', 'recovery', 'cooldown', 'cd', 'reset',
    'in', 'out', 'enter', 'exit', 'land', 'fall',
    'dau', 'giua', 'cuoi',
]);

const ACTION_QUALIFIER_WORDS = new Set([
    'light', 'heavy', 'strong', 'weak', 'fast', 'slow', 'quick',
    'normal', 'basic', 'regular', 'special', 'super', 'mega', 'ultra', 'hyper', 'ex', 'plus', 'max', 'final', 'alt', 'full',
    'crit', 'critical', 'melee', 'ranged', 'range', 'close', 'far', 'long', 'short',
    'aoe', 'single', 'multi', 'chain', 'charged', 'air', 'aerial', 'ground',
    'phys', 'physical', 'passive', 'test', 'new', 'old', 'fix', 'fixed',
    'anim', 'animation', 'sheet', 'sprite', 'spritesheet', 'atlas',
    'manh', 'nhe', 'nhanh', 'cham',
]);

const COMPOUND_ACTION_PHRASES = new Set([
    // Attack compounds
    'heavy_attack', 'light_attack', 'normal_attack', 'basic_attack', 'special_attack',
    'strong_attack', 'quick_attack', 'fast_attack', 'power_attack', 'super_attack',
    'mega_attack', 'ultimate_attack', 'ult_attack', 'crit_attack', 'critical_attack',
    'melee_attack', 'ranged_attack', 'range_attack', 'close_attack',
    'jump_attack', 'air_attack', 'aerial_attack', 'dash_attack', 'run_attack', 'running_attack',
    'charge_attack', 'charged_attack', 'spin_attack', 'combo_attack', 'aoe_attack',
    'magic_attack', 'skill_attack', 'bite_attack', 'claw_attack', 'tail_attack',
    'slam_attack', 'smash_attack', 'slash_attack', 'stab_attack', 'shoot_attack',
    'area_attack', 'counter_attack', 'sneak_attack', 'stealth_attack', 'plunge_attack',
    'ground_attack', 'double_attack', 'triple_attack', 'multi_attack',
    'heavy_atk', 'light_atk', 'normal_atk', 'basic_atk', 'special_atk', 'ult_atk',
    'attack_combo', 'attack_heavy', 'attack_light', 'attack_special',

    // Skill / Spell compounds
    'special_skill', 'ultimate_skill', 'ult_skill', 'super_skill', 'active_skill', 'passive_skill',
    'aoe_skill', 'buff_skill', 'debuff_skill', 'heal_skill', 'attack_skill', 'magic_skill',
    'summon_skill', 'dash_skill', 'cast_skill', 'use_skill', 'skill_cast', 'skill_combo',
    'cast_spell', 'cast_magic', 'cast_buff', 'cast_heal', 'cast_ult', 'channel_spell',

    // Idle / Movement compounds
    'combat_idle', 'battle_idle', 'fight_idle', 'ready_idle', 'alert_idle', 'aggro_idle',
    'fly_idle', 'flying_idle', 'hover_idle', 'swim_idle', 'crouch_idle', 'sit_idle',
    'sleep_idle', 'hurt_idle', 'injured_idle', 'weak_idle', 'enrage_idle', 'rage_idle',
    'crouch_walk', 'sneak_walk', 'stealth_walk', 'combat_walk', 'injured_walk', 'slow_walk', 'fast_walk',
    'double_jump', 'triple_jump', 'wall_jump', 'wall_slide', 'wall_climb',
    'jump_start', 'jump_mid', 'jump_fall', 'jump_land', 'jump_end',
    'air_dash', 'back_dash', 'dash_back', 'back_step', 'step_back', 'side_step',
    'dodge_roll', 'combat_roll',

    // Hit / Status / Defense compounds
    'take_hit', 'get_hit', 'hit_react', 'hit_reaction', 'take_damage', 'take_dmg',
    'receive_hit', 'receive_damage', 'on_hit', 'be_hit',
    'knock_back', 'knock_down', 'knock_up', 'stand_up', 'get_up', 'wake_up', 'rise_up',
    'power_up', 'level_up', 'charge_up', 'speed_up', 'wind_up',
    'sit_down', 'lie_down', 'fall_down', 'lay_down',
    'guard_break', 'block_hit', 'shield_block', 'shield_bash', 'shield_slam', 'shield_up', 'parry_hit',

    // Monster move compounds
    'ground_slam', 'ground_smash', 'ground_pound', 'earth_shatter', 'body_slam',
    'tail_whip', 'tail_sweep', 'wing_flap', 'wing_beat',
    'fire_breath', 'ice_breath', 'poison_breath', 'poison_spit', 'acid_spit',
    'web_shot', 'bow_shot', 'arrow_shot', 'charge_shot', 'rapid_fire', 'self_destruct',

    // Action tiếng Việt không dấu (2 từ)
    'tan_cong', 'ky_nang', 'tuyet_chieu', 'di_chuyen', 'dung_yen',
    'phong_thu', 'ne_tranh', 'hoi_mau', 'trieu_hoi', 'bi_danh',
    'tu_vong', 'gong_luc', 'bien_hinh', 'cuong_no', 'lam_choang',
    'no_tung', 'chay_bo', 'di_bo', 'nhay_len', 'roi_xuong',
    'dam_xuong', 'phun_doc', 'phun_lua',
]);

// Từ chỉ cấp bậc / biến thể thực thể: tránh gộp nhầm thực thể con (vd: slime_boss_roar) vào thực thể cha (slime)
const ENTITY_VARIANT_GUARD_WORDS = new Set([
    'boss', 'mini', 'elite', 'king', 'queen', 'lord', 'elder', 'ancient', 'giant',
    'mob', 'enemy', 'npc', 'hero', 'player', 'char', 'character', 'minion', 'pet', 'mount',
    'yeu', 'thu', 'vuong', 'tinh', 'quy', 'than', 'quai',
]);

function stripTrailingDigits(token) {
    const match = /^([a-z]+)(\d+)$/.exec(token || '');
    return match ? match[1] : (token || '');
}

function isPrimaryActionToken(token) {
    if (!token) return false;
    if (PRIMARY_ACTION_WORDS.has(token)) return true;
    const base = stripTrailingDigits(token);
    return base !== token && PRIMARY_ACTION_WORDS.has(base);
}

function isUmbrellaActionHead(token) {
    if (!token) return false;
    if (UMBRELLA_ACTION_HEADS.has(token)) return true;
    const base = stripTrailingDigits(token);
    return base !== token && UMBRELLA_ACTION_HEADS.has(base);
}

function isStrongActionContainer(token) {
    if (!token) return false;
    if (STRONG_ACTION_CONTAINERS.has(token)) return true;
    const base = stripTrailingDigits(token);
    return base !== token && STRONG_ACTION_CONTAINERS.has(base);
}

function isNumericOrVariantToken(token) {
    if (!token) return false;
    return (
        /^\d+(?:f|fps|px|x|frames?)?$/.test(token) ||
        /^v\d+$/.test(token) ||
        /^(?:p|s|t|f|lv|lvl|stage|phase|part|step|form|type|var|ver|combo|hit|atk|sk|skill)\d+$/.test(token)
    );
}

function isActionTrailingToken(token) {
    if (!token) return false;
    return (
        isNumericOrVariantToken(token) ||
        /^[a-z]$/.test(token) ||
        /^(?:i|ii|iii|iv|v|vi)$/.test(token) ||
        ACTION_DIRECTION_WORDS.has(token) ||
        ACTION_PHASE_WORDS.has(token) ||
        ACTION_QUALIFIER_WORDS.has(token)
    );
}

function isFallbackAttachableSuffix(token) {
    if (!token) return false;
    return (
        isNumericOrVariantToken(token) ||
        FALLBACK_DIRECTION_WORDS.has(token) ||
        ACTION_PHASE_WORDS.has(token)
    );
}

function isCoreEntityAction(action) {
    if (!action) return false;
    const parts = String(action).split('_').filter(Boolean);
    if (parts.length === 0) return false;
    const first = parts[0];
    const firstBase = stripTrailingDigits(first);
    if (CORE_ENTITY_ACTION_ROOTS.has(first) || CORE_ENTITY_ACTION_ROOTS.has(firstBase)) {
        return true;
    }
    if (parts.length >= 2) {
        const pair = `${parts[0]}_${parts[1]}`;
        const pairBase = `${parts[0]}_${stripTrailingDigits(parts[1])}`;
        if (CORE_ENTITY_ACTION_ROOTS.has(pair) || CORE_ENTITY_ACTION_ROOTS.has(pairBase)) {
            return true;
        }
        const secondBase = stripTrailingDigits(parts[1]);
        if (
            COMPOUND_ACTION_PHRASES.has(pair) &&
            (CORE_ENTITY_ACTION_ROOTS.has(parts[1]) || CORE_ENTITY_ACTION_ROOTS.has(secondBase))
        ) {
            return true;
        }
    }
    return false;
}

function isIdleAction(action) {
    return action === 'idle' || /^idle(?:_\d+|_[a-z0-9_]+|\d+)$/.test(action);
}

function buildSplitCandidate(tokens, splitIdx, confidence, isCompoundExtended = false) {
    return {
        splitIdx,
        entityId: tokens.slice(0, splitIdx).join('_'),
        action: tokens.slice(splitIdx).join('_'),
        confidence,
        isCompoundExtended,
    };
}

/**
 * Phân tích chi tiết tên file theo cú pháp <entity_id>_<action>.<ext> từ phải sang trái:
 * - Hỗ trợ tên quái/nhân vật có độ dài bất kỳ (1, 2, 3, 4, 5, 6+ từ).
 * - Nhận diện chính xác action nhiều thành phần: skill_1, skill_2, attack_heavy_1,
 *   walk_left, special_attack_2, skill_1_loop, take_hit, tan_cong_1...
 * - Trả kèm danh sách ứng viên (candidates) để tầng gom nhóm hàng loạt (groupFilesByEntity)
 *   xử lý các trường hợp trùng từ khóa hoặc action đặt tên tùy chỉnh.
 */
function parseEntityAndActionDetailed(fileName) {
    const rawBaseName = path.basename(fileName, path.extname(fileName));
    const cleaned = sanitizeSlug(rawBaseName);
    const tokens = cleaned.split('_').filter(Boolean);

    if (tokens.length < 2) {
        return null;
    }

    const candidates = [];
    const seenSplitIdx = new Set();
    const addCandidate = (splitIdx, confidence, isCompoundExtended = false, prepend = false) => {
        if (splitIdx < 1 || splitIdx >= tokens.length || seenSplitIdx.has(splitIdx)) return;
        seenSplitIdx.add(splitIdx);
        const cand = buildSplitCandidate(tokens, splitIdx, confidence, isCompoundExtended);
        if (prepend) {
            candidates.unshift(cand);
        } else {
            candidates.push(cand);
        }
    };

    // Bước 1: Quét từ phải sang trái tìm điểm bắt đầu của cụm action chuẩn (primary / compound)
    let matchedSplitIdx = -1;
    for (let i = tokens.length - 1; i >= 1; i--) {
        const tok = tokens[i];
        const tokBase = stripTrailingDigits(tok);
        const compoundPair = i >= 2 ? `${tokens[i - 1]}_${tok}` : null;
        const compoundPairBase = i >= 2 ? `${tokens[i - 1]}_${tokBase}` : null;
        const isCompound =
            i >= 2 &&
            (COMPOUND_ACTION_PHRASES.has(compoundPair) || COMPOUND_ACTION_PHRASES.has(compoundPairBase));
        const isPrimary = isPrimaryActionToken(tok);

        if (isCompound) {
            // Nếu token sau cũng là primary action độc lập (vd: light_attack -> angel_of_light + attack),
            // lưu thêm ứng viên không mở rộng để batch reconciliation ưu tiên nếu entity đã tồn tại.
            addCandidate(i - 1, 'high', isPrimary);
            if (isPrimary) {
                addCandidate(i, 'high', false);
            }
            matchedSplitIdx = i - 1;
            break;
        }

        if (isPrimary) {
            addCandidate(i, 'high', false);
            matchedSplitIdx = i;
            break;
        }

        if (!isActionTrailingToken(tok)) {
            break;
        }
    }

    // Bước 2: Nếu đã khớp 1 action chuẩn, kiểm tra xem phía bên trái (xuyên qua các hậu tố như số/hướng)
    // có action đầu mục (umbrella head: skill, attack, special, ult, combo, cast...) ôm trọn nó không.
    // Ví dụ: huyet_hoe_yeu_skill_1_hit -> skill_1_hit; huyet_hoe_yeu_skill_heal_2 -> skill_heal_2.
    if (matchedSplitIdx > 1) {
        for (let j = matchedSplitIdx - 1; j >= 1; j--) {
            const leftTok = tokens[j];
            if (isUmbrellaActionHead(leftTok)) {
                addCandidate(j, 'high', true, true);
                matchedSplitIdx = j;
                break;
            }
            if (!isActionTrailingToken(leftTok)) {
                break;
            }
        }
    }

    // Bước 3: Fallback nếu action đặt tên tùy chỉnh không nằm trong từ điển chuẩn
    if (candidates.length === 0) {
        let splitIdx = tokens.length - 1;
        while (
            splitIdx > 1 &&
            isFallbackAttachableSuffix(tokens[splitIdx]) &&
            !/^\d+$/.test(tokens[splitIdx - 1])
        ) {
            splitIdx--;
        }

        // Nếu ngay trước từ action tùy chỉnh là container rõ ràng như "skill"/"ult"/"spell"
        // (vd: huyet_hoe_yeu_skill_root_1), gom luôn từ container vào action.
        if (splitIdx > 1 && isStrongActionContainer(tokens[splitIdx - 1])) {
            addCandidate(splitIdx - 1, 'high', true);
            addCandidate(splitIdx, 'low', false);
        } else {
            addCandidate(splitIdx, 'low', false);
        }
    }

    const best = candidates[0];
    return {
        file: fileName,
        cleaned,
        tokens,
        entityId: best.entityId,
        action: best.action,
        confidence: best.confidence,
        candidates,
    };
}

/**
 * Phân tích tên file theo cú pháp <entity_id>_<action>.<ext>.
 * Ví dụ:
 *   "dao_yeu_idle.png"                  -> { entityId: "dao_yeu", action: "idle" }
 *   "huyet_hoe_yeu_skill_1.png"         -> { entityId: "huyet_hoe_yeu", action: "skill_1" }
 *   "thiet_bi_co_thu_attack_2.png"      -> { entityId: "thiet_bi_co_thu", action: "attack_2" }
 *   "bach_cot_tinh_vuong_boss_idle.png" -> { entityId: "bach_cot_tinh_vuong_boss", action: "idle" }
 */
function parseEntityAndAction(fileName) {
    const detailed = parseEntityAndActionDetailed(fileName);
    if (!detailed) return null;
    return { entityId: detailed.entityId, action: detailed.action };
}

/**
 * Gom nhóm hàng loạt file ảnh theo entity_id với bước đối chiếu ngữ cảnh batch:
 *  1. Phân tích từng file bằng parseEntityAndActionDetailed.
 *  2. Khử nhập nhằng cho các cụm action mở rộng (vd: angel_of_light_attack khi đã có angel_of_light_idle).
 *  3. Với các file action đặt tên tùy chỉnh (low confidence) hoặc chiêu thức phụ có tiền tố khớp
 *     trùng hoàn toàn một entity cốt lõi trong batch (vd: huyet_hoe_yeu_blood_curse, huyet_hoe_yeu_root_slam,
 *     huyet_hoe_yeu_skill_blood_burst), tự động gom về đúng thư mục entity đó.
 */
function groupFilesByEntity(files) {
    const parsedItems = [];
    const skippedFiles = [];

    for (const file of files) {
        const detailed = parseEntityAndActionDetailed(file);
        if (!detailed) {
            skippedFiles.push(file);
            continue;
        }
        parsedItems.push(detailed);
    }

    // Bước 1: Thu thập tập entity đã được xác nhận không nhập nhằng từ các file high-confidence
    const strictEntityCounts = new Map();
    for (const item of parsedItems) {
        const best = item.candidates[0];
        if (best.confidence === 'high' && !best.isCompoundExtended) {
            strictEntityCounts.set(best.entityId, (strictEntityCounts.get(best.entityId) || 0) + 1);
        }
    }

    // Bước 2: Khử nhập nhằng cho các file có nhiều ứng viên tách (compound/umbrella extended)
    for (const item of parsedItems) {
        if (item.candidates.length <= 1) continue;
        const primary = item.candidates[0];
        if (!primary.isCompoundExtended) continue;

        let chosen = primary;
        for (let k = 1; k < item.candidates.length; k++) {
            const alt = item.candidates[k];
            if (alt.confidence !== 'high') continue;
            const altConfirmed = (strictEntityCounts.get(alt.entityId) || 0) > 0;
            const primaryConfirmed = (strictEntityCounts.get(primary.entityId) || 0) > 0;
            // Nếu entity của ứng viên thay thế đã tồn tại rõ ràng trong batch (và dài hơn hoặc primary chưa có),
            // ưu tiên ghép vào entity đó (vd: angel_of_light_attack -> angel_of_light / attack).
            if (altConfirmed && (!primaryConfirmed || alt.entityId.length > chosen.entityId.length)) {
                chosen = alt;
            }
        }
        item.entityId = chosen.entityId;
        item.action = chosen.action;
        item.confidence = chosen.confidence;
    }

    // Bước 3: Xác định các entity cốt lõi (có ít nhất 1 action chuẩn cốt lõi như idle/attack/skill/walk/die...)
    const coreEntities = new Set();
    const entityHasCoreAction = new Map();
    for (const item of parsedItems) {
        if (item.confidence === 'high' && isCoreEntityAction(item.action)) {
            coreEntities.add(item.entityId);
            entityHasCoreAction.set(item.entityId, true);
        }
    }

    // Sắp xếp danh sách coreEntities theo độ dài giảm dần để luôn khớp tiền tố dài nhất trước
    const sortedCoreEntities = Array.from(coreEntities).sort((a, b) => b.length - a.length);

    // Bước 4: Đối chiếu các file đặt tên action tùy chỉnh / chiêu thức phụ về đúng entity cốt lõi
    for (const item of parsedItems) {
        if (entityHasCoreAction.get(item.entityId)) continue;

        for (const knownEntity of sortedCoreEntities) {
            const prefix = `${knownEntity}_`;
            if (!item.cleaned.startsWith(prefix)) continue;

            const remainder = item.cleaned.slice(prefix.length);
            if (!remainder) continue;

            const firstRemToken = remainder.split('_')[0];
            const firstRemBase = stripTrailingDigits(firstRemToken);

            // Nếu phần dư bắt đầu bằng action đầu mục (vd: huyet_hoe_yeu_skill_blood_burst),
            // hoặc không bắt đầu bằng số nguyên hay từ chỉ biến thể/cấp bậc quái (boss/king/elite/yeu/vuong...),
            // gom về đúng entity cốt lõi thay vì tách ra thư mục lẻ.
            if (
                !/^\d+$/.test(firstRemToken) &&
                (
                    isUmbrellaActionHead(firstRemToken) ||
                    isPrimaryActionToken(firstRemToken) ||
                    (!ENTITY_VARIANT_GUARD_WORDS.has(firstRemToken) && !ENTITY_VARIANT_GUARD_WORDS.has(firstRemBase))
                )
            ) {
                item.entityId = knownEntity;
                item.action = remainder;
                item.confidence = 'high';
                break;
            }
        }
    }

    const entityGroups = new Map();
    const duplicateWarnings = [];

    for (const item of parsedItems) {
        if (!entityGroups.has(item.entityId)) {
            entityGroups.set(item.entityId, []);
        }
        const group = entityGroups.get(item.entityId);
        const existing = group.find(g => g.action === item.action);
        if (existing) {
            duplicateWarnings.push({
                entityId: item.entityId,
                action: item.action,
                previousFile: existing.file,
                file: item.file,
            });
        }
        group.push({ file: item.file, action: item.action });
    }

    return { entityGroups, skippedFiles, duplicateWarnings };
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

        // Gom nhóm các file theo entity_id (hỗ trợ tên 1..N từ và action nhiều thành phần)
        const { entityGroups, skippedFiles, duplicateWarnings } = groupFilesByEntity(files);

        if (skippedFiles.length > 0) {
            for (const f of skippedFiles) {
                console.warn(`Cảnh báo: Bỏ qua "${f}" vì không đúng cú pháp <entity_id>_<action>.<ext>`);
            }
        }

        if (duplicateWarnings.length > 0) {
            for (const dup of duplicateWarnings) {
                console.warn(
                    `Cảnh báo: Trùng action [${dup.entityId}/${dup.action}] giữa "${dup.previousFile}" và "${dup.file}" (file sau sẽ ghi đè).`
                );
            }
        }

        let totalProcessed = 0;

        for (const [entityId, items] of entityGroups.entries()) {
            const entityDir = path.join(OUTPUT_DIR, entityId);
            if (!fs.existsSync(entityDir)) {
                fs.mkdirSync(entityDir, { recursive: true });
            }

            // Ưu tiên sắp xếp "idle" (và các biến thể "idle_*") lên trước nếu có,
            // các action còn lại theo thứ tự tự nhiên (skill_1, skill_2, ..., skill_10)
            items.sort((a, b) => {
                if (a.action === 'idle' && b.action !== 'idle') return -1;
                if (b.action === 'idle' && a.action !== 'idle') return 1;
                const aIsIdle = isIdleAction(a.action);
                const bIsIdle = isIdleAction(b.action);
                if (aIsIdle && !bIsIdle) return -1;
                if (bIsIdle && !aIsIdle) return 1;
                return a.action.localeCompare(b.action, undefined, { numeric: true });
            });

            // Đồng bộ tỷ lệ scale (sharedScaleRatio) chuẩn theo idle (hoặc chiều cao trung vị sheet đầu tiên nếu không có idle)
            const hasIdle = items.some(item => isIdleAction(item.action));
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
    parseEntityAndActionDetailed,
    parseEntityAndAction,
    groupFilesByEntity,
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
