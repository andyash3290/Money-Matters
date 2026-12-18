// Bank / card statement import: read an Excel or CSV export, work out which
// columns hold the date, description and amount, turn each row into a
// transaction candidate, and suggest a category for it without any AI:
//   1. your vendor rules (Settings → Vendor auto-categorisation rules)
//   2. your own history — how you filed the same merchant before
//   3. a built-in list of common UAE merchants
// Everything here is pure except loadSheetJS/readStatementFile, so it can be
// reused by mobile.html.

const SHEETJS_CDN = 'https://cdn.sheetjs.com/xlsx-0.20.3/package/dist/xlsx.full.min.js';

async function loadSheetJS(){
  if (window.XLSX) return window.XLSX;
  await new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = SHEETJS_CDN;
    s.onload = resolve;
    s.onerror = () => reject(new Error('Could not load the Excel reader — check your internet connection.'));
    document.head.appendChild(s);
  });
  return window.XLSX;
}

// Returns { sheets: [{ name, rows }] } where rows are arrays of cell values.
// Numbers stay numbers (Excel dates arrive as serial numbers); text stays text.
export async function readStatementFile(file){
  const XLSX = await loadSheetJS();
  const buf = await file.arrayBuffer();
  const isText = /\.(csv|txt|tsv)$/i.test(file.name);
  // raw:true for text files stops SheetJS guessing at dates like 03/04/2026,
  // which it would read US-style.
  const wb = XLSX.read(buf, { type: 'array', raw: isText, cellDates: false });
  const sheets = wb.SheetNames.map(name => ({
    name,
    rows: XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, raw: true, defval: '', blankrows: true })
      .map(r => r.map(v => typeof v === 'string' ? v.trim() : v)),
  })).filter(s => s.rows.length);
  if (!sheets.length) throw new Error('The file has no rows.');
  return { sheets };
}

// ---------- Column detection ----------

const HEADER_PATTERNS = {
  date:        /^(transaction\s*date|txn\s*date|trans\.?\s*date|date|posting\s*date|value\s*date|booking\s*date)$/i,
  description: /(description|narration|details|particulars|merchant|transaction\s*details|remarks|reference|payee)/i,
  debit:       /(debit|withdrawal|money\s*out|paid\s*out|dr\.?\s*amount|^dr$)/i,
  credit:      /(credit|deposit|money\s*in|paid\s*in|cr\.?\s*amount|^cr$)/i,
  amount:      /(amount|value|aed|transaction\s*amount|billing\s*amount)/i,
  drcr:        /^(dr\s*\/\s*cr|cr\s*\/\s*dr|debit\s*\/\s*credit|type|txn\s*type|transaction\s*type|indicator)$/i,
};
const LOOSE_DATE = /date/i;

function cellText(v){ return String(v ?? '').trim(); }

// The header row is the first row (within the top 30) that names at least a
// date-ish and an amount-ish column. Banks often put account details above it.
export function detectHeaderRow(rows){
  let best = 0, bestScore = -1;
  rows.slice(0, 30).forEach((r, i) => {
    const cells = r.map(cellText);
    let score = 0;
    if (cells.some(c => LOOSE_DATE.test(c) && c.length < 30)) score += 2;
    if (cells.some(c => HEADER_PATTERNS.description.test(c) && c.length < 40)) score += 2;
    if (cells.some(c => (HEADER_PATTERNS.amount.test(c) || HEADER_PATTERNS.debit.test(c)) && c.length < 40)) score += 2;
    score += cells.filter(c => c && isNaN(Number(c)) && c.length < 30).length * 0.1;
    if (score > bestScore) { bestScore = score; best = i; }
  });
  return best;
}

export function guessMapping(headers){
  const h = headers.map(cellText);
  const find = (rx, exclude = []) => h.findIndex((c, i) => c && rx.test(c) && !exclude.includes(i));
  const m = { date: -1, description: -1, amount: -1, debit: -1, credit: -1, drcr: -1 };
  m.date = find(HEADER_PATTERNS.date);
  if (m.date < 0) m.date = find(LOOSE_DATE);
  m.debit = find(HEADER_PATTERNS.debit);
  m.credit = find(HEADER_PATTERNS.credit, [m.debit]);
  m.drcr = find(HEADER_PATTERNS.drcr, [m.date, m.debit, m.credit]);
  m.description = find(HEADER_PATTERNS.description, [m.date, m.debit, m.credit, m.drcr]);
  const taken = [m.date, m.debit, m.credit, m.drcr, m.description];
  // A lone "Amount" column is only used when there aren't separate debit/credit columns.
  if (m.debit < 0 || m.credit < 0) {
    m.amount = h.findIndex((c, i) => c && HEADER_PATTERNS.amount.test(c) && !/balance/i.test(c) && !taken.includes(i));
    if (m.amount >= 0 && m.debit >= 0 && m.credit < 0) m.debit = -1; // "Debit amount"-only headers are usually the single amount column
  }
  return m;
}

// Stable signature of a header row, used to remember a bank's column layout.
export function headerSignature(headers){
  return headers.map(cellText).filter(Boolean).join('|').toLowerCase();
}

// ---------- Value parsing ----------

const MONTHS = { jan:1, feb:2, mar:3, apr:4, may:5, jun:6, jul:7, aug:8, sep:9, sept:9, oct:10, nov:11, dec:12 };

function iso(y, m, d){
  y = Number(y); m = Number(m); d = Number(d);
  if (y < 100) y += 2000;
  if (!(m >= 1 && m <= 12 && d >= 1 && d <= 31 && y >= 1990 && y <= 2100)) return null;
  return `${y}-${String(m).padStart(2,'0')}-${String(d).padStart(2,'0')}`;
}

// order: 'dmy' (UAE/UK default) or 'mdy'. Excel serials are always unambiguous.
export function parseDate(v, order = 'dmy'){
  if (v instanceof Date && !isNaN(v)) return iso(v.getFullYear(), v.getMonth() + 1, v.getDate());
  if (typeof v === 'number') {
    if (v > 20000 && v < 80000) {
      const d = new Date(Math.round((v - 25569) * 86400000));
      return iso(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
    }
    return null;
  }
  const s = cellText(v);
  if (!s) return null;
  let m = s.match(/^(\d{4})[-\/.](\d{1,2})[-\/.](\d{1,2})/);
  if (m) return iso(m[1], m[2], m[3]);
  m = s.match(/^(\d{1,2})[-\/. ]([A-Za-z]{3,4})[A-Za-z]*[-\/., ]+(\d{2,4})/);
  if (m && MONTHS[m[2].toLowerCase()]) return iso(m[3], MONTHS[m[2].toLowerCase()], m[1]);
  m = s.match(/^([A-Za-z]{3,4})[A-Za-z]*[-\/. ](\d{1,2})[-\/., ]+(\d{2,4})/);
  if (m && MONTHS[m[1].toLowerCase()]) return iso(m[3], MONTHS[m[1].toLowerCase()], m[2]);
  m = s.match(/^(\d{1,2})[-\/.](\d{1,2})[-\/.](\d{2,4})/);
  if (m) return order === 'mdy' ? iso(m[3], m[1], m[2]) : iso(m[3], m[2], m[1]);
  return null;
}

// Guess day-first vs month-first from the date column: any first part > 12 means day-first.
export function guessDateOrder(values){
  let dmy = 0, mdy = 0;
  values.forEach(v => {
    const m = cellText(v).match(/^(\d{1,2})[-\/.](\d{1,2})[-\/.]\d{2,4}/);
    if (!m) return;
    if (Number(m[1]) > 12) dmy++;
    if (Number(m[2]) > 12) mdy++;
  });
  return mdy > dmy ? 'mdy' : 'dmy';
}

// "1,234.50", "(45.00)", "-45", "45.00 CR", "AED 45", "45.00-" → signed number, or null.
export function parseAmount(v){
  if (typeof v === 'number') return isFinite(v) ? { value: v, cr: false, dr: false } : null;
  let s = cellText(v);
  if (!s) return null;
  const cr = /\bcr\b\.?$/i.test(s) || /^cr\b/i.test(s);
  const dr = /\bdr\b\.?$/i.test(s) || /^dr\b/i.test(s);
  let neg = /^\(.*\)$/.test(s) || /^-/.test(s) || /-$/.test(s);
  s = s.replace(/[^\d.,]/g, '');
  // 1.234,56 (European) vs 1,234.56
  if (/,\d{2}$/.test(s) && s.includes('.')) s = s.replace(/\./g, '').replace(',', '.');
  else s = s.replace(/,/g, '');
  const n = parseFloat(s);
  if (!isFinite(n)) return null;
  return { value: neg ? -n : n, cr, dr };
}

// ---------- Rows → candidates ----------

// opts: { mapping, headerRow, dateOrder, spendSign: 'negative'|'positive' }
// Returns { candidates, skipped } — candidates have amount > 0 and direction 'out' | 'in'.
export function parseStatementRows(rows, opts){
  const { mapping: m, headerRow } = opts;
  const dateOrder = opts.dateOrder || 'dmy';
  const out = [];
  let skipped = 0;
  rows.slice(headerRow + 1).forEach((r, idx) => {
    const date = m.date >= 0 ? parseDate(r[m.date], dateOrder) : null;
    const description = m.description >= 0 ? cellText(r[m.description]).replace(/\s+/g, ' ') : '';
    let amount = null, direction = null;

    if (m.debit >= 0 || m.credit >= 0) {
      const d = m.debit >= 0 ? parseAmount(r[m.debit]) : null;
      const c = m.credit >= 0 ? parseAmount(r[m.credit]) : null;
      if (d && Math.abs(d.value) > 0) { amount = Math.abs(d.value); direction = 'out'; }
      else if (c && Math.abs(c.value) > 0) { amount = Math.abs(c.value); direction = 'in'; }
    }
    if (amount == null && m.amount >= 0) {
      const a = parseAmount(r[m.amount]);
      if (a && a.value !== 0) {
        amount = Math.abs(a.value);
        const ind = m.drcr >= 0 ? cellText(r[m.drcr]).toLowerCase() : '';
        if (/^(cr|c|credit)/.test(ind) || a.cr) direction = 'in';
        else if (/^(dr|d|debit)/.test(ind) || a.dr) direction = 'out';
        else direction = (a.value < 0) === (opts.spendSign !== 'positive') ? 'out' : 'in';
      }
    }

    // Skip opening/closing balance lines, totals, blank spacer rows.
    if (!date || amount == null || /^(opening|closing|brought|carried)\b.*balance|^balance\b|^total\b/i.test(description)) {
      if (r.some(c => cellText(c))) skipped++;
      return;
    }
    out.push({ row: headerRow + 2 + idx, date, description, amount: Math.round(amount * 100) / 100, direction });
  });
  return { candidates: out, skipped };
}

// Guess how a single signed amount column shows spending: whichever sign is
// more common is almost always spending.
export function guessSpendSign(rows, headerRow, amountCol){
  let neg = 0, pos = 0;
  rows.slice(headerRow + 1).forEach(r => {
    const a = parseAmount(r[amountCol]);
    if (!a || a.cr || a.dr) return;
    if (a.value < 0) neg++; else if (a.value > 0) pos++;
  });
  return neg > pos ? 'negative' : 'positive';
}

// ---------- Merchant keys ----------

const NOISE = new Set(('pos purchase debit credit card cards visa mastercard master mc apple pay applepay google gpay samsung ' +
  'contactless online txn trn trans transaction ref reference no number auth payment pmt ' +
  'aed usd inr eur gbp dubai abu dhabi sharjah ajman uae ae are dxb auh shj ' +
  'llc l.l.c fze fzco fz co ltd est trading branch the and of to at by from on in for ' +
  'purchase_ purchased retail sale sales ecom e-com intl international').split(/\s+/));

// Bank text → comparable merchant key: "POS 4589XXXX CARREFOUR MOE DUBAI ARE 12/03" → "CARREFOUR MOE".
export function merchantTokens(text){
  return String(text || '').toUpperCase()
    .replace(/[*#_]/g, ' ')
    .replace(/\b\d+[\d\/:.\-]*\b/g, ' ')          // card numbers, dates, refs
    .replace(/\b[X]{3,}\w*\b/g, ' ')
    .replace(/[^A-Z&' ]+/g, ' ')
    .split(/\s+/)
    .filter(t => t.length > 1 && !NOISE.has(t.toLowerCase()));
}
export function merchantKey(text, n = 3){ return merchantTokens(text).slice(0, n).join(' '); }

// ---------- Categorisation ----------

// Common UAE merchants → this app's default categories. Order matters: more
// specific patterns first (CAREEM FOOD before CAREEM).
const KEYWORDS = [
  ['Food Delivery', /\b(talabat|deliveroo|noon\s*food|careem\s*food|careem\s*now|zomato|instashop\s*food|smiles)\b/i],
  ['Grocery & Household', /\b(carrefour|lulu|spinneys|waitrose|union\s*coop|choithram|viva\s*supermarket|nesto|grandiose|kibsons|instashop|al\s*maya|west\s*zone|geant|daiso|supermarket|hypermarket|grocery|baqala|minimart|mini\s*mart|noon\s*minutes|ikea|ace\s*hardware|home\s*centre|dragon\s*mart)\b/i],
  ['Coffee', /\b(starbucks|costa|tim\s*hortons|caribou|arabica|coffee|cafe|caffe|espresso)\b/i],
  ['Eating Out', /\b(restaurant|mcdonald|kfc|burger|pizza|shawarma|grill|kitchen|bistro|eatery|diner|subway|hardee|popeyes|nando|wendy|dominos|five\s*guys|shake\s*shack|chili)\b/i],
  ['Taxi', /\b(careem|uber|hala|taxi|cab|bolt|yango)\b/i],
  ['Petrol', /\b(enoc|adnoc|eppco|emarat|petrol|fuel|service\s*station)\b/i],
  ['Jeep Expenses', /\b(salik|parking|parkin|car\s*wash|tyre|tire|auto\s*care|garage|rta)\b/i],
  ['Subscription', /\b(netflix|spotify|apple\s*com|itunes|icloud|google\s*one|youtube|amazon\s*prime|prime\s*video|osn|shahid|anghami|disney|chatgpt|openai|anthropic|claude|starzplay|microsoft|adobe|canva|dropbox)\b/i],
  ['Mobile/Elife', /\b(etisalat|eand|du|virgin\s*mobile|elife)\b/i],
  ['Dewa', /\b(dewa|sewa|addc|fewa|empower|lootah)\b/i],
  ['Gym Fee', /\b(gym|fitness|crossfit|gold'?s|fitness\s*first|barry'?s|yoga|pilates)\b/i],
  ['Supplements', /\b(supplement|gnc|nutrition|protein|vitamin|holland\s*&?\s*barrett)\b/i],
  ['Health Expenses', /\b(pharmacy|aster|life\s*pharmacy|boots|clinic|hospital|medcare|mediclinic|dental|dentist|medical|lab|optical)\b/i],
  ['Clothes', /\b(h\s*&\s*m|zara|max\s*fashion|centrepoint|splash|uniqlo|shein|namshi|mango|bershka|pull\s*&\s*bear|r\s*&\s*b|marks\s*&?\s*spencer|nike|adidas|decathlon|sun\s*&\s*sand)\b/i],
  ['Entertainment', /\b(vox|reel\s*cinema|cinema|novo|theatre|theater|bowling|ticketmaster|platinumlist|playstation|steam|xbox)\b/i],
  ['Laundry', /\b(laundry|dry\s*clean|washmen)\b/i],
  ['Home Cleaning', /\b(justmop|helpling|cleaning|maid)\b/i],
  ['Anand Parlor Expenses', /\b(barber|gents\s*salon)\b/i],
  ['Asha Parlour Expenses', /\b(ladies\s*salon|beauty\s*salon|nail|spa)\b/i],
  ['Travel exp.', /\b(emirates\s*(?:airlines?|\.com|holidays)|flydubai|air\s*arabia|etihad|indigo|air\s*india|airline|airways|booking\s*com|hotel|airbnb|agoda|expedia|marriott|hilton)\b/i],
  ['House Rent', /\b(house\s*rent|rent\s*payment|ejari)\b/i],
  ['Loan Instalment', /\b(loan|instal+ment|emi)\b/i],
];

// Build a learner from existing transactions. Uses the original bank text when
// a transaction came from an import (bankDesc), otherwise the description.
export function buildHistoryIndex(transactions){
  const full = new Map(), short = new Map(), first = new Map();
  const bump = (map, key, cat) => {
    if (!key) return;
    const m = map.get(key) || new Map();
    m.set(cat, (m.get(cat) || 0) + 1);
    map.set(key, m);
  };
  transactions.forEach(t => {
    if (t.type !== 'expense' || !t.category) return;
    const text = t.bankDesc || t.description;
    const toks = merchantTokens(text);
    if (!toks.length) return;
    bump(full, toks.slice(0, 3).join(' '), t.category);
    bump(short, toks.slice(0, 2).join(' '), t.category);
    if (toks[0].length >= 4) bump(first, toks[0], t.category);
  });
  const top = m => {
    if (!m) return null;
    let best = null, bestN = 0, total = 0;
    m.forEach((n, c) => { total += n; if (n > bestN) { bestN = n; best = c; } });
    return { category: best, count: bestN, share: bestN / total };
  };
  return {
    // strong: same first 2–3 merchant words. weak: only the first word matches
    // (TALABAT PRO vs TALABAT.COM), so it ranks below the common-merchant list.
    lookup(text){
      const toks = merchantTokens(text);
      if (!toks.length) return null;
      const a = top(full.get(toks.slice(0, 3).join(' '))) || top(short.get(toks.slice(0, 2).join(' ')));
      if (a) return { ...a, strong: true };
      const c = toks[0].length >= 4 ? top(first.get(toks[0])) : null;
      if (c && c.share >= 0.75) return { ...c, strong: false };
      return null;
    }
  };
}

// Returns { category, source: 'rule'|'history'|'keyword'|null, detail }.
export function suggestCategory(text, { vendorRules = [], history = null, categories = [] } = {}){
  const lower = String(text || '').toLowerCase();
  const norm = merchantTokens(text).join(' ').toLowerCase();
  const rule = vendorRules.find(r => {
    const p = String(r.pattern || '').toLowerCase().trim();
    return p && (lower.includes(p) || norm.includes(p));
  });
  if (rule) return { category: rule.category, source: 'rule', detail: `rule “${rule.pattern}”` };
  const h = history && history.lookup(text);
  if (h && h.strong) return { category: h.category, source: 'history', detail: `filed like this ${h.count}× before` };
  const known = new Set(categories);
  for (const [cat, rx] of KEYWORDS) {
    if (known.size && !known.has(cat)) continue;
    if (rx.test(text)) return { category: cat, source: 'keyword', detail: 'common merchant' };
  }
  if (h) return { category: h.category, source: 'history', detail: `similar to ${h.count} past entr${h.count === 1 ? 'y' : 'ies'}` };
  return { category: null, source: null, detail: '' };
}

// A credit-card bill being paid off: a credit on the card statement, or a
// debit on the bank account that pays the card.
export function looksLikeCardPayment(text){
  return /\b(payment\s*(received|thank)|thank\s*you|card\s*payment|cc\s*payment|card\s*bill|autopay|auto\s*pay|direct\s*debit\s*payment)\b/i.test(text);
}

// Readable description from bank text: drop card numbers, refs and dates,
// keep the words. "POS 4589XXXX1234 CARREFOUR MOE DUBAI ARE 12/03" → "Carrefour Moe Dubai Are".
export function tidyDescription(text){
  const t = String(text || '')
    .replace(/\b[X*]{3,}\w*/gi, ' ')
    .replace(/\b\d{4,}\b/g, ' ')
    .replace(/\b\d{1,2}[\/\-.]\d{1,2}(?:[\/\-.]\d{2,4})?\b/g, ' ')
    .replace(/^\s*(pos|purchase|pos purchase|card purchase|debit card purchase)\b[\s:-]*/i, '')
    .replace(/\s+/g, ' ').trim();
  return (t || String(text || '').trim()).toLowerCase().replace(/(^|[\s(\-\/&])([a-z])/g, (m, p, c) => p + c.toUpperCase());
}
export function looksLikeRefund(text){
  return /\b(refund|reversal|reversed|returned|cashback|chargeback)\b/i.test(text);
}
export function looksLikeSalary(text){
  return /\b(salary|payroll|wps|sal\b)/i.test(text);
}

// Duplicate fingerprint for an imported row. occurrence separates genuinely
// repeated rows in one file (two AED 18 coffees at the same place on one day).
export function statementFingerprint(c, occurrence = 0){
  return ['stmt', merchantKey(c.description, 4), c.amount.toFixed(2), c.date, c.direction, occurrence].join('|');
}
