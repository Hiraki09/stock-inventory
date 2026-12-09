/* =====================================================================
   js/resistor-bands.js — คำนวณและวาดแถบสีตัวต้านทานจากค่าในสต็อก

   แสดงเฉพาะ Carbon Film และ Metal Film แบบมีขา (AXIAL)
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

/* HTML ของภาพตัวต้านทานพร้อมชื่อสี หรือ '' ถ้าไม่ควรแสดง */
function resistorBandsHtml(item) {
    var result = getResistorBands(item);
    if (!result) return '';
    var positions = result.metal ? [72, 96, 120, 144, 198] : [76, 106, 136, 196];

    return '<h4>Color bands</h4>' +
        '<svg viewBox="0 0 280 64" aria-hidden="true">' +
            '<path d="M0 32H280" stroke="#94a3b8" stroke-width="5"/>' +
            '<rect x="50" y="8" width="180" height="48" rx="15" fill="' + (result.metal ? '#8ecae6' : '#e8d0a6') + '" stroke="#64748b"/>' +
            result.bands.map(function (band, index) {
                return '<rect x="' + positions[index] + '" y="8.5" width="13" height="47" fill="' + band[1] + '"/>';
            }).join('') +
        '</svg>' +
        '<p class="band-names">' + result.bands.map(function (band) {
            return '<span>' + band[0] + '</span>';
        }).join(' · ') + '</p>' +
        '<p class="band-note"><span>Last band assumes</span> ' + result.tolerance + '</p>';
}

if (typeof module !== 'undefined') module.exports = { parseResistance, getResistorBands };
