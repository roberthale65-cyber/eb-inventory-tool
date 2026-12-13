'use strict';
// Real packed weight for a piece: what the boxed parcel should weigh on the scale.
//
// Shopify's variant weight used to carry a made-up shipping-tier key (5 / 15 / 28 / 45 lb) because
// checkout once priced by order weight. Checkout now prices from the "EB — Tier N box" delivery
// profiles, which ignore weight, so Shopify can hold the real weight. Pirate Ship imports that
// weight when "Override Package Details with Imported Data" is ticked, so it needs to be right.
//
//   packed lb = item weight + box + padding
//     box     = the "Normal Shipping" box's surface area × BOX_LB_PER_SQIN (corrugated board;
//               a 20×16×12 box comes out at ~2.3 lb, against Shopify's 2.5 lb for that size)
//     padding = PADDING_LB for tissue, bubble wrap and tape
// No box size → BOX_FALLBACK_LB. No item weight → null (the caller keeps the tier key).
// Rounded UP to 0.1 lb so a label is never bought under weight.

const BOX_LB_PER_SQIN = 0.0015;
const PADDING_LB = 0.5;
const BOX_FALLBACK_LB = 1.5;

// "18×18×10", "18 x 18 x 10", "18*18*10 in" → [18, 18, 10]; anything else → null.
function parseBoxDims(s) {
  if (s == null) return null;
  const nums = String(s).split(/\s*[×xX*]\s*/).map(p => parseFloat(String(p).replace(/[^\d.]/g, '')));
  if (nums.length !== 3 || nums.some(n => !Number.isFinite(n) || n <= 0)) return null;
  return nums;
}

function boxWeightLb(normalShipping) {
  const d = parseBoxDims(normalShipping);
  if (!d) return BOX_FALLBACK_LB;
  const [a, b, c] = d;
  return 2 * (a * b + b * c + a * c) * BOX_LB_PER_SQIN;
}

function packedWeightLb(itemWeightOz, normalShipping) {
  const oz = Number(itemWeightOz);
  if (itemWeightOz == null || itemWeightOz === '' || !Number.isFinite(oz) || oz <= 0) return null;
  const lb = oz / 16 + boxWeightLb(normalShipping) + PADDING_LB;
  return Math.ceil(lb * 10 - 1e-9) / 10;
}

module.exports = { packedWeightLb, parseBoxDims, boxWeightLb, BOX_LB_PER_SQIN, PADDING_LB, BOX_FALLBACK_LB };
