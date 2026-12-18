// Voice entry for the phone app: the browser's built-in speech recognition
// turns speech into text, and parseSpokenEntry turns that text into form
// fields. No AI service: the parsing is plain rules, and the category comes
// from the same vendor rules / history / merchant list as the statement import.
//
//   "45 dirhams at Carrefour, groceries, RAK card, yesterday"
//   → { amount: 45, description: 'Carrefour', category: 'Grocery & Household',
//       method: 'RAK Bank CC', date: <yesterday> }

import { suggestCategory, buildHistoryIndex } from './statement.js';

export function speechSupported(){
  return !!(window.SpeechRecognition || window.webkitSpeechRecognition);
}

// Starts one listening session. Callbacks: onInterim(text), onFinal(text), onError(message), onEnd().
// Returns { stop() }.
export function listen({ onInterim, onFinal, onError, onEnd, lang } = {}){
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) { onError && onError('unsupported'); onEnd && onEnd(); return { stop(){} }; }
  let finished = false, retried = false;
  const start = useLang => {
    const r = new SR();
    r.lang = useLang;
    r.interimResults = true;
    r.continuous = false;
    r.maxAlternatives = 1;
    r.onresult = e => {
      let text = '', final = false;
      for (let i = 0; i < e.results.length; i++) {
        text += e.results[i][0].transcript;
        if (e.results[i].isFinal) final = true;
      }
      if (final) { finished = true; onFinal && onFinal(text.trim()); }
      else onInterim && onInterim(text.trim());
    };
    r.onerror = e => {
      if (e.error === 'language-not-supported' && !retried && useLang !== 'en-US') { retried = true; current = start('en-US'); return; }
      if (e.error === 'aborted') return;
      finished = true;
      onError && onError(e.error || 'error');
    };
    r.onend = () => { if (current === r || finished) onEnd && onEnd(); };
    r.start();
    return r;
  };
  const nav = (navigator.language || '').toLowerCase();
  let current = start(lang || (nav.startsWith('en') ? navigator.language : 'en-US'));
  return { stop(){ try { current.stop(); } catch (e) {} } };
}

export function speechErrorMessage(code){
  switch (code) {
    case 'unsupported': return "Voice input isn't available in this browser. Use the microphone on your keyboard instead.";
    case 'not-allowed':
    case 'service-not-allowed': return 'Microphone access is blocked. Allow it for this site in your browser settings, or use the microphone on your keyboard.';
    case 'no-speech': return "Didn't catch anything. Tap the mic and try again.";
    case 'audio-capture': return 'No microphone found.';
    case 'network': return 'Voice input needs an internet connection.';
    default: return 'Voice input stopped (' + code + '). Tap the mic to try again.';
  }
}

// ---------- Parsing ----------

const SMALL = { zero:0, one:1, two:2, three:3, four:4, five:5, six:6, seven:7, eight:8, nine:9, ten:10, eleven:11, twelve:12,
  thirteen:13, fourteen:14, fifteen:15, sixteen:16, seventeen:17, eighteen:18, nineteen:19, twenty:20, thirty:30, forty:40,
  fifty:50, sixty:60, seventy:70, eighty:80, ninety:90, a:1, an:1 };
const SCALE = { hundred:100, thousand:1000, k:1000, lakh:100000, million:1000000 };
const MONTHS = ['january','february','march','april','may','june','july','august','september','october','november','december'];
const WEEKDAYS = ['sunday','monday','tuesday','wednesday','thursday','friday','saturday'];
const ORD = { first:1, second:2, third:3, fourth:4, fifth:5, sixth:6, seventh:7, eighth:8, ninth:9, tenth:10, eleventh:11, twelfth:12,
  thirteenth:13, fourteenth:14, fifteenth:15, sixteenth:16, seventeenth:17, eighteenth:18, nineteenth:19, twentieth:20,
  'twenty first':21, 'twenty second':22, 'twenty third':23, 'twenty fourth':24, 'twenty fifth':25, 'twenty sixth':26,
  'twenty seventh':27, 'twenty eighth':28, 'twenty ninth':29, thirtieth:30, 'thirty first':31 };
const CURRENCY = '(?:aed|dirhams?|dhs?|dh|dirams?|bucks|rupees|rs)';

function isoLocal(d){ return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
function titleCase(s){ return String(s || '').replace(/\b([a-z])/g, c => c.toUpperCase()); }
function esc(s){ return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

// "two hundred and fifty" → 250 (spoken-word numbers; most recognisers send digits anyway).
function wordsToNumber(words){
  let total = 0, cur = 0, seen = false;
  for (const w of words) {
    if (w === 'and') continue;
    if (w in SMALL) { cur += SMALL[w]; seen = true; }
    else if (w in SCALE) { cur = (cur || 1) * SCALE[w]; if (SCALE[w] >= 1000) { total += cur; cur = 0; } seen = true; }
    else return null;
  }
  return seen ? total + cur : null;
}

// Each entry: [regex, handler(match) → partial result]. Matched text is cut
// from the sentence so what's left can become the description.
function dateRules(today){
  const t0 = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const shift = n => { const d = new Date(t0); d.setDate(d.getDate() + n); return isoLocal(d); };
  // A day with no month means the most recent such day (this month, or last month if it's still ahead).
  const dayOnly = day => {
    let d = new Date(t0.getFullYear(), t0.getMonth(), day);
    if (d > t0) d = new Date(t0.getFullYear(), t0.getMonth() - 1, day);
    return isoLocal(d);
  };
  const dayMonth = (day, mon) => {
    let d = new Date(t0.getFullYear(), mon, day);
    if (d > t0) d = new Date(t0.getFullYear() - 1, mon, day);
    return isoLocal(d);
  };
  const ordWords = Object.keys(ORD).sort((a, b) => b.length - a.length).join('|');
  const dayRx = `(\\d{1,2})(?:st|nd|rd|th)?|(${ordWords})`;
  const dayVal = (n, w) => n ? Number(n) : ORD[w];
  const monRx = `(${MONTHS.join('|')}|${MONTHS.map(m => m.slice(0, 3)).join('|')})`;
  const monVal = m => MONTHS.findIndex(x => x.startsWith(m.slice(0, 3)));
  return [
    [/\b(?:the\s+)?day\s+before\s+yesterday\b/, () => shift(-2)],
    [/\byesterday\b/, () => shift(-1)],
    [/\b(?:today|this\s+morning|this\s+evening|tonight|just\s+now)\b/, () => shift(0)],
    [/\b(\d+|a|one|two|three|four|five|six|seven)\s+days?\s+ago\b/, m => shift(-(Number(m[1]) || SMALL[m[1]] || 1))],
    [new RegExp(`\\b(?:last|on|this\\s+past)?\\s*(${WEEKDAYS.join('|')})\\b`), m => {
      const want = WEEKDAYS.indexOf(m[1]);
      let diff = (t0.getDay() - want + 7) % 7;
      if (diff === 0 && /last/.test(m[0])) diff = 7;
      return shift(-diff);
    }],
    [new RegExp(`\\b(?:on\\s+)?(?:the\\s+)?(?:${dayRx})\\s+(?:of\\s+)?${monRx}\\b`), m => dayMonth(dayVal(m[1], m[2]), monVal(m[3]))],
    [new RegExp(`\\b(?:on\\s+)?${monRx}\\s+(?:the\\s+)?(?:${dayRx})\\b`), m => dayMonth(dayVal(m[2], m[3]), monVal(m[1]))],
    [/\b(?:on\s+)?(\d{1,2})[\/-](\d{1,2})(?:[\/-](\d{2,4}))?\b/, m => {
      if (Number(m[1]) > 31 || Number(m[2]) > 12 || !Number(m[1]) || !Number(m[2])) return null;
      const y = m[3] ? (Number(m[3]) < 100 ? 2000 + Number(m[3]) : Number(m[3])) : null;
      if (y) return isoLocal(new Date(y, Number(m[2]) - 1, Number(m[1])));
      return dayMonth(Number(m[1]), Number(m[2]) - 1);
    }],
    [new RegExp(`\\bon\\s+the\\s+(?:${dayRx})\\b`), m => dayOnly(dayVal(m[1], m[2]))],
    [new RegExp(`\\b(?:the\\s+)?(\\d{1,2})(?:st|nd|rd|th)\\b`), m => dayOnly(Number(m[1]))],
  ];
}

// Words that name a category without naming it exactly.
const CATEGORY_WORDS = [
  ['Grocery & Household', /\b(groceries|grocery|household|supermarket|vegetables|fruits?)\b/],
  ['Food Delivery', /\b(food\s+delivery|delivery|ordered\s+(?:food|in)|takeaway|take\s+away)\b/],
  ['Eating Out', /\b(eating\s+out|ate\s+out|dinner|lunch|breakfast|brunch|restaurant)\b/],
  ['Coffee', /\b(coffee|latte|cappuccino|tea)\b/],
  ['Taxi', /\b(taxi|cab|ride)\b/],
  ['Petrol', /\b(petrol|fuel|gas\s+station)\b/],
  ['Jeep Expenses', /\b(jeep|car\s+(?:service|wash|repair)|salik|parking)\b/],
  ['Subscription', /\b(subscription|subscriptions)\b/],
  ['Gym Fee', /\b(gym)\b/],
  ['Supplements', /\b(supplements?|protein)\b/],
  ['Health Expenses', /\b(medicine|medicines|pharmacy|doctor|clinic|hospital|medical|health)\b/],
  ['Clothes', /\b(clothes|clothing|shirt|shoes|dress)\b/],
  ['Entertainment', /\b(movie|movies|cinema|entertainment)\b/],
  ['Laundry', /\b(laundry|dry\s+clean(?:ing)?)\b/],
  ['Home Cleaning', /\b(cleaning|maid)\b/],
  ['Mobile/Elife', /\b(mobile\s+bill|phone\s+bill|internet|elife|recharge)\b/],
  ['Dewa', /\b(dewa|electricity|water\s+bill)\b/],
  ['House Rent', /\b(rent)\b/],
  ['Travel exp.', /\b(travel|flight|flights|hotel|trip)\b/],
  ['India Expenses', /\b(india|sent\s+home|remittance)\b/],
  ['Social Obligation', /\b(gift|gifts|wedding|donation|charity)\b/],
  ['Vape/Cig', /\b(vape|cigarettes?|cigs?)\b/],
  ['Loan Instalment', /\b(loan|emi|instal+ment)\b/],
];

const FILLER = new Set(('i spent spend paid pay bought buy got for on at from to with using via by the a an of my was it ' +
  'and in some just card account worth cost costs costing expense expenses add new please today').split(' '));

// opts: { categories, methods: [{name, count}], people: [{id,label}], vendorRules, transactions, today: Date }
export function parseSpokenEntry(text, opts = {}){
  const today = opts.today || new Date();
  const original = String(text || '').trim();
  let s = ' ' + original.toLowerCase().replace(/[’']/g, "'")
    .replace(/(\d),(?=\d{3}\b)/g, '$1')        // 45,200 → 45200 before commas become spaces
    .replace(/[,?!]/g, ' ').replace(/\s+/g, ' ') + ' ';
  const out = { heard: original };
  const cut = m => { s = s.slice(0, m.index) + ' ' + s.slice(m.index + m[0].length); };

  // Type
  if (/\b(salary|got paid|income|received|bonus)\b/.test(s)) out.type = 'income';
  else if (/\b(card\s+payment|paid\s+(?:off\s+)?(?:the\s+|my\s+)?(?:credit\s+)?card(?:\s+bill)?|credit\s+card\s+bill)\b/.test(s)) out.type = 'cardpayment';
  else if (/\b(saved|savings|invested|investment|transfer(?:red)?\s+to\s+savings)\b/.test(s)) out.type = 'savings';
  else if (/\b(refund|refunded)\b/.test(s)) out.refund = true;

  // One-off
  let m = s.match(/\b(one[\s-]?off|one[\s-]?time|once\s+only)\b/);
  if (m) { out.oneOff = true; cut(m); }

  // Date (before the amount, so "3rd" isn't read as 3 dirhams)
  for (const [rx, fn] of dateRules(today)) {
    m = s.match(rx);
    if (m) { const d = fn(m); if (d) { out.date = d; cut(m); break; } }
  }

  // Amount: prefer a number next to a currency word, else the first number.
  const numRx = `(\\d[\\d,]*(?:\\.\\d+)?)\\s*(k|thousand|hundred)?`;
  m = s.match(new RegExp(`${CURRENCY}\\s*${numRx}`)) || s.match(new RegExp(`${numRx}\\s*${CURRENCY}`));
  let amount = null;
  if (m) {
    const num = m[1], sc = m[2];
    amount = parseFloat(num.replace(/,/g, '')) * (sc ? SCALE[sc] : 1);
    cut(m);
  } else {
    m = s.match(new RegExp(`\\b${numRx}\\b`));
    if (m) { amount = parseFloat(m[1].replace(/,/g, '')) * (m[2] ? SCALE[m[2]] : 1); cut(m); }
    else {
      // Spoken words: "fifty five dirhams", "two hundred"
      const wordsRx = new RegExp(`\\b((?:(?:${Object.keys(SMALL).filter(w => w.length > 2).join('|')}|hundred|thousand|and)\\s*)+)\\s*(?:${CURRENCY})?`);
      m = s.match(wordsRx);
      if (m) { const n = wordsToNumber(m[1].trim().split(/\s+/)); if (n) { amount = n; cut(m); } }
    }
  }
  // "45 point 5" / "45 and 50 fils"
  if (amount != null) {
    const p = s.match(/^\s*(?:point|dot)\s+(\d{1,2})\b/);
    if (p) { amount = parseFloat(amount + '.' + p[1]); cut(p); }
    const f = s.match(/\b(?:and\s+)?(\d{1,2})\s+fils\b/);
    if (f) { amount = Math.round((amount + Number(f[1]) / 100) * 100) / 100; cut(f); }
    out.amount = Math.round(amount * 100) / 100;
  }
  s = s.replace(new RegExp(`\\b${CURRENCY}\\b`, 'g'), ' ');

  // Payment method: the known method sharing the most distinctive words.
  const methods = opts.methods || [];
  const generic = new Set(['bank', 'cc', 'card', 'credit', 'debit', 'account', 'the']);
  let best = null;
  methods.forEach(({ name, count }) => {
    const words = String(name).toLowerCase().split(/[^a-z0-9]+/).filter(w => w && !generic.has(w));
    const hits = words.filter(w => new RegExp(`\\b${esc(w)}\\b`).test(s)).length;
    if (!hits) return;
    const score = hits / words.length + hits;
    if (!best || score > best.score || (score === best.score && count > best.count)) best = { name, score, count, words };
  });
  if (best) {
    out.method = best.name;
    best.words.forEach(w => { s = s.replace(new RegExp(`\\b${esc(w)}\\b`, 'g'), ' '); });
    s = s.replace(/\b(?:credit\s+card|debit\s+card|card|bank)\b/g, ' ');
  }

  // Person
  (opts.people || []).forEach(p => {
    const first = String(p.label || '').split(/\s|\//)[0].toLowerCase();
    if (!first || p.id === 'joint') return;
    const rx = new RegExp(`\\b(?:for\\s+)?${esc(first)}(?:'s)?\\b`);
    const pm = s.match(rx);
    if (pm && !out.person) { out.person = p.id; cut(pm); }
  });
  if (!out.person && /\b(joint|household|both\s+of\s+us)\b/.test(s)) { out.person = 'joint'; s = s.replace(/\b(joint|household)\b/g, ' '); }

  // Category: an explicit category name, then everyday words. The words are
  // taken out of the sentence so they don't end up in the description.
  const cats = opts.categories || [];
  let category = null, catSource = null, catWord = '';
  const catNamed = cats.slice().sort((a, b) => b.length - a.length).find(c => {
    const k = c.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
    const cm = k.length >= 3 && s.match(new RegExp(`\\b${esc(k)}\\b`));
    if (cm) { catWord = cm[0]; cut(cm); }
    return !!cm;
  });
  if (catNamed) { category = catNamed; catSource = 'said'; }
  else {
    for (const [cat, rx] of CATEGORY_WORDS) {
      if (cats.length && !cats.includes(cat)) continue;
      const cm = s.match(rx);
      if (cm) { category = cat; catSource = 'said'; catWord = cm[0]; cut(cm); break; }
    }
  }

  // Merchant: "at X" / "from X" / "to X"
  let merchant = '';
  m = s.match(/\b(?:at|from|in)\s+([a-z0-9&.' -]+?)(?=\s+(?:for|on|with|using|via|by|and|paid|yesterday|today)\b|\s*$)/);
  if (m && m[1].trim().split(/\s+/).length <= 5) { merchant = m[1].trim(); cut(m); }

  // Description: the merchant if there was one, else the words that are left.
  const leftover = s.split(/\s+/).filter(w => w && !FILLER.has(w)).join(' ').trim();
  let desc = merchant || leftover || catWord;
  if (out.type === 'cardpayment' && out.method && (!desc || /^bill$/.test(desc))) desc = out.method + ' payment';
  if (out.type === 'income' && !desc) desc = 'Income';
  if (desc) out.description = /\s/.test(desc) || desc.length > 3 ? titleCase(desc) : desc.toUpperCase();
  if (!category && desc && (!out.type || out.type === 'expense')) {
    const sug = suggestCategory(desc, {
      vendorRules: opts.vendorRules || [],
      history: opts.transactions ? buildHistoryIndex(opts.transactions) : null,
      categories: cats,
    });
    if (sug.category) { category = sug.category; catSource = sug.source; }
  }
  if (category && (!out.type || out.type === 'expense')) { out.category = category; out.categorySource = catSource; }
  if (out.refund && out.amount) out.amount = -out.amount;
  return out;
}
