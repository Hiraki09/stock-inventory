/* =====================================================================
   js/resistor-bands.js — วาดภาพตัวต้านทานจากค่าในสต็อก (ไม่ต้องใส่รูปเอง)

   Carbon Film / Metal Film แบบ AXIAL   แถบสี
   SMD                                  ชิปพร้อมรหัสบนตัว เช่น 2.2K = 222
   Trimpot                              ตัวปรับค่าพร้อมรหัส เช่น 100K = 104
   Wirewound                            ตัวกระเบื้องพร้อมค่าและวัตต์
   ถ้าอ่านค่าไม่ได้ เช่น "4K7" จะไม่วาด และใช้รูปที่แอดมินใส่แทน

   ระบบไม่ได้เก็บค่า % จึงใช้ค่าที่พบบ่อย: Carbon Film ±5%, Metal Film ±1%
   ===================================================================== */
var RESISTOR_COLORS = [
    ['Black', '#111111'], ['Brown', '#7a4a21'], ['Red', '#d62828'], ['Orange', '#f77f00'], ['Yellow', '#ffd60a'],
    ['Green', '#2a9d3a'], ['Blue', '#1d5fd1'], ['Violet', '#7b2cbf'], ['Grey', '#8d99ae'], ['White', '#ffffff']
];
var RESISTOR_GOLD = ['Gold', '#b8901c'];
var RESISTOR_SILVER = ['Silver', '#c0c0c0'];

/* "4.7" "1K" "2.2 kΩ" "1M" -> โอห์ม, อ่านไม่ได้ = null */
function parseResistance(text) {
    var match = String(text || '').trim().match(/^(\d+(?:\.\d+)?)\s*(k|M)?\s*(?:Ω|Ω|ohms?|R)?$/i);
    if (!match || match[2] === 'm') return null;        // m = มิลลิโอห์ม ไม่เดา
    var unit = (match[2] || '').toUpperCase();
    var ohms = Number(match[1]) * (unit === 'K' ? 1e3 : unit === 'M' ? 1e6 : 1);
    return ohms > 0 ? ohms : null;
}

/* คืน { bands: [[ชื่อสี, รหัสสี], ...], tolerance, metal } หรือ null ถ้าไม่ควรแสดง */
function getResistorBands(item) {
    var kind = String(item.deviceType || '').toLowerCase();
    var metal = kind === 'metal film';
    if (item.type !== 'Resistor' || String(item.footprint).toUpperCase() !== 'AXIAL') return null;
    if (!metal && kind !== 'carbon film') return null;

    var ohms = parseResistance(item.cost);
    if (ohms === null) return null;

    var digits = metal ? 3 : 2;
    var power = Math.floor(Math.log10(ohms) + 1e-9) - (digits - 1);
    var number = ohms / Math.pow(10, power);
    var rounded = Math.round(number);

    /* ค่าที่แถบสีแทนไม่ได้พอดี ไม่แสดงดีกว่าแสดงผิด */
    if (Math.abs(number - rounded) > 1e-6 || power < -2 || power > 9) return null;

    var bands = String(rounded).split('').map(function (digit) { return RESISTOR_COLORS[Number(digit)]; });
    bands.push(power >= 0 ? RESISTOR_COLORS[power] : power === -1 ? RESISTOR_GOLD : RESISTOR_SILVER);
    bands.push(metal ? RESISTOR_COLORS[1] : RESISTOR_GOLD);
    return { bands: bands, tolerance: metal ? '±1%' : '±5%', metal: metal };
}

/* รหัสบนตัว SMD และ Trimpot: 10 -> 100, 2.2K -> 222, 4.7 -> 4R7, 1.24K -> 1241 */
function resistorMarking(ohms) {
    if (ohms < 10) {
        var small = String(Number(ohms.toFixed(3)));
        if (Number(small) !== ohms || small.length > 4) return null;
        return small.indexOf('.') < 0 ? small + 'R0' : small.replace(/^0\./, '.').replace('.', 'R');
    }
    for (var digits = 2; digits <= 3; digits++) {
        var power = Math.floor(Math.log10(ohms) + 1e-9) - (digits - 1);
        var value = ohms / Math.pow(10, power);
        if (power >= 0 && power <= 9 && Math.abs(value - Math.round(value)) < 1e-6) return String(Math.round(value)) + power;
    }
    return null;
}

function bandPicture(result) {
    var positions = result.metal ? [72, 96, 120, 144, 198] : [76, 106, 136, 196];
    return '<svg viewBox="0 0 280 64" aria-hidden="true">' +
        '<path d="M0 32H280" stroke="#94a3b8" stroke-width="5"/>' +
        '<rect x="50" y="8" width="180" height="48" rx="15" fill="' + (result.metal ? '#8ecae6' : '#e8d0a6') + '" stroke="#64748b"/>' +
        result.bands.map(function (band, index) {
            return '<rect x="' + positions[index] + '" y="8.5" width="13" height="47" fill="' + band[1] + '"/>';
        }).join('') +
        '</svg>';
}

function pictureText(x, y, size, color, text) {
    return '<text x="' + x + '" y="' + y + '" font-size="' + size + '" font-weight="700" fill="' + color +
        '" text-anchor="middle" font-family="Arial, sans-serif" translate="no">' + escapeHtml(text) + '</text>';
}

function smdPicture(code) {
    return '<svg viewBox="0 0 280 140" aria-hidden="true">' +
        '<rect x="40" y="22" width="200" height="96" rx="5" fill="#c9d0d8" stroke="#64748b"/>' +
        '<rect x="74" y="22" width="132" height="96" fill="#1b1e24"/>' +
        pictureText(140, 88, 50, '#f1f5f9', code) + '</svg>';
}

function trimpotPicture(code) {
    return '<svg viewBox="0 0 280 160" aria-hidden="true">' +
        '<path d="M104 112v44M140 112v44M176 112v44" stroke="#94a3b8" stroke-width="6"/>' +
        '<rect x="76" y="8" width="128" height="112" rx="6" fill="#2563c9" stroke="#1e3a6e"/>' +
        '<circle cx="140" cy="48" r="29" fill="#e8edf2" stroke="#64748b"/>' +
        '<path d="M123 48h34M140 31v34" stroke="#475569" stroke-width="7"/>' +
        pictureText(140, 110, 27, '#ffffff', code) + '</svg>';
}

function wirewoundPicture(label) {
    return '<svg viewBox="0 0 280 90" aria-hidden="true">' +
        '<path d="M0 45H280" stroke="#94a3b8" stroke-width="5"/>' +
        '<rect x="36" y="14" width="208" height="62" rx="4" fill="#f1efe8" stroke="#8a8f98"/>' +
        pictureText(140, 55, 28, '#1f2937', label) + '</svg>';
}

/* คืน { picture: ภาพ SVG, details: คำอธิบายใต้ภาพ } หรือ null ถ้าไม่ใช่ตัวต้านทานหรืออ่านค่าไม่ได้ */
function drawResistor(item) {
    if (item.type !== 'Resistor') return null;

    var bands = getResistorBands(item);
    if (bands) {
        return {
            picture: bandPicture(bands),
            details: '<h4>Color bands</h4>' +
                '<p class="band-names">' + bands.bands.map(function (band) {
                    return '<span>' + band[0] + '</span>';
                }).join(' · ') + '</p>' +
                '<p class="band-note"><span>Last band assumes</span> ' + bands.tolerance + '</p>'
        };
    }

    var ohms = parseResistance(item.cost);
    if (ohms === null) return null;
    var kind = String(item.deviceType || '').toLowerCase();
    var footprint = String(item.footprint || '').toLowerCase();

    if (kind === 'wirewound') {
        var value = String(item.cost).trim().replace(/\s*(Ω|Ω|ohms?|R)$/i, '') + 'Ω';
        var power = item.durability && item.durability !== '-' ? item.durability + ' ' : '';
        return { picture: wirewoundPicture(power + value), details: '' };
    }

    var isTrimpot = kind === 'trimpot' || footprint === 'trimpot';
    var isSmd = kind === 'smd' || footprint === 'smd';
    var code = isTrimpot || isSmd ? resistorMarking(ohms) : null;
    if (!code) return null;

    return {
        picture: isTrimpot ? trimpotPicture(code) : smdPicture(code),
        details: '<h4>Marking on the part</h4><p class="band-names" translate="no">' + escapeHtml(code) + '</p>' +
            '<p class="band-note"><span>Some models use a different marking or none</span></p>'
    };
}

if (typeof module !== 'undefined') module.exports = { parseResistance, getResistorBands, resistorMarking };