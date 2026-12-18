import { createDataAdapter } from './data-adapter.js';
import { DEFAULT_BUDGET_CONFIG, mergeBudgetConfig, effectiveBucket, effectivePerson, bucketOf,
         ymOf, currentYm, prevYm, monthRange, computeMonth, sinkingBalance, bucketCarry,
         subCapSpend, computeAlerts, detectRecurring, computeProjection, computeCards } from './budget.js';
import { ocrImage, parseSmsText, fingerprintOf } from './scan.js';
import { fetchPriceAED } from './prices.js';
import { readStatementFile, detectHeaderRow, guessMapping, headerSignature, guessDateOrder, guessSpendSign,
         parseStatementRows, buildHistoryIndex, suggestCategory, merchantKey, statementFingerprint,
         looksLikeCardPayment, looksLikeRefund, tidyDescription } from './statement.js';

const THEME_KEY = 'expenseDashboard_theme';
const PALETTE = ['#6366f1','#06b6d4','#f59e0b','#ef4444','#10b981','#8b5cf6','#ec4899','#14b8a6','#f97316','#3b82f6','#84cc16','#a855f7','#eab308','#0ea5e9','#f43f5e','#22c55e'];
const ASSET_CATEGORY_LABELS = {bank_savings:'Bank Savings', fixed_deposit:'Fixed Deposit', stocks_funds:'Stocks & Funds', other:'Other'};
const ASSET_CATEGORY_ICONS = {bank_savings:'wallet', fixed_deposit:'lock', stocks_funds:'barchart', other:'gem'};

function icon(name, cls){ return `<svg class="icon ${cls||''}"><use href="#icon-${name}"></use></svg>`; }

const valueState = new Map();
function animateValue(el, to, formatter, duration=700){
  if (!el) return;
  const prev = valueState.get(el) || {value:0, gen:0};
  const gen = prev.gen + 1;
  const from = prev.value;
  valueState.set(el, {value:to, gen});
  if (Math.abs(to-from) < 0.005) { el.textContent = formatter(to); return; }
  const start = performance.now();
  function tick(now){
    if ((valueState.get(el)||{}).gen !== gen) return;
    const t = Math.min(1, (now-start)/duration);
    const eased = 1 - Math.pow(1-t, 3);
    el.textContent = formatter(from + (to-from)*eased);
    if (t < 1) requestAnimationFrame(tick);
  }
  requestAnimationFrame(tick);
}

let adapter = null;
let transactions = [];
let assets = [];
let assetEntries = [];
let editingId = null;
let editingAssetId = null;
let activeAssetId = null;
let dateRange = {start:null, end:null};
let tableFilters = {search:'', type:'', category:'', method:'', person:''};
let sortState = {col:'date', dir:'desc'};
let currentPage = 1;
const PAGE_SIZE = 20;
let listenersWired = false;

let settingsDocs = [];
let budgetConfig = mergeBudgetConfig(null);
let cardMap = [];
let vendorRules = [];
let customCategories = [];
let budgetMonth = currentYm();
let cardsMonth = currentYm();
let budgetMonthPicked = false;
let cardsMonthPicked = false;
let excludeOneOff = false;
let cardsCfg = [];
let endedRecurring = [];
const selectedIds = new Set();
let scanCandidates = [];
let lastPriceFetchAt = 0;

function settingsGet(id){ const d = settingsDocs.find(s => s.id === id); return d ? d.data : null; }
// Write several settings docs at once. Each call replaces the whole collection,
// and in cloud mode the local copy only refreshes on the next snapshot — so
// consecutive single writes would overwrite one another. Always batch.
function settingsSetMany(entries){
  const ids = new Set(entries.map(e => e.id));
  const next = settingsDocs.filter(s => !ids.has(s.id)).concat(entries.filter(e => e.data !== null));
  settingsDocs = next;
  adapter.settings.replaceAll(next);
}
function settingsSet(id, data){ settingsSetMany([{ id, data }]); }
function applySettingsDocs(items){
  settingsDocs = items;
  budgetConfig = mergeBudgetConfig(settingsGet('budgetConfig'));
  // Rollover lives in its own doc rather than inside budgetConfig: the mobile
  // app (mobile.html) also writes budgetConfig when you edit a budget there,
  // and would otherwise silently reset these flags.
  const roll = settingsGet('bucketRollover');
  if (Array.isArray(roll)) budgetConfig.buckets.forEach(b => { if (!b.rolling && !b.computed) b.rollover = roll.includes(b.id); });
  cardMap = settingsGet('cardMap') || [];
  vendorRules = settingsGet('vendorRules') || [];
  customCategories = settingsGet('categoryList') || [];
  cardsCfg = settingsGet('cards') || [];
  endedRecurring = settingsGet('endedRecurring') || [];
}

// Payment methods that look like credit cards, used to seed the Cards tab the
// first time so the user isn't staring at an empty screen.
function creditCardMethods(){
  return [...new Set(transactions.map(t => t.method).filter(Boolean))]
    .filter(m => /\bcc\b|credit|card/i.test(m)).sort();
}
function effectiveCards(){
  if (cardsCfg.length) return cardsCfg;
  return creditCardMethods().map(m => ({ method: m, dueDay: 20, creditLimit: null, openingBalance: 0, trackFrom: currentYm() }));
}
// If the calendar month has no data yet (e.g. you open the app before logging
// anything this month), fall back to the most recent month that does — an empty
// dashboard is worse than a slightly stale one.
function defaultViewMonth(){
  const cur = currentYm();
  if (transactions.some(t => ymOf(t) === cur)) return cur;
  const latest = transactions.map(t => ymOf(t)).filter(Boolean).sort().pop();
  return latest || cur;
}
function personLabel(id){ return ((budgetConfig.people || []).find(p => p.id === id) || {}).label || id; }
function personColor(id){ return ((budgetConfig.people || []).find(p => p.id === id) || {}).color || '#94a3b8'; }

function allExpenseCategories(){
  return [...new Set([
    ...Object.keys(budgetConfig.categoryMap),
    ...transactions.filter(t => t.type === 'expense').map(t => (t.category || '').trim()).filter(Boolean),
    ...customCategories,
  ])].sort();
}
function sleeveCategories(){ return budgetConfig.savingsSleeves.map(s => s.label); }

// When a transaction was entered. Newer entries carry createdAt; older local
// ones have the time in their id ("id1734512345678…"); anything else sorts as oldest.
function addedAt(t){
  if (t.createdAt) return Number(t.createdAt) || 0;
  const m = /^id(\d{13})/.exec(t.id || '');
  return m ? Number(m[1]) : 0;
}
function escapeHtml(s){ return String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
function escapeAttr(s){ return escapeHtml(s); }
function colorFor(name){
  let hash = 0;
  const str = String(name || '');
  for (let i = 0; i < str.length; i++) hash = (hash * 31 + str.charCodeAt(i)) >>> 0;
  return PALETTE[hash % PALETTE.length];
}
function fmtMoney(n){
  const v = Number(n) || 0;
  return 'AED ' + v.toLocaleString('en-US', {minimumFractionDigits:2, maximumFractionDigits:2});
}
function fmtMonth(ym){
  const [y,m] = ym.split('-').map(Number);
  return new Date(y, m-1, 1).toLocaleString('en-US', {month:'short', year:'numeric'});
}
function isoDate(d){
  const y = d.getFullYear(), m = String(d.getMonth()+1).padStart(2,'0'), day = String(d.getDate()).padStart(2,'0');
  return `${y}-${m}-${day}`;
}
function formatShortDate(iso){ const [,m,d] = iso.split('-'); return `${d}/${m}`; }

function donutSvg(entries, centerText, baseTotal){
  const total = entries.reduce((s,e) => s+e.value, 0);
  const denom = Math.max(baseTotal || 0, total);
  const r=70, cx=90, cy=90, sw=28;
  const circ = 2*Math.PI*r;
  let cum = 0;
  let svg = `<svg viewBox="0 0 180 180" width="180" height="180">`;
  svg += `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="var(--border)" stroke-width="${sw}"/>`;
  if (total > 0 && denom > 0) {
    entries.forEach(e => {
      if (e.value <= 0) return;
      const len = (e.value/denom)*circ;
      svg += `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${e.color}" stroke-width="${sw}" stroke-dasharray="${len} ${circ-len}" stroke-dashoffset="${-cum}" transform="rotate(-90 ${cx} ${cy})"/>`;
      cum += len;
    });
  }
  const label = centerText !== undefined ? centerText : (total > 0 ? fmtMoney(total) : 'No data');
  svg += `<text x="${cx}" y="${cy-2}" text-anchor="middle" class="donut-total">${escapeHtml(label)}</text>`;
  svg += `</svg>`;
  return svg;
}

// ---------- Expenses tab ----------

function allDates(){ return transactions.map(t => t.date).sort(); }

function applyPreset(preset){
  const today = new Date();
  const todayStr = isoDate(today);
  let start, end;
  if (preset === 'thisMonth') { start = isoDate(new Date(today.getFullYear(), today.getMonth(), 1)); end = todayStr; }
  else if (preset === 'lastMonth') {
    const m = today.getMonth(), y = today.getFullYear();
    const lm = m === 0 ? 11 : m - 1, ly = m === 0 ? y - 1 : y;
    start = isoDate(new Date(ly, lm, 1)); end = isoDate(new Date(ly, lm + 1, 0));
  } else if (preset === 'last3') { start = isoDate(new Date(today.getFullYear(), today.getMonth() - 2, 1)); end = todayStr; }
  else if (preset === 'thisYear') { start = isoDate(new Date(today.getFullYear(), 0, 1)); end = todayStr; }
  else { const ds = allDates(); start = ds[0] || todayStr; end = ds[ds.length-1] || todayStr; }
  dateRange = {start, end};
  document.getElementById('rangeStart').value = start;
  document.getElementById('rangeEnd').value = end;
  document.querySelectorAll('.presets button').forEach(b => b.classList.toggle('active', b.dataset.preset === preset));
  render();
}

function periodTransactions(){ return transactions.filter(t => t.date >= dateRange.start && t.date <= dateRange.end); }
function tableTransactions(){
  let list = periodTransactions();
  const f = tableFilters;
  if (f.search) {
    const s = f.search.toLowerCase();
    list = list.filter(t => (t.description||'').toLowerCase().includes(s) || (t.notes||'').toLowerCase().includes(s) || (t.category||'').toLowerCase().includes(s));
  }
  if (f.type) list = list.filter(t => t.type === f.type);
  if (f.category) list = list.filter(t => t.category === f.category);
  if (f.method === '__none__') list = list.filter(t => !(t.method || '').trim());
  else if (f.method) list = list.filter(t => t.method === f.method);
  if (f.person) list = list.filter(t => effectivePerson(t, budgetConfig) === f.person);
  list = list.slice().sort((a,b) => {
    let av = a[sortState.col], bv = b[sortState.col];
    if (sortState.col === 'amount') { av = Number(av); bv = Number(bv); }
    if (av < bv) return sortState.dir === 'asc' ? -1 : 1;
    if (av > bv) return sortState.dir === 'asc' ? 1 : -1;
    // Same day: newest entry first (oldest first when sorted ascending).
    if (sortState.col === 'date') {
      const d = addedAt(a) - addedAt(b);
      if (d) return sortState.dir === 'asc' ? d : -d;
    }
    return 0;
  });
  return list;
}

function renderSummary(){
  const list = periodTransactions();
  const income = list.filter(t => t.type === 'income').reduce((s,t) => s + Number(t.amount), 0);
  const expense = list.filter(t => t.type === 'expense').reduce((s,t) => s + Number(t.amount), 0);
  const savings = income - expense;
  const rate = income > 0 ? (savings / income * 100) : 0;
  animateValue(document.getElementById('sumIncome'), income, fmtMoney);
  animateValue(document.getElementById('sumExpense'), expense, fmtMoney);
  const savEl = document.getElementById('sumSavings');
  animateValue(savEl, savings, fmtMoney);
  savEl.classList.toggle('negative', savings < 0);
  savEl.classList.toggle('positive', savings >= 0);
  const rateEl = document.getElementById('sumRate');
  animateValue(rateEl, rate, v => v.toFixed(1) + '%');
  rateEl.classList.toggle('negative', rate < 0);
  rateEl.classList.toggle('positive', rate >= 0);
}

function renderDonut(){
  const list = periodTransactions().filter(t => t.type === 'expense');
  const byCat = {};
  list.forEach(t => { byCat[t.category] = (byCat[t.category]||0) + Number(t.amount); });
  let sorted = Object.entries(byCat).sort((a,b) => b[1]-a[1]);
  let top = sorted.slice(0,7);
  const restSum = sorted.slice(7).reduce((s,e) => s+e[1], 0);
  if (restSum > 0) top.push(['Other', restSum]);
  const entries = top.map(([cat,val]) => ({label:cat, value:val, color: cat==='Other' ? '#94a3b8' : colorFor(cat)}));
  document.getElementById('donutWrap').innerHTML = donutSvg(entries);
  const total = entries.reduce((s,e)=>s+e.value,0);
  document.getElementById('donutLegend').innerHTML = entries.map(e => {
    const pct = total > 0 ? (e.value/total*100).toFixed(1) : '0';
    return `<div class="legend-item" data-cat="${escapeAttr(e.label)}"><span class="dot" style="background:${e.color}"></span>${escapeHtml(e.label)}<span class="legend-val">${fmtMoney(e.value)} (${pct}%)</span></div>`;
  }).join('') || '<div class="empty">No expenses in this period</div>';
  document.querySelectorAll('#donutLegend .legend-item').forEach(el => {
    el.addEventListener('click', () => {
      const cat = el.dataset.cat;
      if (cat === 'Other') return;
      tableFilters.category = cat;
      document.getElementById('filterCategory').value = cat;
      currentPage = 1;
      renderTable();
      document.querySelector('.table-section').scrollIntoView({behavior:'smooth'});
    });
  });
}

function renderMonthlyBar(){
  const list = periodTransactions();
  const byMonth = {};
  list.forEach(t => {
    const ym = t.date.slice(0,7);
    byMonth[ym] = byMonth[ym] || {income:0, expense:0};
    byMonth[ym][t.type] += Number(t.amount);
  });
  const months = Object.keys(byMonth).sort();
  if (months.length === 0) { document.getElementById('monthlyBarWrap').innerHTML = '<div class="empty">No data</div>'; return; }
  const maxVal = Math.max(1, ...months.map(m => Math.max(byMonth[m].income, byMonth[m].expense)));
  const chartH = 160, barW = 16, groupW = 56, gap = 10;
  const width = Math.max(300, months.length*groupW + gap);
  let svg = `<svg viewBox="0 0 ${width} 200" width="100%" height="200" preserveAspectRatio="xMinYMid meet">`;
  months.forEach((m,i) => {
    const {income, expense} = byMonth[m];
    const x0 = gap + i*groupW;
    const hInc = (income/maxVal)*chartH, hExp = (expense/maxVal)*chartH;
    const baseline = chartH + 10;
    svg += `<rect x="${x0}" y="${baseline-hInc}" width="${barW}" height="${hInc}" fill="#10b981" rx="2"/>`;
    svg += `<rect x="${x0+barW+4}" y="${baseline-hExp}" width="${barW}" height="${hExp}" fill="#ef4444" rx="2"/>`;
    svg += `<text x="${x0+barW+2}" y="${baseline+14}" text-anchor="middle" class="axis-label">${fmtMonth(m)}</text>`;
  });
  svg += `</svg>`;
  document.getElementById('monthlyBarWrap').innerHTML = svg;
}

function smoothPath(pts){
  if (pts.length < 2) return '';
  if (pts.length === 2) return `M${pts[0][0].toFixed(1)},${pts[0][1].toFixed(1)} L${pts[1][0].toFixed(1)},${pts[1][1].toFixed(1)}`;
  let d = `M${pts[0][0].toFixed(1)},${pts[0][1].toFixed(1)}`;
  for (let i=0; i<pts.length-1; i++){
    const p0 = pts[i===0?0:i-1], p1 = pts[i], p2 = pts[i+1], p3 = pts[Math.min(i+2,pts.length-1)];
    const cp1x = p1[0]+(p2[0]-p0[0])/6, cp1y = p1[1]+(p2[1]-p0[1])/6;
    const cp2x = p2[0]-(p3[0]-p1[0])/6, cp2y = p2[1]-(p3[1]-p1[1])/6;
    d += ` C${cp1x.toFixed(1)},${cp1y.toFixed(1)} ${cp2x.toFixed(1)},${cp2y.toFixed(1)} ${p2[0].toFixed(1)},${p2[1].toFixed(1)}`;
  }
  return d;
}

let chartIdSeq = 0;
function lineChartSvg(labels, values, color){
  const w=600, h=180, pad=30;
  const maxV = Math.max(1, ...values);
  const stepX = values.length > 1 ? (w-2*pad)/(values.length-1) : 0;
  const pts = values.map((v,i) => [pad + i*stepX, h-pad - (v/maxV)*(h-2*pad)]);
  const gradId = 'lineGrad' + (chartIdSeq++);
  let svg = `<svg viewBox="0 0 ${w} ${h}" width="100%" height="200" preserveAspectRatio="xMinYMid meet">`;
  svg += `<defs><linearGradient id="${gradId}" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="${color}" stop-opacity="0.32"/><stop offset="100%" stop-color="${color}" stop-opacity="0"/></linearGradient></defs>`;
  svg += `<line x1="${pad}" y1="${h-pad}" x2="${w-pad}" y2="${h-pad}" stroke="var(--border)"/>`;
  if (pts.length > 0) {
    const linePath = smoothPath(pts);
    const areaPath = `${linePath} L${pts[pts.length-1][0].toFixed(1)},${h-pad} L${pts[0][0].toFixed(1)},${h-pad} Z`;
    svg += `<path d="${areaPath}" fill="url(#${gradId})" stroke="none"/>`;
    svg += `<path d="${linePath}" fill="none" stroke="${color}" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" filter="drop-shadow(0 2px 4px ${color}55)"/>`;
    const last = pts[pts.length-1];
    svg += `<circle cx="${last[0].toFixed(1)}" cy="${last[1].toFixed(1)}" r="4.5" fill="${color}" stroke="var(--card-bg)" stroke-width="2"/>`;
  }
  svg += `<text x="${pad}" y="${h-8}" class="axis-label">${labels[0] ? labels[0] : ''}</text>`;
  svg += `<text x="${w-pad}" y="${h-8}" text-anchor="end" class="axis-label">${labels[labels.length-1] ? labels[labels.length-1] : ''}</text>`;
  svg += `</svg>`;
  return svg;
}

function renderTrend(){
  const list = periodTransactions().filter(t => t.type === 'expense');
  const byDay = {};
  list.forEach(t => { byDay[t.date] = (byDay[t.date]||0) + Number(t.amount); });
  const start = dateRange.start, end = dateRange.end;
  if (!start || !end) { document.getElementById('trendWrap').innerHTML = '<div class="empty">No data</div>'; return; }
  const days = [];
  let d = new Date(start + 'T00:00:00');
  const endD = new Date(end + 'T00:00:00');
  while (d <= endD) { days.push(isoDate(d)); d.setDate(d.getDate()+1); }
  let labels = days, values = days.map(dt => byDay[dt] || 0);
  if (days.length > 45) {
    const weekly = [], weekLabels = [];
    for (let i=0; i<days.length; i+=7) {
      const chunk = days.slice(i, i+7);
      weekly.push(chunk.reduce((s,dt) => s+(byDay[dt]||0), 0));
      weekLabels.push(chunk[0]);
    }
    labels = weekLabels; values = weekly;
  }
  document.getElementById('trendWrap').innerHTML = lineChartSvg(labels.map(formatShortDate), values, '#6366f1');
}

function renderMethodBars(){
  const list = periodTransactions().filter(t => t.type === 'expense' && t.method);
  const byMethod = {};
  list.forEach(t => { byMethod[t.method] = (byMethod[t.method]||0) + Number(t.amount); });
  const entries = Object.entries(byMethod).sort((a,b) => b[1]-a[1]);
  const max = Math.max(1, ...entries.map(e => e[1]));
  document.getElementById('methodBars').innerHTML = entries.map(([m,v]) => `
    <div class="method-row">
      <div class="method-label">${escapeHtml(m)}</div>
      <div class="method-bar-track"><div class="method-bar-fill" style="width:${(v/max*100).toFixed(1)}%; background:${colorFor(m)}"></div></div>
      <div class="method-value">${fmtMoney(v)}</div>
    </div>`).join('') || '<div class="empty">No data</div>';
}

function renderTable(){
  const list = tableTransactions();
  const totalPages = Math.max(1, Math.ceil(list.length / PAGE_SIZE));
  if (currentPage > totalPages) currentPage = totalPages;
  const startIdx = (currentPage-1) * PAGE_SIZE;
  const pageItems = list.slice(startIdx, startIdx + PAGE_SIZE);
  document.getElementById('txTbody').innerHTML = pageItems.map(t => {
    const ovr = t.bucketOverride ? `<span class="ovr-badge" title="Bucket override: ${escapeAttr((bucketOf(budgetConfig, t.bucketOverride)||{}).label || t.bucketOverride)}">${icon('sliders')}</span>` : '';
    const one = t.oneOff ? `<span class="ovr-badge one" title="One-off — excluded from run-rate">${icon('star')}</span>` : '';
    const pid = effectivePerson(t, budgetConfig);
    const pdot = (t.type === 'expense' && pid !== 'joint')
      ? `<span class="person-chip" style="background:${personColor(pid)}22; color:${personColor(pid)}">${escapeHtml(personLabel(pid))}</span>` : '';
    return `
    <tr>
      <td class="chk-col"><input type="checkbox" class="row-check" data-id="${t.id}" ${selectedIds.has(t.id)?'checked':''}></td>
      <td>${t.date}</td>
      <td><span class="badge ${t.type}">${t.type === 'cardpayment' ? 'payment' : t.type}</span></td>
      <td><span class="dot" style="background:${colorFor(t.category)}"></span> ${escapeHtml(t.category)}${ovr}${one}${pdot}</td>
      <td>${escapeHtml(t.description)}</td>
      <td class="amount ${t.type}">${fmtMoney(t.amount)}</td>
      <td>${escapeHtml(t.method)}</td>
      <td class="notes" title="${escapeAttr(t.notes)}">${escapeHtml(t.notes)}</td>
      <td class="actions">
        <button class="icon-btn edit-btn" data-id="${t.id}" title="Edit">${icon('edit')}</button>
        <button class="icon-btn delete-btn" data-id="${t.id}" title="Delete">${icon('trash')}</button>
      </td>
    </tr>`;
  }).join('') || '<tr><td colspan="9" class="empty">No transactions found</td></tr>';

  document.getElementById('pagination').innerHTML = `
    <button id="prevPage" ${currentPage<=1?'disabled':''}>Prev</button>
    <span>Page ${currentPage} of ${totalPages} (${list.length} entries)</span>
    <button id="nextPage" ${currentPage>=totalPages?'disabled':''}>Next</button>
  `;
  document.getElementById('prevPage').onclick = () => { currentPage--; renderTable(); };
  document.getElementById('nextPage').onclick = () => { currentPage++; renderTable(); };
  document.querySelectorAll('.edit-btn').forEach(b => b.onclick = () => openEditModal(b.dataset.id));
  document.querySelectorAll('.delete-btn').forEach(b => b.onclick = () => deleteTransaction(b.dataset.id));
  document.querySelectorAll('.row-check').forEach(cb => cb.onchange = () => {
    if (cb.checked) selectedIds.add(cb.dataset.id); else selectedIds.delete(cb.dataset.id);
    updateBulkBar();
  });
  const checkAll = document.getElementById('checkAll');
  checkAll.checked = pageItems.length > 0 && pageItems.every(t => selectedIds.has(t.id));
  checkAll.onchange = () => {
    pageItems.forEach(t => { if (checkAll.checked) selectedIds.add(t.id); else selectedIds.delete(t.id); });
    renderTable(); updateBulkBar();
  };
  updateSortIndicators();
}

function updateBulkBar(){
  const bar = document.getElementById('bulkBar');
  bar.classList.toggle('hidden', selectedIds.size === 0);
  document.getElementById('bulkCount').textContent = `${selectedIds.size} selected`;
  // The header checkbox only covers the current page; offer every row the filters match.
  const matching = tableTransactions();
  const selAll = document.getElementById('bulkSelectAll');
  selAll.textContent = `Select all ${matching.length} matching`;
  selAll.classList.toggle('hidden', matching.length <= selectedIds.size || matching.every(t => selectedIds.has(t.id)));
  const spendables = budgetConfig.buckets.filter(b => !['unmapped'].includes(b.id));
  document.getElementById('bulkBucket').innerHTML = spendables.map(b => `<option value="${b.id}">${escapeHtml(b.label)}</option>`).join('');
  document.getElementById('bulkCategory').innerHTML = allExpenseCategories().map(c => `<option value="${escapeAttr(c)}">${escapeHtml(c)}</option>`).join('');
  document.getElementById('bulkPerson').innerHTML = (budgetConfig.people||[]).map(p => `<option value="${p.id}">${escapeHtml(p.label)}</option>`).join('');
}

function updateSortIndicators(){
  document.querySelectorAll('#txTable th[data-sort]').forEach(th => {
    th.classList.remove('sort-asc','sort-desc');
    if (th.dataset.sort === sortState.col) th.classList.add(sortState.dir === 'asc' ? 'sort-asc' : 'sort-desc');
  });
}

function refreshOptionLists(){
  const cats = [...new Set(transactions.map(t => t.category))].sort();
  const methods = [...new Set(transactions.map(t => t.method).filter(Boolean))].sort();
  document.getElementById('filterCategory').innerHTML = '<option value="">All Categories</option>' + cats.map(c => `<option value="${escapeAttr(c)}">${escapeHtml(c)}</option>`).join('');
  document.getElementById('filterMethod').innerHTML = '<option value="">All Methods</option><option value="__none__">(No method)</option>' + methods.map(m => `<option value="${escapeAttr(m)}">${escapeHtml(m)}</option>`).join('');
  document.getElementById('methodList').innerHTML = methods.map(m => `<option value="${escapeAttr(m)}">`).join('');
  document.getElementById('filterPerson').innerHTML = '<option value="">All People</option>' + (budgetConfig.people||[]).map(p => `<option value="${p.id}">${escapeHtml(p.label)}</option>`).join('');
  document.getElementById('filterCategory').value = tableFilters.category;
  document.getElementById('filterMethod').value = tableFilters.method;
  document.getElementById('filterPerson').value = tableFilters.person;
}

// Card payments and income aren't attributable spend, so the person/bucket/
// one-off controls hide for them.
function syncFormMode(tx){
  const type = document.getElementById('fType').value;
  const isCardPay = type === 'cardpayment';
  const isIncome = type === 'income';
  document.getElementById('fPersonWrap').style.display = (isCardPay || isIncome) ? 'none' : '';
  document.getElementById('fBucketWrap').style.display = (isCardPay || isIncome) ? 'none' : '';
  document.getElementById('fOneOffWrap').style.display = isCardPay ? 'none' : '';
  document.getElementById('fPerson').innerHTML = (budgetConfig.people||[]).map(p => `<option value="${p.id}">${escapeHtml(p.label)}</option>`).join('');
  const auto = tx ? effectivePerson(tx, budgetConfig) : 'joint';
  document.getElementById('fPerson').value = (tx && tx.person) ? tx.person : auto;
}

// Category dropdown is a fixed list per type; "+ Add new category" keeps it
// controlled but extensible (persisted to settings so it syncs).
function populateCategorySelect(type, selectedValue){
  const sel = document.getElementById('fCategory');
  let options;
  if (type === 'income') options = ['Income'];
  else if (type === 'savings') options = sleeveCategories();
  else if (type === 'cardpayment') options = ['Card Payment'];
  else options = allExpenseCategories();
  if (selectedValue && !options.includes(selectedValue)) options = [selectedValue, ...options];
  sel.innerHTML = options.map(c => `<option value="${escapeAttr(c)}">${escapeHtml(c)}</option>`).join('') +
    (type === 'expense' ? '<option value="__new__">+ Add new category…</option>' : '');
  sel.value = selectedValue || options[0] || '';
}

function populateBucketSelect(tx){
  const wrap = document.getElementById('fBucketWrap');
  const sel = document.getElementById('fBucket');
  const type = document.getElementById('fType').value;
  wrap.style.display = type === 'income' ? 'none' : '';
  const autoBucket = effectiveBucket({ type, category: document.getElementById('fCategory').value, bucketOverride: null }, budgetConfig);
  const autoLabel = (bucketOf(budgetConfig, autoBucket) || {}).label || autoBucket || '—';
  sel.innerHTML = `<option value="auto">Auto — ${escapeHtml(autoLabel)}</option>` +
    budgetConfig.buckets.filter(b => b.id !== 'unmapped').map(b => `<option value="${b.id}">${escapeHtml(b.label)}</option>`).join('');
  sel.value = (tx && tx.bucketOverride) ? tx.bucketOverride : 'auto';
}

function updateSubtitle(){
  const ds = allDates();
  const el = document.getElementById('subtitle');
  if (ds.length === 0) { el.textContent = 'No transactions yet'; return; }
  el.textContent = `${transactions.length} transactions tracked • ${ds[0]} to ${ds[ds.length-1]}`;
}

function render(){
  updateSubtitle();
  renderSummary();
  renderDonut();
  renderMonthlyBar();
  renderTrend();
  renderMethodBars();
  renderTable();
  renderBudget();
  renderCards();
}

function openAddModal(){
  editingId = null;
  document.getElementById('modalTitle').textContent = 'Add Transaction';
  document.getElementById('txForm').reset();
  document.getElementById('fDate').value = isoDate(new Date());
  document.getElementById('fType').value = 'expense';
  document.getElementById('fOneOff').checked = false;
  populateCategorySelect('expense');
  populateBucketSelect(null);
  syncFormMode(null);
  document.getElementById('modalOverlay').classList.remove('hidden');
  document.getElementById('fCategory').focus();
}
function openEditModal(id){
  const t = transactions.find(x => x.id === id);
  if (!t) return;
  editingId = id;
  document.getElementById('modalTitle').textContent = 'Edit Transaction';
  document.getElementById('fType').value = t.type;
  document.getElementById('fDate').value = t.date;
  populateCategorySelect(t.type, t.category);
  document.getElementById('fDescription').value = t.description || '';
  document.getElementById('fAmount').value = t.amount;
  document.getElementById('fMethod').value = t.method || '';
  document.getElementById('fNotes').value = t.notes || '';
  document.getElementById('fOneOff').checked = !!t.oneOff;
  populateBucketSelect(t);
  syncFormMode(t);
  document.getElementById('modalOverlay').classList.remove('hidden');
}
function closeModal(){ document.getElementById('modalOverlay').classList.add('hidden'); editingId = null; }

function deleteTransaction(id){
  if (!confirm('Delete this transaction?')) return;
  adapter.transactions.remove(id);
}

function csvEscape(v){ const s = String(v ?? ''); if (/[",\r\n]/.test(s)) return '"' + s.replace(/"/g,'""') + '"'; return s; }
function downloadFile(content, filename, mime){
  const blob = new Blob([content], {type: mime});
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); document.body.removeChild(a);
  URL.revokeObjectURL(url);
}
function exportCsv(){
  const list = tableTransactions();
  const header = ['Date','Type','Category','Description','Amount (AED)','Payment Method','Notes'];
  const rows = list.map(t => [t.date,t.type,t.category,t.description,t.amount,t.method,t.notes]);
  const csv = [header, ...rows].map(r => r.map(csvEscape).join(',')).join('\r\n');
  downloadFile(csv, 'expenses_export.csv', 'text/csv');
}
function exportJsonBackup(){
  downloadFile(JSON.stringify({transactions, assets, assetEntries}, null, 2), 'expense_dashboard_backup.json', 'application/json');
}
function importJsonFile(file){
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const data = JSON.parse(reader.result);
      const txList = Array.isArray(data) ? data : data.transactions;
      if (!Array.isArray(txList)) throw new Error('Expected a transactions array');
      if (!confirm(`Import ${txList.length} transaction records? This will replace all current data.`)) return;
      adapter.transactions.replaceAll(txList);
      if (data.assets) adapter.assets.replaceAll(data.assets);
      if (data.assetEntries) adapter.assetEntries.replaceAll(data.assetEntries);
      applyPreset('all');
    } catch(e) { alert('Could not import file: ' + e.message); }
  };
  reader.readAsText(file);
}
function resetToImported(){
  if (!confirm('Reset all transactions back to the originally imported spreadsheet data? This discards any manual edits to transactions (accounts/investments are not affected).')) return;
  import('./seed-data.js').then(({SEED_TRANSACTIONS}) => adapter.transactions.replaceAll(SEED_TRANSACTIONS.slice()));
}

function setThemeButtonLabel(t){
  document.getElementById('themeToggle').innerHTML = (t === 'dark' ? icon('sun') + ' Light mode' : icon('moon') + ' Dark mode');
}
function loadTheme(){
  const t = localStorage.getItem(THEME_KEY) || 'light';
  document.documentElement.dataset.theme = t;
  setThemeButtonLabel(t);
}
function toggleTheme(){
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  localStorage.setItem(THEME_KEY, next);
  setThemeButtonLabel(next);
  render(); renderNetWorth();
}

// ---------- Net Worth tab ----------

function currentBalance(assetId){ return computeBalanceAt(assetId, null); }

// A holding (ticker + shares) is valued live: shares × price in AED, preferring
// a manual override, then the last fetched price; falls back to entry balances.
function isHolding(a){ return !!(a.ticker && Number(a.shares) > 0); }
function holdingPriceAED(a){
  const manual = Number(a.manualPriceAED);
  if (manual > 0) return { price: manual, source: 'manual' };
  const last = Number(a.lastPriceAED);
  if (last > 0) return { price: last, source: 'live' };
  return null;
}
function assetValue(a){
  if (isHolding(a)) {
    const p = holdingPriceAED(a);
    if (p) return Number(a.shares) * p.price;
  }
  return currentBalance(a.id);
}
function computeBalanceAt(assetId, asOfDate){
  const entries = assetEntries
    .filter(e => e.assetId === assetId && (!asOfDate || e.date <= asOfDate))
    .slice()
    .sort((a,b) => a.date < b.date ? -1 : a.date > b.date ? 1 : 0);
  let balance = 0;
  for (const e of entries) {
    const amt = Number(e.amount) || 0;
    if (e.kind === 'snapshot') balance = amt;
    else if (e.kind === 'deposit' || e.kind === 'buy' || e.kind === 'interest' || e.kind === 'dividend') balance += amt;
    else if (e.kind === 'withdrawal' || e.kind === 'sell') balance -= amt;
  }
  return balance;
}

function renderNetWorthSummary(){
  const byCat = {bank_savings:0, fixed_deposit:0, stocks_funds:0, other:0};
  let total = 0;
  assets.forEach(a => { const bal = assetValue(a); byCat[a.category] = (byCat[a.category]||0) + bal; total += bal; });
  animateValue(document.getElementById('nwTotal'), total, fmtMoney);
  animateValue(document.getElementById('nwBank'), byCat.bank_savings, fmtMoney);
  animateValue(document.getElementById('nwFixed'), byCat.fixed_deposit, fmtMoney);
  animateValue(document.getElementById('nwStocks'), byCat.stocks_funds, fmtMoney);
}

function renderNetWorthDonut(){
  const byCat = {};
  assets.forEach(a => { byCat[a.category] = (byCat[a.category]||0) + assetValue(a); });
  const entries = Object.entries(byCat).filter(([,v]) => v > 0).map(([cat,val]) => ({label: ASSET_CATEGORY_LABELS[cat]||cat, value: val, color: colorFor(cat)}));
  document.getElementById('nwDonutWrap').innerHTML = donutSvg(entries);
  const total = entries.reduce((s,e)=>s+e.value,0);
  document.getElementById('nwDonutLegend').innerHTML = entries.map(e => {
    const pct = total > 0 ? (e.value/total*100).toFixed(1) : '0';
    return `<div class="legend-item"><span class="dot" style="background:${e.color}"></span>${escapeHtml(e.label)}<span class="legend-val">${fmtMoney(e.value)} (${pct}%)</span></div>`;
  }).join('') || '<div class="empty">No accounts yet</div>';
}

function renderNetWorthAccountBars(){
  const entries = assets.map(a => ({name:a.name, value:assetValue(a)})).sort((a,b) => b.value-a.value);
  const max = Math.max(1, ...entries.map(e => e.value));
  document.getElementById('nwAccountBars').innerHTML = entries.map(e => `
    <div class="method-row">
      <div class="method-label">${escapeHtml(e.name)}</div>
      <div class="method-bar-track"><div class="method-bar-fill" style="width:${Math.max(0,(e.value/max*100)).toFixed(1)}%; background:${colorFor(e.name)}"></div></div>
      <div class="method-value">${fmtMoney(e.value)}</div>
    </div>`).join('') || '<div class="empty">No accounts yet</div>';
}

function renderNetWorthTrend(){
  if (assets.length === 0 || assetEntries.length === 0) { document.getElementById('nwTrendWrap').innerHTML = '<div class="empty">Add a balance entry to see your trend</div>'; return; }
  const allEntryDates = assetEntries.map(e => e.date).sort();
  const start = allEntryDates[0];
  const today = isoDate(new Date());
  const months = [];
  let d = new Date(start.slice(0,7) + '-01T00:00:00');
  const endD = new Date(today.slice(0,7) + '-01T00:00:00');
  while (d <= endD) { months.push(isoDate(d).slice(0,7)); d.setMonth(d.getMonth()+1); }
  const values = months.map(ym => {
    const monthEnd = new Date(ym + '-01T00:00:00'); monthEnd.setMonth(monthEnd.getMonth()+1); monthEnd.setDate(0);
    const asOf = isoDate(monthEnd);
    return assets.reduce((s,a) => s + computeBalanceAt(a.id, asOf), 0);
  });
  document.getElementById('nwTrendWrap').innerHTML = lineChartSvg(months.map(fmtMonth), values, '#10b981');
}

function renderAssetGrid(){
  document.getElementById('assetGrid').innerHTML = assets.map(a => {
    const bal = assetValue(a);
    let holdingHtml = '';
    if (isHolding(a)) {
      const p = holdingPriceAED(a);
      const priceTxt = p ? `${Number(a.shares)} × ${fmtMoney(p.price)}${p.source==='manual'?' (manual)':''}` : `${Number(a.shares)} shares — no price yet`;
      let plHtml = '';
      const buy = Number(a.buyPriceAED);
      if (p && buy > 0) {
        const cost = Number(a.shares) * buy;
        const pl = bal - cost;
        const plPct = cost > 0 ? (pl / cost * 100) : 0;
        plHtml = `<span class="pl-chip ${pl >= 0 ? 'up' : 'down'}">${pl >= 0 ? '▲' : '▼'} ${fmtMoney(Math.abs(pl))} (${plPct.toFixed(1)}%)</span>`;
      }
      const staleTxt = (!Number(a.manualPriceAED) && a.lastPriceAt) ? `<span class="hint"> · ${escapeHtml(a.ticker)} @ ${new Date(a.lastPriceAt).toLocaleString([], {day:'2-digit', month:'short', hour:'2-digit', minute:'2-digit'})}</span>` : '';
      holdingHtml = `<div class="holding-line">${escapeHtml(priceTxt)}${plHtml}${staleTxt}</div>`;
    }
    return `
    <div class="asset-card">
      <div class="asset-card-head">
        <div>
          <div class="asset-name">${escapeHtml(a.name)}</div>
          <div class="asset-meta">${escapeHtml(a.institution||'')}${a.ticker?` · ${escapeHtml(a.ticker)}${a.exchange?' ('+escapeHtml(a.exchange)+')':''}`:''}</div>
        </div>
        <span class="category-pill">${icon(ASSET_CATEGORY_ICONS[a.category]||'gem')}${escapeHtml(ASSET_CATEGORY_LABELS[a.category]||a.category)}</span>
      </div>
      <div class="asset-balance">${fmtMoney(bal)}</div>
      ${holdingHtml}
      <div class="asset-actions">
        <button class="icon-btn add-entry-btn" data-id="${a.id}">${icon('plus')} Entry</button>
        <button class="icon-btn history-btn" data-id="${a.id}">${icon('clock')} History</button>
        <button class="icon-btn edit-asset-btn" data-id="${a.id}">${icon('edit')} Edit</button>
        <button class="icon-btn delete-asset-btn" data-id="${a.id}">${icon('trash')} Delete</button>
      </div>
    </div>`;
  }).join('') || '<div class="empty">No accounts or investments yet. Click "+ Add Account/Investment" to start.</div>';

  document.querySelectorAll('.add-entry-btn').forEach(b => b.onclick = () => openEntryModal(b.dataset.id));
  document.querySelectorAll('.history-btn').forEach(b => b.onclick = () => openAssetDetail(b.dataset.id));
  document.querySelectorAll('.edit-asset-btn').forEach(b => b.onclick = () => openEditAssetModal(b.dataset.id));
  document.querySelectorAll('.delete-asset-btn').forEach(b => b.onclick = () => deleteAsset(b.dataset.id));
}

function renderNetWorth(){
  renderNetWorthSummary();
  renderNetWorthDonut();
  renderNetWorthAccountBars();
  renderNetWorthTrend();
  renderAssetGrid();
}

function openAddAssetModal(){
  editingAssetId = null;
  document.getElementById('assetModalTitle').textContent = 'Add Account/Investment';
  document.getElementById('assetForm').reset();
  document.getElementById('assetModalOverlay').classList.remove('hidden');
}
function openEditAssetModal(id){
  const a = assets.find(x => x.id === id);
  if (!a) return;
  editingAssetId = id;
  document.getElementById('assetModalTitle').textContent = 'Edit Account/Investment';
  document.getElementById('aName').value = a.name;
  document.getElementById('aCategory').value = a.category;
  document.getElementById('aInstitution').value = a.institution || '';
  document.getElementById('aTicker').value = a.ticker || '';
  document.getElementById('aExchange').value = a.exchange || '';
  document.getElementById('aShares').value = a.shares ?? '';
  document.getElementById('aBuyPrice').value = a.buyPriceAED ?? '';
  document.getElementById('aBuyDate').value = a.buyDate || '';
  document.getElementById('aManualPrice').value = a.manualPriceAED ?? '';
  document.getElementById('assetModalOverlay').classList.remove('hidden');
}
function closeAssetModal(){ document.getElementById('assetModalOverlay').classList.add('hidden'); editingAssetId = null; }
function deleteAsset(id){
  if (!confirm('Delete this account/investment and all its history?')) return;
  assetEntries.filter(e => e.assetId === id).forEach(e => adapter.assetEntries.remove(e.id));
  adapter.assets.remove(id);
}

function openEntryModal(assetId){
  activeAssetId = assetId;
  document.getElementById('entryForm').reset();
  document.getElementById('eDate').value = isoDate(new Date());
  document.getElementById('eKind').value = 'snapshot';
  document.getElementById('entryModalTitle').textContent = 'Add Entry — ' + (assets.find(a=>a.id===assetId)||{}).name;
  document.getElementById('entryModalOverlay').classList.remove('hidden');
}
function closeEntryModal(){ document.getElementById('entryModalOverlay').classList.add('hidden'); activeAssetId = null; }

function openAssetDetail(assetId){
  const a = assets.find(x => x.id === assetId);
  if (!a) return;
  document.getElementById('assetDetailTitle').textContent = a.name + ' — History';
  const entries = assetEntries.filter(e => e.assetId === assetId).slice().sort((x,y) => x.date < y.date ? 1 : -1);
  document.getElementById('assetDetailBody').innerHTML = `
    <table><thead><tr><th>Date</th><th>Type</th><th>Amount</th><th>Note</th><th></th></tr></thead><tbody>
    ${entries.map(e => `<tr>
        <td>${e.date}</td>
        <td>${escapeHtml(e.kind)}</td>
        <td>${fmtMoney(e.amount)}</td>
        <td>${escapeHtml(e.note||'')}</td>
        <td><button class="icon-btn delete-entry-btn" data-id="${e.id}" title="Delete">${icon('trash')}</button></td>
      </tr>`).join('') || '<tr><td colspan="5" class="empty">No entries yet</td></tr>'}
    </tbody></table>`;
  document.querySelectorAll('.delete-entry-btn').forEach(b => b.onclick = () => {
    if (confirm('Delete this entry?')) { adapter.assetEntries.remove(b.dataset.id); openAssetDetail(assetId); }
  });
  document.getElementById('assetDetailOverlay').classList.remove('hidden');
}

// ---------- Budget tab ----------

function fmtMoney0(n){
  let v = Number(n) || 0;
  if (Math.abs(v) < 0.5) v = 0; // kill floating-point "-0" from balanced payments
  return 'AED ' + v.toLocaleString('en-US', {maximumFractionDigits:0});
}

function aggregateMonths(months){
  const results = months.map(m => computeMonth(transactions, budgetConfig, m, { excludeOneOff }));
  const agg = { income:0, spent:0, logged:0, oneOffIncome:0, oneOffSpend:0, byBucket:{}, bySleeve:{}, byPerson:{} };
  for (const r of results) {
    agg.income += r.income; agg.spent += r.spent; agg.logged += r.logged;
    agg.oneOffIncome += r.oneOffIncome; agg.oneOffSpend += r.oneOffSpend;
    for (const [b, rec] of Object.entries(r.byBucket)) {
      const t = agg.byBucket[b] || (agg.byBucket[b] = { spent:0, byCategory:{} });
      t.spent += rec.spent;
      for (const [c, v] of Object.entries(rec.byCategory)) t.byCategory[c] = (t.byCategory[c]||0) + v;
    }
    for (const [k, v] of Object.entries(r.bySleeve)) agg.bySleeve[k] = (agg.bySleeve[k]||0) + v;
    for (const [k, v] of Object.entries(r.byPerson)) agg.byPerson[k] = (agg.byPerson[k]||0) + v;
  }
  agg.residual = agg.income - agg.spent;
  agg.savingsDisplay = agg.logged > 0 ? agg.logged : agg.residual;
  return agg;
}

function fillClass(spent, budget){
  if (budget <= 0) return spent > 0 ? 'red' : 'green';
  const pct = spent / budget;
  if (pct > 1) return 'red';
  if (pct >= 0.8) return 'amber';
  return 'green';
}

function paceLabel(fillFrac, paceFrac){
  const d = fillFrac - paceFrac;
  if (d > 0.05) return { txt: 'ahead of pace', cls: 'pace-bad' };
  if (d < -0.05) return { txt: 'behind pace', cls: 'pace-good' };
  return { txt: 'on pace', cls: 'pace-ok' };
}

function renderBudget(){
  if (!document.getElementById('budgetTiles') || !adapter) return;
  // Transactions arrive after the listeners are wired, so settle on a sensible
  // month once data exists — unless the user has already chosen one.
  if (!budgetMonthPicked && budgetMonth !== 'all') {
    const want = defaultViewMonth();
    if (want !== budgetMonth) {
      budgetMonth = want;
      const mi = document.getElementById('budgetMonth');
      if (mi) mi.value = want;
    }
  }
  const cfg = budgetConfig;
  const now = new Date();
  const nowYm = currentYm(now);
  const allTime = budgetMonth === 'all';
  const months = allTime ? monthRange(cfg.firstMonth, nowYm) : [budgetMonth];
  const n = Math.max(1, months.length);
  const agg = aggregateMonths(months);
  const isCur = !allTime && budgetMonth === nowYm;
  const day = now.getDate(), daysIn = new Date(now.getFullYear(), now.getMonth()+1, 0).getDate();
  const paceFrac = isCur ? day / daysIn : 1;
  const baseline = cfg.monthlyIncome * n;
  const savTarget = bucketOf(cfg, 'savings_investment').budget * n;
  const sinkBal = sinkingBalance(transactions, cfg, allTime ? nowYm : budgetMonth);
  const proj = allTime ? null : computeProjection(transactions, cfg, budgetMonth, now, endedRecurring);

  document.getElementById('budgetAllTimeBtn').classList.toggle('active', allTime);

  // Tiles. The projection tile explains itself — committed vs run-rate — because
  // "projected 31,000" is only trustworthy if you can see where it came from.
  const savPct = savTarget > 0 ? (agg.savingsDisplay / savTarget * 100) : 0;
  let projTile;
  if (isCur && proj) {
    projTile = `${fmtMoney0(proj.projected)}<div class="tile-note">${fmtMoney0(proj.committedRemaining)} still committed · ${fmtMoney0(proj.discretionaryRunRate)} run-rate</div>`;
  } else projTile = '—';
  const oneOffNote = (agg.oneOffSpend || agg.oneOffIncome) && !excludeOneOff
    ? `<div class="tile-note">incl. ${fmtMoney0(agg.oneOffSpend)} one-off spend</div>` : '';
  document.getElementById('budgetTiles').innerHTML = `
    <div class="card"><div class="card-icon income">${icon('trending-up')}</div><div class="card-label">Income ${isCur?'MTD':''}</div><div class="card-value">${fmtMoney0(agg.income)}</div>${agg.oneOffIncome && !excludeOneOff ? `<div class="tile-note">incl. ${fmtMoney0(agg.oneOffIncome)} one-off</div>` : ''}</div>
    <div class="card"><div class="card-icon expense">${icon('trending-down')}</div><div class="card-label">Spent ${isCur?'MTD':''}</div><div class="card-value">${fmtMoney0(agg.spent)}</div>${oneOffNote}</div>
    <div class="card"><div class="card-icon rate">${icon('clock')}</div><div class="card-label">Projected month-end</div><div class="card-value">${projTile}</div></div>
    <div class="card"><div class="card-icon savings">${icon('wallet')}</div><div class="card-label">Savings vs ${fmtMoney0(savTarget)}</div><div class="card-value ${agg.savingsDisplay>=0?'positive':'negative'}">${fmtMoney0(agg.savingsDisplay)} <span class="tile-sub">(${savPct.toFixed(0)}%)</span></div></div>
    <div class="card"><div class="card-icon networth">${icon('landmark')}</div><div class="card-label">Sinking Fund balance</div><div class="card-value ${sinkBal>=0?'positive':'negative'}">${fmtMoney0(sinkBal)}</div></div>`;

  // Donut — % of income consumed per bucket, savings as the remaining arc
  const donutEntries = cfg.buckets
    .filter(b => b.id !== 'savings_investment')
    .map(b => ({ label: b.label, value: Math.max(0, (agg.byBucket[b.id]||{}).spent || 0), color: b.color }))
    .filter(e => e.value > 0);
  if (agg.savingsDisplay > 0) donutEntries.push({ label: 'Savings & Investment', value: agg.savingsDisplay, color: bucketOf(cfg,'savings_investment').color });
  const spentPct = baseline > 0 ? Math.round(agg.spent / baseline * 100) : 0;
  document.getElementById('budgetDonutWrap').innerHTML = donutSvg(donutEntries, `${spentPct}% spent`, baseline);
  document.getElementById('budgetDonutLegend').innerHTML = donutEntries.map(e => {
    const pct = baseline > 0 ? (e.value / baseline * 100).toFixed(1) : '0';
    return `<div class="legend-item"><span class="dot" style="background:${e.color}"></span>${escapeHtml(e.label)}<span class="legend-val">${fmtMoney0(e.value)} (${pct}% of income)</span></div>`;
  }).join('') || '<div class="empty">No data for this month</div>';

  // Savings panel — residual vs logged side by side, plus the three sleeves
  const sleeves = cfg.savingsSleeves.map(s => {
    const loggedAmt = agg.bySleeve[s.label] || 0;
    const target = s.target * n;
    return `<div class="sleeve-row">
      <div class="sleeve-label">${escapeHtml(s.label)}</div>
      <div class="method-bar-track"><div class="method-bar-fill ${loggedAmt >= target ? 'green-bg' : ''}" style="width:${Math.min(100, target>0 ? loggedAmt/target*100 : 0).toFixed(1)}%; background:${bucketOf(cfg,'savings_investment').color}"></div></div>
      <div class="sleeve-vals">${fmtMoney0(loggedAmt)} / ${fmtMoney0(target)}</div>
    </div>`;
  }).join('');
  document.getElementById('savingsPanel').innerHTML = `
    <div class="savings-headline ${agg.savingsDisplay>=0?'positive':'negative'}">${fmtMoney0(agg.savingsDisplay)} <span class="tile-sub">of ${fmtMoney0(savTarget)} target</span></div>
    <div class="savings-duo">
      <div><span class="hint">Residual (income − expenses)</span><br><strong>${fmtMoney0(agg.residual)}</strong></div>
      <div><span class="hint">Logged transfers</span><br><strong>${fmtMoney0(agg.logged)}</strong>${agg.logged>0?`<span class="hint"> gap ${fmtMoney0(agg.residual-agg.logged)}</span>`:''}</div>
    </div>
    <div class="sleeves">${sleeves}</div>
    ${agg.logged>0?'':'<div class="hint-block">Showing the residual — log actual transfers with the "Savings & Investment" transaction type to track intended vs actual.</div>'}`;

  // Bucket bars
  let barsHtml = '';
  for (const b of cfg.buckets) {
    const spent = (agg.byBucket[b.id]||{}).spent || 0;
    if (b.id === 'unmapped' && spent === 0) continue;
    const isSavings = b.id === 'savings_investment';
    const isSinking = !!b.rolling;
    const value = isSavings ? agg.savingsDisplay : spent;
    const carry = (b.rollover && !allTime) ? bucketCarry(transactions, cfg, b.id, budgetMonth) : 0;
    const budget = b.budget * n + carry;
    const fillFrac = budget > 0 ? Math.max(0, value / budget) : (value > 0 ? 1 : 0);
    let cls;
    if (isSavings) cls = fillFrac >= paceFrac * 0.999 ? 'green' : (fillFrac >= paceFrac * 0.6 ? 'amber' : 'red');
    else if (isSinking) cls = sinkBal < 0 ? 'red' : 'green';
    else cls = fillClass(value, budget);
    const pctTxt = budget > 0 ? `${(fillFrac*100).toFixed(0)}%` : (value > 0 ? '—' : '0%');
    let paceHtml = '';
    if (isCur && budget > 0 && !isSinking && b.id !== 'debt_service') {
      const p = isSavings
        ? (fillFrac >= paceFrac - 0.05 ? {txt:'on track', cls:'pace-good'} : {txt:'behind target', cls:'pace-bad'})
        : paceLabel(fillFrac, paceFrac);
      paceHtml = `<span class="pace-chip ${p.cls}">${p.txt}</span>`;
    }
    const warnHtml = b.id === 'unmapped' ? `<span class="pace-chip pace-bad">${icon('alert')} unmapped</span>` : '';
    const balHtml = isSinking ? `<span class="pace-chip ${sinkBal>=0?'pace-good':'pace-bad'}">balance ${fmtMoney0(sinkBal)}</span>` : '';
    const carryHtml = carry ? `<span class="pace-chip ${carry>=0?'pace-good':'pace-bad'}" title="Carried from previous months">${carry>=0?'+':''}${fmtMoney0(carry)} carried</span>` : '';

    // Detail: category breakdown + sub-caps
    const byCat = Object.entries((agg.byBucket[b.id]||{}).byCategory || {}).sort((a,c) => c[1]-a[1]);
    const catRows = byCat.map(([c,v]) => `<div class="cat-row"><span class="dot" style="background:${colorFor(c)}"></span>${escapeHtml(c)}<span class="legend-val">${fmtMoney0(v)}</span></div>`).join('') || '<div class="empty">Nothing here this period</div>';
    let capsHtml = '';
    const defs = cfg.subCaps[b.id] || [];
    if (defs.length) {
      const byCatMap = (agg.byBucket[b.id]||{}).byCategory || {};
      const capSpends = defs.map(d => d.categories.reduce((s,c) => s + (byCatMap[c]||0), 0));
      const nonBufferSum = defs.reduce((s,d,i) => d.buffer ? s : s + capSpends[i], 0);
      capsHtml = '<div class="subcaps">' + defs.map((d,i) => {
        const sp = d.buffer ? Math.max(0, spent - nonBufferSum) : capSpends[i];
        const isFloor = d.floor != null;
        const limit = (isFloor ? d.floor : d.cap) * n;
        const frac = limit > 0 ? sp / limit : 0;
        const cCls = isFloor ? (sp >= limit * paceFrac ? 'green' : 'amber') : fillClass(sp, limit);
        return `<div class="subcap-row">
          <div class="subcap-label">${escapeHtml(d.label)} <span class="hint">${isFloor ? '≥' : '≤'} ${fmtMoney0(limit)}</span></div>
          <div class="method-bar-track"><div class="bucket-fill ${cCls}" style="width:${Math.min(100, frac*100).toFixed(1)}%"></div></div>
          <div class="sleeve-vals">${fmtMoney0(sp)}</div>
        </div>`;
      }).join('') + '</div>';
    }

    barsHtml += `
    <div class="bucket-row" data-bucket="${b.id}">
      <button type="button" class="bucket-head">
        <span class="dot" style="background:${b.color}"></span>
        <span class="bucket-name">${escapeHtml(b.label)}${b.legacy ? ' <span class="hint">(legacy)</span>' : ''}</span>
        ${paceHtml}${balHtml}${carryHtml}${warnHtml}
        <span class="bucket-nums">${fmtMoney0(value)} / ${budget>0?fmtMoney0(budget):'0'} <span class="hint">(${pctTxt})</span></span>
        ${icon('chevron','chev')}
      </button>
      <div class="bucket-track">
        <div class="bucket-fill ${cls}" style="width:${Math.min(100, fillFrac*100).toFixed(1)}%"></div>
        ${isCur && budget>0 && !isSinking ? `<div class="pace-line" style="left:${(paceFrac*100).toFixed(1)}%"></div>` : ''}
      </div>
      <div class="bucket-detail hidden">${catRows}${capsHtml}</div>
    </div>`;
  }
  document.getElementById('bucketBars').innerHTML = barsHtml;
  document.querySelectorAll('.bucket-head').forEach(h => h.onclick = () => {
    h.parentElement.querySelector('.bucket-detail').classList.toggle('hidden');
    h.parentElement.classList.toggle('open');
  });

  renderPersonPanel(agg);
  renderRecurringPanel(allTime ? nowYm : budgetMonth);
  renderBudgetTrend();

  // Leak alerts (month view only — pick a month for actionable alerts)
  const alertsEl = document.getElementById('leakAlerts');
  if (allTime) {
    alertsEl.innerHTML = '<div class="empty">Pick a specific month to see its leak alerts.</div>';
  } else {
    const alerts = computeAlerts(transactions, cfg, budgetMonth, now, endedRecurring);
    alertsEl.innerHTML = alerts.map(a => `
      <div class="alert-row ${a.sev}">${icon(a.sev==='info'?'search':'alert')}<span>${escapeHtml(a.text)}</span>
      ${a.txId ? `<button class="icon-btn mark-oneoff-btn" data-id="${a.txId}" title="Mark as one-off">${icon('star')}</button>` : ''}</div>
    `).join('') || `<div class="alert-row ok">${icon('check')}<span>No leaks detected — all buckets look healthy.</span></div>`;
    alertsEl.querySelectorAll('.mark-oneoff-btn').forEach(b => b.onclick = () => {
      adapter.transactions.update(b.dataset.id, { oneOff: true });
    });
  }
}

function renderPersonPanel(agg){
  const cfg = budgetConfig;
  const entries = (cfg.people||[])
    .map(p => ({ ...p, value: agg.byPerson[p.id] || 0 }))
    .filter(p => p.value !== 0)
    .sort((a,b) => b.value - a.value);
  const total = entries.reduce((s,e) => s+e.value, 0);
  const el = document.getElementById('personPanel');
  if (!entries.length) { el.innerHTML = '<div class="empty">No attributable spend in this period.</div>'; return; }
  el.innerHTML = entries.map(p => {
    const pct = total > 0 ? (p.value/total*100) : 0;
    return `<div class="method-row person-row" data-person="${p.id}">
      <div class="method-label">${escapeHtml(p.label)}</div>
      <div class="method-bar-track"><div class="method-bar-fill" style="width:${pct.toFixed(1)}%; background:${p.color}"></div></div>
      <div class="method-value">${fmtMoney0(p.value)} <span class="hint">${pct.toFixed(0)}%</span></div>
    </div>`;
  }).join('') + `<div class="hint-block">Derived from category and description names; set explicitly on any transaction to override.</div>`;
  el.querySelectorAll('.person-row').forEach(r => r.onclick = () => {
    tableFilters.person = r.dataset.person;
    document.getElementById('filterPerson').value = r.dataset.person;
    document.querySelector('[data-tab="expenses"]').click();
    currentPage = 1; renderTable();
    document.querySelector('.table-section').scrollIntoView({behavior:'smooth'});
  });
}

function renderRecurringPanel(ym){
  const cfg = budgetConfig;
  const all = detectRecurring(transactions, cfg, ym, endedRecurring);
  const list = all.filter(r => r.active).slice(0, 14);
  const endedCount = all.filter(r => r.ended).length;
  const threshold = (cfg.recurring && cfg.recurring.changeThresholdPct) || 15;
  const el = document.getElementById('recurringPanel');
  const endedFooter = endedCount
    ? `<div class="hint-block">${endedCount} charge${endedCount>1?'s':''} marked as ended and excluded. <button type="button" class="icon-btn" id="restoreRecurring">Restore all</button></div>` : '';
  if (!list.length) { el.innerHTML = '<div class="empty">Not enough history yet to detect recurring charges.</div>' + endedFooter; wireRecurringActions(ym); return; }
  const monthlyTotal = list.reduce((s,r) => s + r.typical, 0);
  el.innerHTML = `<div class="hint-block">Detected ${list.length} recurring charges — about <strong>${fmtMoney0(monthlyTotal)}</strong>/month committed.</div>` +
    list.map(r => {
      const changed = r.previous && Math.abs(r.changePct) >= threshold;
      const up = r.changePct > 0;
      const sparks = r.months.slice(-6);
      const maxV = Math.max(...sparks.map(s => Math.abs(s.amount)), 1);
      const spark = sparks.map(s => `<span class="spark-bar" style="height:${Math.max(8, Math.abs(s.amount)/maxV*100).toFixed(0)}%" title="${s.ym}: ${fmtMoney0(s.amount)}"></span>`).join('');
      return `<div class="recurring-row ${changed ? (up ? 'up' : 'down') : ''}">
        <div class="rec-main">
          <div class="rec-label">${escapeHtml(r.label)}</div>
          <div class="rec-cat hint">${escapeHtml(r.category)}${r.postedThisMonth == null ? ' · not yet this month' : ''}</div>
        </div>
        <div class="spark">${spark}</div>
        <div class="rec-amt">${fmtMoney0(r.typical)}
          ${changed ? `<div class="rec-change ${up?'up':'down'}">${up?'▲':'▼'} ${Math.abs(r.changePct).toFixed(0)}%</div>` : ''}
        </div>
        <button type="button" class="icon-btn end-rec-btn" data-key="${escapeAttr(r.key)}" title="Mark as ended — stops counting it as a future commitment">${icon('x')}</button>
      </div>`;
    }).join('') + endedFooter;
  wireRecurringActions(ym);
}

function wireRecurringActions(ym){
  const el = document.getElementById('recurringPanel');
  el.querySelectorAll('.end-rec-btn').forEach(b => b.onclick = () => {
    const key = b.dataset.key;
    if (!endedRecurring.includes(key)) settingsSet('endedRecurring', [...endedRecurring, key]);
  });
  const restore = el.querySelector('#restoreRecurring');
  if (restore) restore.onclick = () => settingsSet('endedRecurring', []);
}

// ---------- Cards tab ----------

function renderCards(){
  if (!document.getElementById('cardGrid') || !adapter) return;
  if (!cardsMonthPicked) {
    const want = defaultViewMonth();
    if (want !== cardsMonth) {
      cardsMonth = want;
      const ci = document.getElementById('cardsMonth');
      if (ci) ci.value = want;
    }
  }
  const cards = effectiveCards();
  const now = new Date();
  const rows = computeCards(transactions, cards, cardsMonth, now);
  const gridEl = document.getElementById('cardGrid');
  const tilesEl = document.getElementById('cardTiles');

  if (!rows.length) {
    tilesEl.innerHTML = '';
    gridEl.innerHTML = `<div class="empty">No credit cards configured yet. Use <strong>Card Settings</strong> to add one — payment methods containing "CC" or "card" are offered automatically.</div>`;
    document.getElementById('cardPaymentList').innerHTML = '';
    return;
  }

  const totalOutstanding = rows.reduce((s,r) => s + r.outstanding, 0);
  const totalStatement = rows.reduce((s,r) => s + r.statementAmount, 0);
  const totalPaid = rows.reduce((s,r) => s + r.paidThisMonth, 0);
  const totalCycle = rows.reduce((s,r) => s + r.cycleSpend, 0);
  const unpaid = rows.filter(r => r.status === 'unpaid' || r.status === 'partial');
  tilesEl.innerHTML = `
    <div class="card"><div class="card-icon expense">${icon('card')}</div><div class="card-label">Outstanding</div><div class="card-value ${totalOutstanding>0?'negative':'positive'}">${fmtMoney0(totalOutstanding)}</div></div>
    <div class="card"><div class="card-icon rate">${icon('clock')}</div><div class="card-label">Due this month</div><div class="card-value">${fmtMoney0(totalStatement)}</div>${unpaid.length?`<div class="tile-note">${unpaid.length} card${unpaid.length>1?'s':''} not settled</div>`:''}</div>
    <div class="card"><div class="card-icon income">${icon('check')}</div><div class="card-label">Paid this month</div><div class="card-value positive">${fmtMoney0(totalPaid)}</div></div>
    <div class="card"><div class="card-icon savings">${icon('trending-down')}</div><div class="card-label">Spent this cycle</div><div class="card-value">${fmtMoney0(totalCycle)}</div></div>`;

  gridEl.innerHTML = rows.map(r => {
    const statusMap = { paid:['pace-good','Paid in full'], partial:['pace-bad','Partially paid'], unpaid:['pace-bad','Not paid'], none:['pace-ok','No statement'] };
    const [cls, label] = statusMap[r.status];
    // A live countdown only makes sense for the current month; browsing history
    // should show the cycle, not tell you a closed statement is "56 days overdue".
    let dueTxt;
    if (r.status === 'paid') dueTxt = 'Settled';
    else if (!r.isCurrentMonth) dueTxt = `${fmtMonth(cardsMonth)} cycle`;
    else if (r.statementAmount <= 0) dueTxt = 'Nothing due';
    else if (r.daysToDue < 0) dueTxt = `${Math.abs(r.daysToDue)} days overdue`;
    else if (r.daysToDue === 0) dueTxt = 'Due today';
    else dueTxt = `Due in ${r.daysToDue} days`;
    const util0 = r.utilisation != null ? Math.max(0, r.utilisation) : null;
    const util = util0 != null
      ? `<div class="method-bar-track" style="margin-top:8px;"><div class="bucket-fill ${util0>70?'red':(util0>40?'amber':'green')}" style="width:${Math.min(100,util0).toFixed(1)}%"></div></div>
         <div class="hint" style="margin-top:4px;">${util0.toFixed(0)}% of ${fmtMoney0(r.limit)} limit</div>` : '';
    return `<div class="asset-card card-card">
      <div class="asset-card-head">
        <div><div class="asset-name">${escapeHtml(r.method)}</div>
        <div class="asset-meta">${escapeHtml(dueTxt)} · due day ${r.dueDay}</div></div>
        <span class="pace-chip ${cls}">${label}</span>
      </div>
      <div class="asset-balance ${r.outstanding>0?'negative':''}">${fmtMoney0(r.outstanding)}</div>
      <div class="hint">outstanding balance</div>
      <div class="card-lines">
        <div><span class="hint">Last statement</span><strong>${fmtMoney0(r.statementAmount)}</strong></div>
        <div><span class="hint">Paid this month</span><strong>${fmtMoney0(r.paidThisMonth)}</strong></div>
        <div><span class="hint">Spent this cycle</span><strong>${fmtMoney0(r.cycleSpend)}</strong></div>
      </div>
      ${util}
      <div class="asset-actions">
        <button class="icon-btn pay-card-btn" data-method="${escapeAttr(r.method)}" data-amount="${(r.statementAmount > 0 ? Math.max(0, r.statementAmount - r.paidThisMonth) : Math.max(0, r.outstanding)).toFixed(2)}">${icon('plus')} Log payment</button>
      </div>
    </div>`;
  }).join('');
  gridEl.querySelectorAll('.pay-card-btn').forEach(b => b.onclick = () => openPaymentModal(b.dataset.method, b.dataset.amount));

  const payments = transactions.filter(t => t.type === 'cardpayment').sort((a,b) => a.date < b.date ? 1 : -1).slice(0, 12);
  document.getElementById('cardPaymentList').innerHTML = payments.length
    ? `<table><thead><tr><th>Date</th><th>Card</th><th>Amount</th><th>Note</th><th></th></tr></thead><tbody>` +
      payments.map(p => `<tr><td>${p.date}</td><td>${escapeHtml(p.method)}</td><td class="amount">${fmtMoney(p.amount)}</td><td>${escapeHtml(p.notes||'')}</td>
      <td><button class="icon-btn delete-btn" data-id="${p.id}" title="Delete">${icon('trash')}</button></td></tr>`).join('') + '</tbody></table>'
    : '<div class="empty">No card payments logged yet.</div>';
  document.getElementById('cardPaymentList').querySelectorAll('.delete-btn').forEach(b => b.onclick = () => deleteTransaction(b.dataset.id));
}

function openPaymentModal(method, amount){
  openAddModal();
  document.getElementById('fType').value = 'cardpayment';
  populateCategorySelect('cardpayment');
  populateBucketSelect(null);
  syncFormMode(null);
  document.getElementById('fMethod').value = method || '';
  if (amount) document.getElementById('fAmount').value = amount;
  document.getElementById('fDescription').value = 'Card bill payment';
  document.getElementById('modalTitle').textContent = 'Log Card Payment';
}

function openCardSettings(){
  const methods = [...new Set([...transactions.map(t => t.method).filter(Boolean), ...cardsCfg.map(c => c.method)])].sort();
  const cards = effectiveCards();
  document.getElementById('settingsBody').innerHTML = `
    <div class="hint-block">Statements run on calendar months: everything spent in a month forms the statement due the following month. Tracking starts from the month you set, so past months without logged payments don't show as fake debt.</div>
    <div id="cardCfgRows">${cards.map(c => `
      <div class="card-cfg-row">
        <div class="settings-row"><label>Card / method</label>
          <input type="text" class="cc-method" list="ccMethods" value="${escapeAttr(c.method)}"></div>
        <div class="settings-row"><label>Due day of month</label>
          <input type="number" class="cc-dueday" min="1" max="28" value="${c.dueDay || 20}"></div>
        <div class="settings-row"><label>Credit limit <span class="hint">optional</span></label>
          <input type="number" class="cc-limit" value="${c.creditLimit ?? ''}"></div>
        <div class="settings-row"><label>Track from</label>
          <input type="month" class="cc-trackfrom" value="${c.trackFrom || currentYm()}"></div>
        <div class="settings-row"><label>Opening balance</label>
          <input type="number" class="cc-opening" value="${c.openingBalance ?? 0}"></div>
        <button type="button" class="icon-btn cc-del">${icon('trash')} Remove card</button>
      </div>`).join('')}</div>
    <datalist id="ccMethods">${methods.map(m => `<option value="${escapeAttr(m)}">`).join('')}</datalist>
    <button type="button" class="icon-btn" id="cardCfgAdd">${icon('plus')} Add card</button>`;

  const wireDel = () => document.querySelectorAll('.cc-del').forEach(b => b.onclick = () => b.closest('.card-cfg-row').remove());
  wireDel();
  document.getElementById('cardCfgAdd').onclick = () => {
    document.getElementById('cardCfgRows').insertAdjacentHTML('beforeend', `
      <div class="card-cfg-row">
        <div class="settings-row"><label>Card / method</label><input type="text" class="cc-method" list="ccMethods"></div>
        <div class="settings-row"><label>Due day of month</label><input type="number" class="cc-dueday" min="1" max="28" value="20"></div>
        <div class="settings-row"><label>Credit limit <span class="hint">optional</span></label><input type="number" class="cc-limit"></div>
        <div class="settings-row"><label>Track from</label><input type="month" class="cc-trackfrom" value="${currentYm()}"></div>
        <div class="settings-row"><label>Opening balance</label><input type="number" class="cc-opening" value="0"></div>
        <button type="button" class="icon-btn cc-del">${icon('trash')} Remove card</button>
      </div>`);
    wireDel();
  };
  document.getElementById('settingsOverlay').dataset.mode = 'cards';
  document.querySelector('#settingsOverlay h3').textContent = 'Card Settings';
  document.getElementById('settingsResetBtn').classList.add('hidden');
  document.getElementById('settingsOverlay').classList.remove('hidden');
}

function saveCardSettings(){
  const cards = [...document.querySelectorAll('#cardCfgRows .card-cfg-row')].map(r => ({
    method: r.querySelector('.cc-method').value.trim(),
    dueDay: parseInt(r.querySelector('.cc-dueday').value, 10) || 20,
    creditLimit: r.querySelector('.cc-limit').value === '' ? null : parseFloat(r.querySelector('.cc-limit').value),
    trackFrom: r.querySelector('.cc-trackfrom').value || currentYm(),
    openingBalance: parseFloat(r.querySelector('.cc-opening').value) || 0,
  })).filter(c => c.method);
  settingsSet('cards', cards);
  document.getElementById('settingsOverlay').classList.add('hidden');
}

function renderBudgetTrend(){
  const cfg = budgetConfig;
  const months = monthRange(cfg.firstMonth, currentYm());
  if (!months.length) { document.getElementById('budgetTrendWrap').innerHTML = '<div class="empty">No data</div>'; return; }
  const stackOrder = cfg.buckets.filter(b => b.id !== 'savings_investment');
  const savB = bucketOf(cfg, 'savings_investment');
  const results = months.map(m => computeMonth(transactions, cfg, m));
  const totals = results.map(r => Math.max(0, r.spent) + Math.max(0, r.savingsDisplay));
  const yMax = Math.max(cfg.monthlyIncome, ...totals) * 1.1;
  const barW = 30, gap = 16, padL = 8, padB = 26, chartH = 190;
  const w = padL*2 + months.length * (barW + gap);
  const h = chartH + padB + 10;
  let svg = `<svg viewBox="0 0 ${w} ${h}" width="${Math.max(320, w)}" height="${h}" preserveAspectRatio="xMinYMid meet">`;
  const incomeY = 10 + chartH - (cfg.monthlyIncome / yMax) * chartH;
  months.forEach((m, i) => {
    const r = results[i];
    const x = padL + i * (barW + gap);
    let y = 10 + chartH;
    for (const b of stackOrder) {
      const v = Math.max(0, (r.byBucket[b.id]||{}).spent || 0);
      if (v <= 0) continue;
      const hh = (v / yMax) * chartH;
      y -= hh;
      svg += `<rect x="${x}" y="${y.toFixed(1)}" width="${barW}" height="${hh.toFixed(1)}" fill="${b.color}" rx="1.5"/>`;
    }
    const sv = Math.max(0, r.savingsDisplay);
    if (sv > 0) {
      const hh = (sv / yMax) * chartH;
      y -= hh;
      svg += `<rect x="${x}" y="${y.toFixed(1)}" width="${barW}" height="${hh.toFixed(1)}" fill="${savB.color}" opacity="0.55" rx="1.5"/>`;
    }
    svg += `<text x="${x + barW/2}" y="${10 + chartH + 14}" text-anchor="middle" class="axis-label">${fmtMonth(m)}</text>`;
  });
  svg += `<line x1="${padL}" y1="${incomeY.toFixed(1)}" x2="${w-padL}" y2="${incomeY.toFixed(1)}" stroke="var(--text-soft)" stroke-dasharray="5 4" stroke-width="1.2"/>`;
  svg += `<text x="${w-padL}" y="${(incomeY-4).toFixed(1)}" text-anchor="end" class="axis-label">${fmtMoney0(cfg.monthlyIncome)}</text>`;
  svg += `</svg>`;
  document.getElementById('budgetTrendWrap').innerHTML = svg;
  document.getElementById('budgetTrendLegend').innerHTML = [...stackOrder, savB]
    .map(b => `<span class="trend-chip"><span class="dot" style="background:${b.color}"></span>${escapeHtml(b.label)}</span>`).join('');
}

// ---------- Budget settings ----------

function openSettings(){
  const cfg = budgetConfig;
  const cats = allExpenseCategories();
  const methods = [...new Set([...transactions.map(t => t.method).filter(Boolean), ...cardMap.map(c => c.method)])].sort();
  const bucketOpts = sel => cfg.buckets.filter(b => b.id !== 'unmapped').map(b => `<option value="${b.id}" ${sel===b.id?'selected':''}>${escapeHtml(b.label)}</option>`).join('');
  const subCapRows = bid => (cfg.subCaps[bid]||[]).map((d,i) => `
    <div class="settings-row"><label>${escapeHtml(d.label)} <span class="hint">${d.floor!=null?'floor':'cap'}</span></label>
    <input type="number" class="set-subcap" data-bucket="${bid}" data-idx="${i}" value="${d.floor!=null?d.floor:d.cap}"></div>`).join('');

  document.getElementById('settingsOverlay').dataset.mode = 'budget';
  document.querySelector('#settingsOverlay h3').textContent = 'Budget Settings';
  document.getElementById('settingsResetBtn').classList.remove('hidden');
  document.getElementById('settingsBody').innerHTML = `
    <h4>Income &amp; bucket budgets (AED/month)</h4>
    <div class="settings-row"><label>Monthly income baseline</label><input type="number" id="setIncome" value="${cfg.monthlyIncome}"></div>
    ${cfg.buckets.filter(b => b.id!=='unmapped').map(b => `
      <div class="settings-row"><label><span class="dot" style="background:${b.color}"></span> ${escapeHtml(b.label)}</label>
      <div class="budget-cell"><input type="number" class="set-budget" data-bucket="${b.id}" value="${b.budget}">
      ${(b.rolling || b.computed) ? '' : `<label class="toggle-inline" title="Carry unspent budget into next month"><input type="checkbox" class="set-rollover" data-bucket="${b.id}" ${b.rollover?'checked':''}> roll over</label>`}</div></div>`).join('')}
    <div class="hint-block" id="setBudgetSum"></div>
    <h4>Recurring detection</h4>
    <div class="settings-row"><label>Months before a charge counts as recurring</label><input type="number" id="setRecMonths" min="2" max="12" value="${cfg.recurring.minMonths}"></div>
    <div class="settings-row"><label>Price-change alert threshold (%)</label><input type="number" id="setRecPct" min="1" max="100" value="${cfg.recurring.changeThresholdPct}"></div>
    <h4>Category → bucket mapping</h4>
    <div class="settings-scroll">
    ${cats.map(c => `<div class="settings-row"><label>${escapeHtml(c)}</label>
      <select class="set-map" data-cat="${escapeAttr(c)}">${bucketOpts(cfg.categoryMap[c])}<option value="" ${!cfg.categoryMap[c]?'selected':''}>— Unmapped —</option></select></div>`).join('')}
    </div>
    <h4>Sub-caps — Food</h4>${subCapRows('food')}
    <h4>Sub-caps — Lifestyle &amp; Personal</h4>${subCapRows('lifestyle_personal')}
    <h4>Card → payment method</h4>
    <div id="cardMapRows">${cardMap.map((c,i) => `
      <div class="settings-row card-map-row"><input type="text" class="cm-last4" maxlength="4" placeholder="last 4" value="${escapeAttr(c.last4)}">
      <input type="text" class="cm-method" placeholder="payment method" list="cmMethods" value="${escapeAttr(c.method)}">
      <button type="button" class="icon-btn cm-del">${icon('trash')}</button></div>`).join('')}</div>
    <datalist id="cmMethods">${methods.map(m => `<option value="${escapeAttr(m)}">`).join('')}</datalist>
    <button type="button" class="icon-btn" id="cardMapAdd">${icon('plus')} Add card</button>
    <h4>Vendor auto-categorisation rules</h4>
    <div id="vendorRuleRows">${vendorRules.map(r => `
      <div class="settings-row card-map-row"><input type="text" class="vr-pattern" placeholder="vendor contains…" value="${escapeAttr(r.pattern)}">
      <select class="vr-cat">${cats.map(c => `<option value="${escapeAttr(c)}" ${r.category===c?'selected':''}>${escapeHtml(c)}</option>`).join('')}</select>
      <button type="button" class="icon-btn vr-del">${icon('trash')}</button></div>`).join('')}</div>
    <button type="button" class="icon-btn" id="vendorRuleAdd">${icon('plus')} Add rule</button>
    <h4>Advanced</h4>
    <div class="settings-row"><label>Sinking Fund opening balance (Feb 2026)</label><input type="number" id="setSinkOpen" value="${cfg.sinkingFundOpeningBalance}"></div>
    <div class="settings-row"><label>Price proxy URL <span class="hint">{url} = target</span></label><input type="text" id="setProxy" value="${escapeAttr(cfg.priceProxy)}"></div>`;

  const updateSum = () => {
    const total = [...document.querySelectorAll('.set-budget')].reduce((s,el) => s + (parseFloat(el.value)||0), 0);
    const inc = parseFloat(document.getElementById('setIncome').value) || 0;
    const el = document.getElementById('setBudgetSum');
    el.textContent = `Buckets sum to ${fmtMoney0(total)} vs income ${fmtMoney0(inc)} (${total===inc?'exact match ✓':(total>inc?fmtMoney0(total-inc)+' over':fmtMoney0(inc-total)+' unallocated')})`;
  };
  document.querySelectorAll('.set-budget').forEach(el => el.addEventListener('input', updateSum));
  document.getElementById('setIncome').addEventListener('input', updateSum);
  updateSum();

  const wireRowDeletes = () => {
    document.querySelectorAll('.cm-del').forEach(b => b.onclick = () => b.closest('.card-map-row').remove());
    document.querySelectorAll('.vr-del').forEach(b => b.onclick = () => b.closest('.card-map-row').remove());
  };
  wireRowDeletes();
  document.getElementById('cardMapAdd').onclick = () => {
    document.getElementById('cardMapRows').insertAdjacentHTML('beforeend',
      `<div class="settings-row card-map-row"><input type="text" class="cm-last4" maxlength="4" placeholder="last 4">
       <input type="text" class="cm-method" placeholder="payment method" list="cmMethods">
       <button type="button" class="icon-btn cm-del">${icon('trash')}</button></div>`);
    wireRowDeletes();
  };
  document.getElementById('vendorRuleAdd').onclick = () => {
    document.getElementById('vendorRuleRows').insertAdjacentHTML('beforeend',
      `<div class="settings-row card-map-row"><input type="text" class="vr-pattern" placeholder="vendor contains…">
       <select class="vr-cat">${cats.map(c => `<option value="${escapeAttr(c)}">${escapeHtml(c)}</option>`).join('')}</select>
       <button type="button" class="icon-btn vr-del">${icon('trash')}</button></div>`);
    wireRowDeletes();
  };
  document.getElementById('settingsOverlay').classList.remove('hidden');
}

function saveSettings(){
  const cfg = structuredClone(budgetConfig);
  cfg.monthlyIncome = parseFloat(document.getElementById('setIncome').value) || cfg.monthlyIncome;
  document.querySelectorAll('.set-budget').forEach(el => {
    const b = cfg.buckets.find(x => x.id === el.dataset.bucket);
    if (b) b.budget = parseFloat(el.value) || 0;
  });
  document.querySelectorAll('.set-rollover').forEach(el => {
    const b = cfg.buckets.find(x => x.id === el.dataset.bucket);
    if (b) b.rollover = el.checked;
  });
  cfg.recurring = {
    minMonths: parseInt(document.getElementById('setRecMonths').value, 10) || cfg.recurring.minMonths,
    changeThresholdPct: parseFloat(document.getElementById('setRecPct').value) || cfg.recurring.changeThresholdPct,
  };
  const newMap = {};
  document.querySelectorAll('.set-map').forEach(el => { if (el.value) newMap[el.dataset.cat] = el.value; });
  cfg.categoryMap = newMap;
  document.querySelectorAll('.set-subcap').forEach(el => {
    const d = (cfg.subCaps[el.dataset.bucket]||[])[Number(el.dataset.idx)];
    if (!d) return;
    const v = parseFloat(el.value) || 0;
    if (d.floor != null) d.floor = v; else d.cap = v;
  });
  cfg.sinkingFundOpeningBalance = parseFloat(document.getElementById('setSinkOpen').value) || 0;
  cfg.priceProxy = document.getElementById('setProxy').value.trim() || cfg.priceProxy;

  const cards = [...document.querySelectorAll('#cardMapRows .card-map-row')].map(r => ({
    last4: r.querySelector('.cm-last4').value.trim(),
    method: r.querySelector('.cm-method').value.trim(),
  })).filter(c => /^\d{4}$/.test(c.last4) && c.method);
  const rules = [...document.querySelectorAll('#vendorRuleRows .card-map-row')].map(r => ({
    pattern: r.querySelector('.vr-pattern').value.trim(),
    category: r.querySelector('.vr-cat').value,
  })).filter(r => r.pattern);

  settingsSetMany([
    { id:'bucketRollover', data: cfg.buckets.filter(b => b.rollover && !b.rolling && !b.computed).map(b => b.id) },
    { id:'budgetConfig', data: {
      monthlyIncome: cfg.monthlyIncome,
      buckets: cfg.buckets.map(b => ({ id: b.id, budget: b.budget })),
      categoryMap: cfg.categoryMap,
      subCaps: cfg.subCaps,
      recurring: cfg.recurring,
      sinkingFundOpeningBalance: cfg.sinkingFundOpeningBalance,
      priceProxy: cfg.priceProxy,
    }},
    { id:'cardMap', data: cards },
    { id:'vendorRules', data: rules },
  ]);
  document.getElementById('settingsOverlay').classList.add('hidden');
}

// ---------- Data clean-up ----------

function normDesc(s){ return String(s||'').toLowerCase().replace(/[^a-z0-9]/g, ''); }
function levenshtein(a, b){
  if (Math.abs(a.length - b.length) > 2) return 99;
  const m = a.length, n = b.length;
  const dp = Array.from({length: m+1}, (_, i) => [i, ...Array(n).fill(0)]);
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++)
    for (let j = 1; j <= n; j++)
      dp[i][j] = Math.min(dp[i-1][j]+1, dp[i][j-1]+1, dp[i-1][j-1] + (a[i-1] === b[j-1] ? 0 : 1));
  return dp[m][n];
}

function computeDescGroups(){
  const byNorm = new Map();
  for (const t of transactions) {
    if (t.type === 'income') continue;
    const raw = (t.description || '').trim();
    if (!raw) continue;
    const k = normDesc(raw);
    if (!byNorm.has(k)) byNorm.set(k, new Map());
    const inner = byNorm.get(k);
    inner.set(raw, (inner.get(raw) || 0) + 1);
  }
  const keys = [...byNorm.keys()];
  const parent = new Map(keys.map(k => [k, k]));
  const find = k => { let r = k; while (parent.get(r) !== r) r = parent.get(r); parent.set(k, r); return r; };
  for (let i = 0; i < keys.length; i++)
    for (let j = i + 1; j < keys.length; j++)
      if (keys[i][0] === keys[j][0] && levenshtein(keys[i], keys[j]) <= 2)
        parent.set(find(keys[i]), find(keys[j]));
  const clusters = new Map();
  for (const k of keys) {
    const r = find(k);
    if (!clusters.has(r)) clusters.set(r, new Map());
    for (const [raw, c] of byNorm.get(k)) clusters.get(r).set(raw, (clusters.get(r).get(raw)||0) + c);
  }
  return [...clusters.values()]
    .filter(m => m.size >= 2)
    .map(m => [...m.entries()].sort((a,b) => b[1]-a[1]))
    .sort((a,b) => b.reduce((s,e)=>s+e[1],0) - a.reduce((s,e)=>s+e[1],0))
    .slice(0, 25);
}

function computeCrossCategory(){
  const map = new Map();
  for (const t of transactions) {
    if (t.type !== 'expense') continue;
    const raw = (t.description || '').trim();
    if (!raw) continue;
    const k = normDesc(raw);
    if (!map.has(k)) map.set(k, { sample: raw, cats: new Map() });
    const rec = map.get(k);
    rec.cats.set(t.category, (rec.cats.get(t.category)||0) + 1);
  }
  return [...map.values()].filter(r => r.cats.size >= 2).slice(0, 25);
}

function openCleanup(){
  const groups = computeDescGroups();
  const cross = computeCrossCategory();
  const cats = allExpenseCategories();
  const body = document.getElementById('cleanupBody');
  body.innerHTML = `
    <h4>Suspected duplicate labels</h4>
    ${groups.length ? groups.map((g, gi) => `
      <div class="cleanup-group" data-gi="${gi}">
        ${g.map(([raw, count], i) => `
          <label class="cleanup-opt"><input type="radio" name="grp${gi}" value="${escapeAttr(raw)}" ${i===0?'checked':''}>
          ${escapeHtml(raw)} <span class="hint">(${count}×)</span></label>`).join('')}
        <button type="button" class="icon-btn merge-btn" data-gi="${gi}">${icon('check')} Merge into selected</button>
      </div>`).join('') : '<div class="empty">No near-duplicate description labels found.</div>'}
    <h4>Same description, different categories</h4>
    ${cross.length ? cross.map((r, ri) => `
      <div class="cleanup-group" data-ri="${ri}">
        <div><strong>${escapeHtml(r.sample)}</strong> — ${[...r.cats.entries()].map(([c,n]) => `${escapeHtml(c)} (${n}×)`).join(', ')}</div>
        <div style="display:flex; gap:8px; margin-top:6px;">
          <select class="cross-cat-sel">${cats.map(c => `<option value="${escapeAttr(c)}" ${r.cats.has(c) && [...r.cats.entries()].sort((a,b)=>b[1]-a[1])[0][0]===c?'selected':''}>${escapeHtml(c)}</option>`).join('')}</select>
          <button type="button" class="icon-btn cross-apply-btn" data-ri="${ri}">${icon('check')} Unify</button>
        </div>
      </div>`).join('') : '<div class="empty">No cross-category descriptions found.</div>'}`;

  body.querySelectorAll('.merge-btn').forEach(btn => btn.onclick = () => {
    const gi = Number(btn.dataset.gi);
    const canonical = body.querySelector(`input[name="grp${gi}"]:checked`).value;
    const norms = new Set(groups[gi].map(([raw]) => normDesc(raw)));
    let count = 0;
    for (const t of transactions) {
      const raw = (t.description || '').trim();
      if (raw && raw !== canonical && norms.has(normDesc(raw))) { adapter.transactions.update(t.id, { description: canonical }); count++; }
    }
    btn.textContent = `Merged ${count} rows ✓`;
    btn.disabled = true;
  });
  body.querySelectorAll('.cross-apply-btn').forEach(btn => btn.onclick = () => {
    const ri = Number(btn.dataset.ri);
    const target = btn.parentElement.querySelector('.cross-cat-sel').value;
    const key = normDesc(cross[ri].sample);
    let count = 0;
    for (const t of transactions) {
      if (t.type === 'expense' && normDesc(t.description) === key && t.category !== target) { adapter.transactions.update(t.id, { category: target }); count++; }
    }
    btn.textContent = `Unified ${count} rows ✓`;
    btn.disabled = true;
  });
  document.getElementById('cleanupOverlay').classList.remove('hidden');
}

// ---------- SMS scan ----------

function openScan(){
  scanCandidates = [];
  document.getElementById('scanResults').innerHTML = '';
  document.getElementById('scanProgress').textContent = '';
  document.getElementById('scanText').value = '';
  document.getElementById('scanFiles').value = '';
  document.getElementById('scanInsertBtn').classList.add('hidden');
  document.getElementById('scanOverlay').classList.remove('hidden');
}

function showScanCandidates(raw){
  const fpExisting = new Set(transactions.map(t => t.fingerprint).filter(Boolean));
  const seen = new Set();
  const cats = allExpenseCategories();
  const methods = [...new Set([...transactions.map(t => t.method).filter(Boolean), ...cardMap.map(c => c.method)])].sort();
  scanCandidates = raw.map(c => {
    const fp = fingerprintOf(c);
    const dup = fpExisting.has(fp) || seen.has(fp);
    seen.add(fp);
    const rule = vendorRules.find(r => c.vendor && r.pattern && c.vendor.toLowerCase().includes(r.pattern.toLowerCase()));
    const card = cardMap.find(cm => cm.last4 && cm.last4 === c.last4);
    return { ...c, fp, dup, category: rule ? rule.category : 'Misc Expenses', method: card ? card.method : '' };
  });
  document.getElementById('scanResults').innerHTML = scanCandidates.length ? scanCandidates.map((c, i) => `
    <div class="scan-card ${c.dup ? 'dup' : ''}">
      <div class="scan-card-head">
        <label><input type="checkbox" class="sc-use" data-i="${i}" ${c.dup ? '' : 'checked'}> Use</label>
        ${c.dup ? `<span class="dup-badge">${icon('alert')} already recorded — skipped</span>` : ''}
        ${c.isCredit ? '<span class="badge income">refund/credit</span>' : ''}
      </div>
      <div class="scan-grid">
        <label>Date<input type="date" class="sc-date" data-i="${i}" value="${c.date || isoDate(new Date())}"></label>
        <label>Amount<input type="number" step="0.01" class="sc-amount" data-i="${i}" value="${c.amount}"></label>
        <label>Description<input type="text" class="sc-desc" data-i="${i}" value="${escapeAttr(c.vendor || '')}"></label>
        <label>Category<select class="sc-cat" data-i="${i}">${cats.map(x => `<option value="${escapeAttr(x)}" ${x===c.category?'selected':''}>${escapeHtml(x)}</option>`).join('')}</select></label>
        <label>Method<select class="sc-method" data-i="${i}"><option value="">—</option>${methods.map(m => `<option value="${escapeAttr(m)}" ${m===c.method?'selected':''}>${escapeHtml(m)}</option>`).join('')}</select></label>
        <label class="sc-remember-wrap"><input type="checkbox" class="sc-remember" data-i="${i}"> Always categorise this vendor like this</label>
      </div>
      <div class="scan-raw hint">${escapeHtml(c.raw || '')}${c.last4 ? ` · card •${c.last4}` : ''}${c.time ? ` · ${c.time}` : ''}</div>
    </div>`).join('') : '<div class="empty">No transactions recognised. Try the paste-text option, or a sharper screenshot.</div>';
  document.getElementById('scanInsertBtn').classList.toggle('hidden', scanCandidates.length === 0);
}

async function runScanFiles(files){
  const progress = document.getElementById('scanProgress');
  let allCandidates = [];
  for (let i = 0; i < files.length; i++) {
    progress.textContent = `Reading image ${i+1} of ${files.length}…`;
    try {
      const text = await ocrImage(files[i], p => { progress.textContent = `Reading image ${i+1} of ${files.length}… ${(p*100).toFixed(0)}%`; });
      allCandidates = allCandidates.concat(parseSmsText(text));
    } catch (e) {
      progress.textContent = `Image ${i+1} failed: ${e.message}`;
      return;
    }
  }
  progress.textContent = `Found ${allCandidates.length} candidate transaction(s).`;
  showScanCandidates(allCandidates);
}

function insertScanCandidates(){
  let added = 0, newRules = [...vendorRules];
  document.querySelectorAll('.sc-use').forEach(cb => {
    if (!cb.checked) return;
    const i = Number(cb.dataset.i);
    const c = scanCandidates[i];
    const get = cls => document.querySelector(`.${cls}[data-i="${i}"]`);
    const desc = get('sc-desc').value.trim();
    const category = get('sc-cat').value;
    const tx = {
      type: 'expense',
      date: get('sc-date').value,
      category,
      description: desc,
      amount: parseFloat(get('sc-amount').value) || 0,
      method: get('sc-method').value,
      notes: `SMS scan${c.time ? ' ' + c.time : ''}${c.last4 ? ' · card •' + c.last4 : ''}`,
      fingerprint: c.fp,
      source: 'scan',
      bucketOverride: null,
    };
    adapter.transactions.add(tx);
    added++;
    if (get('sc-remember').checked && desc && !newRules.some(r => r.pattern.toLowerCase() === desc.toLowerCase())) {
      newRules.push({ pattern: desc, category });
    }
  });
  if (newRules.length !== vendorRules.length) settingsSet('vendorRules', newRules);
  document.getElementById('scanOverlay').classList.add('hidden');
  if (added) alert(`Added ${added} transaction(s).`);
}

// ---------- Statement import (Excel / CSV) ----------

let stmt = null;      // { fileName, sheets, sheetIdx, headerRow, mapping, dateOrder, spendSign, method, rows, filter }

const STMT_TYPES = [['expense','Expense'], ['refund','Refund'], ['income','Income'], ['cardpayment','Card payment']];
const STMT_SOURCE_LABEL = { rule:'your rule', history:'your history', keyword:'common merchant', same:'same merchant', manual:'you' };

function importProfiles(){ return settingsGet('importProfiles') || []; }

function openStatementImport(){
  stmt = null;
  document.getElementById('stmtFile').value = '';
  document.getElementById('stmtProgress').textContent = '';
  document.getElementById('stmtMap').classList.add('hidden');
  document.getElementById('stmtReview').classList.add('hidden');
  document.getElementById('stmtInsertBtn').classList.add('hidden');
  document.getElementById('stmtOverlay').classList.remove('hidden');
}

async function loadStatementFile(file){
  const progress = document.getElementById('stmtProgress');
  progress.textContent = 'Reading file…';
  try {
    const { sheets } = await readStatementFile(file);
    stmt = { fileName: file.name, sheets, sheetIdx: 0, filter: 'all' };
    // Pick the sheet with the most rows that look like a statement.
    let bestRows = -1;
    sheets.forEach((s, i) => { if (s.rows.length > bestRows) { bestRows = s.rows.length; stmt.sheetIdx = i; } });
    setupStatementSheet();
    progress.textContent = '';
  } catch (e) {
    progress.textContent = 'Could not read this file: ' + e.message;
  }
}

// Detect header row + column mapping for the current sheet, reusing a saved
// layout when this bank's headers have been seen before.
function setupStatementSheet(){
  const rows = stmt.sheets[stmt.sheetIdx].rows;
  stmt.headerRow = detectHeaderRow(rows);
  const headers = rows[stmt.headerRow] || [];
  const saved = importProfiles().find(p => p.sig === headerSignature(headers));
  stmt.profileFound = !!saved;
  stmt.mapping = saved ? { ...saved.mapping } : guessMapping(headers);
  stmt.dateOrder = saved ? saved.dateOrder : guessDateOrder(rows.slice(stmt.headerRow + 1).map(r => r[stmt.mapping.date]));
  stmt.spendSign = saved ? saved.spendSign : (stmt.mapping.amount >= 0 ? guessSpendSign(rows, stmt.headerRow, stmt.mapping.amount) : 'negative');
  stmt.method = saved ? (saved.method || '') : '';
  renderStatementMapping();
  buildStatementRows();
}

function renderStatementMapping(){
  const rows = stmt.sheets[stmt.sheetIdx].rows;
  const headers = rows[stmt.headerRow] || [];
  const width = Math.max(...rows.slice(stmt.headerRow, stmt.headerRow + 20).map(r => r.length), headers.length);
  const colName = i => String.fromCharCode(65 + (i % 26)) + (i >= 26 ? Math.floor(i / 26) : '');
  const colOpts = sel => `<option value="-1">— none —</option>` + Array.from({ length: width }, (_, i) =>
    `<option value="${i}" ${i === sel ? 'selected' : ''}>${colName(i)}: ${escapeHtml(String(headers[i] ?? '').slice(0, 28) || '(blank)')}</option>`).join('');
  const methods = [...new Set([...transactions.map(t => t.method).filter(Boolean), ...cardMap.map(c => c.method)])].sort();
  const m = stmt.mapping;
  const singleAmount = m.amount >= 0 && !(m.debit >= 0 || m.credit >= 0);
  document.getElementById('stmtMap').innerHTML = `
    ${stmt.profileFound ? `<div class="hint-block">${icon('check')} Using the column layout you saved last time for this bank.</div>` : ''}
    <div class="stmt-map-grid">
      ${stmt.sheets.length > 1 ? `<label>Sheet<select data-k="sheetIdx">${stmt.sheets.map((s, i) => `<option value="${i}" ${i === stmt.sheetIdx ? 'selected' : ''}>${escapeHtml(s.name)}</option>`).join('')}</select></label>` : ''}
      <label>Header row<input type="number" min="1" max="${rows.length}" data-k="headerRow" value="${stmt.headerRow + 1}"></label>
      <label>Date<select data-k="date">${colOpts(m.date)}</select></label>
      <label>Description<select data-k="description">${colOpts(m.description)}</select></label>
      <label>Amount<select data-k="amount">${colOpts(m.amount)}</select></label>
      <label>Debit (money out)<select data-k="debit">${colOpts(m.debit)}</select></label>
      <label>Credit (money in)<select data-k="credit">${colOpts(m.credit)}</select></label>
      <label>Dr/Cr column<select data-k="drcr">${colOpts(m.drcr)}</select></label>
      <label>Date format<select data-k="dateOrder"><option value="dmy" ${stmt.dateOrder === 'dmy' ? 'selected' : ''}>Day first (31/12/2026)</option><option value="mdy" ${stmt.dateOrder === 'mdy' ? 'selected' : ''}>Month first (12/31/2026)</option></select></label>
      ${singleAmount && m.drcr < 0 ? `<label>Spending is shown as<select data-k="spendSign"><option value="negative" ${stmt.spendSign === 'negative' ? 'selected' : ''}>Negative amounts</option><option value="positive" ${stmt.spendSign === 'positive' ? 'selected' : ''}>Positive amounts</option></select></label>` : ''}
      <label>Paid with (account / card)<input type="text" list="stmtMethodList" data-k="method" value="${escapeAttr(stmt.method)}" placeholder="Type or pick a card / account"><datalist id="stmtMethodList">${methods.map(x => `<option value="${escapeAttr(x)}">`).join('')}</datalist></label>
    </div>`;
  document.getElementById('stmtMap').classList.remove('hidden');
}

function onStatementMappingChange(e){
  const k = e.target.dataset.k;
  if (!k || !stmt) return;
  const v = e.target.value;
  if (k === 'sheetIdx') { stmt.sheetIdx = Number(v); setupStatementSheet(); return; }
  if (k === 'headerRow') {
    const n = Math.max(1, Math.min(Number(v) || 1, stmt.sheets[stmt.sheetIdx].rows.length));
    stmt.headerRow = n - 1;
    stmt.mapping = guessMapping(stmt.sheets[stmt.sheetIdx].rows[stmt.headerRow] || []);
    renderStatementMapping();
  } else if (k === 'dateOrder' || k === 'spendSign') stmt[k] = v;
  else if (k === 'method') { stmt.method = v; return; }  // applied on insert; nothing to re-parse
  else {
    stmt.mapping[k] = Number(v);
    renderStatementMapping();
  }
  buildStatementRows();
}

// Turn the sheet into review rows: parse, de-duplicate, suggest categories.
function buildStatementRows(){
  const rows = stmt.sheets[stmt.sheetIdx].rows;
  const { candidates, skipped } = parseStatementRows(rows, stmt);
  stmt.skipped = skipped;
  const cats = allExpenseCategories();
  const history = buildHistoryIndex(transactions);
  const fpExisting = new Set(transactions.map(t => t.fingerprint).filter(Boolean));
  // Manual entries that a statement row might duplicate: matched one-to-one on
  // amount, within two days (card statements post a day or two late).
  const manualPool = transactions.filter(t => !t.fingerprint && (t.type === 'expense' || t.type === 'cardpayment' || t.type === 'income'));
  const usedManual = new Set();
  const dayDiff = (a, b) => Math.abs((new Date(a) - new Date(b)) / 86400000);
  const occ = new Map();

  stmt.rows = candidates.map(c => {
    const baseFp = statementFingerprint(c, 0);
    const n = occ.get(baseFp) || 0; occ.set(baseFp, n + 1);
    const fp = statementFingerprint(c, n);
    let type = 'expense';
    if (c.direction === 'out' && looksLikeCardPayment(c.description)) type = 'cardpayment';
    else if (c.direction === 'in') {
      if (looksLikeCardPayment(c.description)) type = 'cardpayment';
      else if (looksLikeRefund(c.description)) type = 'refund';
      else type = 'income';
    }
    const sug = suggestCategory(c.description, { vendorRules, history, categories: cats });
    const dup = fpExisting.has(fp);
    let possibleDup = null;
    if (!dup) {
      const wantType = type === 'refund' ? 'expense' : type;
      const wantAmt = type === 'refund' ? -c.amount : c.amount;
      const hit = manualPool.find(t => !usedManual.has(t.id) && t.type === wantType &&
        Math.abs(Number(t.amount) - wantAmt) < 0.01 && dayDiff(t.date, c.date) <= 2);
      if (hit) { usedManual.add(hit.id); possibleDup = hit; }
    }
    // Money in is unselected by default except refunds: salary and card
    // payments are usually already logged by hand.
    const use = !dup && !possibleDup && (type === 'expense' || type === 'refund');
    return {
      ...c, fp, type, use, dup, possibleDup,
      raw: c.description,
      key: merchantKey(c.description, 3),
      desc: tidyDescription(c.description),
      category: sug.category || '',
      source: sug.source, detail: sug.detail,
      remember: false,
    };
  });
  stmt.filter = 'all';
  renderStatementReview();
}

function stmtNeedsCategory(r){ return (r.type === 'expense' || r.type === 'refund') && !r.category; }

function renderStatementReview(){
  const rows = stmt.rows;
  const cats = allExpenseCategories();
  const count = f => rows.filter(f).length;
  const nExp = count(r => r.type === 'expense' || r.type === 'refund');
  const bySrc = s => count(r => (r.type === 'expense' || r.type === 'refund') && r.category && r.source === s);
  const nNeed = count(stmtNeedsCategory);
  const nDup = count(r => r.dup || r.possibleDup);
  const nIn = count(r => r.direction === 'in');
  const selected = rows.filter(r => r.use);
  const selTotal = selected.reduce((s, r) => s + (r.type === 'refund' ? -r.amount : r.type === 'expense' ? r.amount : 0), 0);

  document.getElementById('stmtSummary').innerHTML = rows.length ? `
    <div class="stmt-stats">
      <span><b>${rows.length}</b> rows</span>
      <span><b>${nExp - nNeed}</b> of ${nExp} spends categorised
        <span class="hint">(${bySrc('history') + bySrc('same')} from your history · ${bySrc('rule')} rules · ${bySrc('keyword')} common merchants${bySrc('manual') ? ` · ${bySrc('manual')} by you` : ''})</span></span>
      ${nNeed ? `<span class="warn"><b>${nNeed}</b> need a category</span>` : ''}
      ${nDup ? `<span class="warn"><b>${nDup}</b> already recorded / possible duplicates</span>` : ''}
      ${stmt.skipped ? `<span class="hint">${stmt.skipped} non-transaction lines skipped</span>` : ''}
    </div>
    <div class="stmt-filters">
      ${[['all', `All (${rows.length})`], ['need', `Needs category (${nNeed})`], ['dup', `Duplicates (${nDup})`], ['in', `Money in (${nIn})`]]
        .map(([k, l]) => `<button type="button" data-f="${k}" class="${stmt.filter === k ? 'active' : ''}">${l}</button>`).join('')}
    </div>` : `<div class="empty">No transactions found with this column mapping. Check the header row and the Date / Amount columns above.</div>`;

  const visible = rows.map((r, i) => [r, i]).filter(([r]) =>
    stmt.filter === 'need' ? stmtNeedsCategory(r) :
    stmt.filter === 'dup' ? (r.dup || r.possibleDup) :
    stmt.filter === 'in' ? r.direction === 'in' : true);

  document.getElementById('stmtTable').innerHTML = rows.length ? `
    <thead><tr>
      <th><input type="checkbox" id="stmtAll" title="Select all shown" ${visible.length && visible.every(([r]) => r.use) ? 'checked' : ''}></th>
      <th>Date</th><th>Description</th><th class="num">Amount</th><th>Type</th><th>Category</th><th title="Always file this merchant under this category">Always</th>
    </tr></thead>
    <tbody>${visible.map(([r, i]) => {
      const isSpend = r.type === 'expense' || r.type === 'refund';
      const flag = r.dup ? `<span class="dup-badge">${icon('alert')} already imported</span>`
        : r.possibleDup ? `<span class="dup-badge" title="${escapeAttr(r.possibleDup.description)} · ${escapeAttr(r.possibleDup.date)}">${icon('alert')} matches “${escapeHtml(r.possibleDup.description || r.possibleDup.category)}” on ${escapeHtml(r.possibleDup.date)}</span>` : '';
      return `<tr data-i="${i}" class="${r.use ? '' : 'off'} ${isSpend && !r.category ? 'need' : ''}">
        <td><input type="checkbox" class="st-use" ${r.use ? 'checked' : ''}></td>
        <td class="nowrap">${escapeHtml(r.date)}</td>
        <td><input type="text" class="st-desc" value="${escapeAttr(r.desc)}"><div class="stmt-raw hint" title="${escapeAttr(r.raw)}">${escapeHtml(r.raw)}</div>${flag}</td>
        <td class="num nowrap ${r.direction === 'in' ? 'in' : ''}">${r.direction === 'in' ? '+' : ''}${fmtMoney(r.amount)}</td>
        <td><select class="st-type">${STMT_TYPES.map(([v, l]) => `<option value="${v}" ${v === r.type ? 'selected' : ''}>${l}</option>`).join('')}</select></td>
        <td>${isSpend ? `<select class="st-cat"><option value="">— choose —</option>${cats.map(c => `<option value="${escapeAttr(c)}" ${c === r.category ? 'selected' : ''}>${escapeHtml(c)}</option>`).join('')}</select>
          ${r.category && r.source ? `<div class="stmt-src src-${r.source}" title="${escapeAttr(r.detail || '')}">${STMT_SOURCE_LABEL[r.source] || ''}</div>` : ''}` : `<span class="hint">${r.type === 'income' ? 'Income' : 'Card Payment'}</span>`}</td>
        <td>${isSpend ? `<input type="checkbox" class="st-remember" ${r.remember ? 'checked' : ''} ${r.category ? '' : 'disabled'}>` : ''}</td>
      </tr>`;
    }).join('')}</tbody>` : '';

  const btn = document.getElementById('stmtInsertBtn');
  btn.textContent = `Add ${selected.length} transaction${selected.length === 1 ? '' : 's'}` + (selTotal ? ` · ${fmtMoney(selTotal)} spend` : '');
  btn.classList.toggle('hidden', !rows.length);
  btn.disabled = !selected.length;
  document.getElementById('stmtReview').classList.remove('hidden');
}

function onStatementTableEvent(e){
  const t = e.target;
  if (t.id === 'stmtAll' && e.type === 'change') {
    const want = t.checked;
    document.querySelectorAll('#stmtTable tbody tr').forEach(tr => { stmt.rows[Number(tr.dataset.i)].use = want; });
    renderStatementReview();
    return;
  }
  const tr = t.closest('tr[data-i]');
  if (!tr) return;
  if (e.type === 'input' && !t.classList.contains('st-desc')) return;
  const r = stmt.rows[Number(tr.dataset.i)];
  if (t.classList.contains('st-use')) { r.use = t.checked; renderStatementReview(); }
  else if (t.classList.contains('st-desc')) { r.desc = t.value; }
  else if (t.classList.contains('st-remember')) { r.remember = t.checked; }
  else if (t.classList.contains('st-type')) {
    r.type = t.value;
    if (e.type === 'change') renderStatementReview();
  } else if (t.classList.contains('st-cat')) {
    r.category = t.value; r.source = 'manual'; r.detail = '';
    // Same merchant elsewhere in this file gets the same category, unless you
    // already chose one for it or a vendor rule decided it.
    if (r.key && r.category) stmt.rows.forEach(o => {
      if (o !== r && o.key === r.key && o.source !== 'manual' && o.source !== 'rule' && (o.type === 'expense' || o.type === 'refund')) {
        o.category = r.category; o.source = 'same'; o.detail = 'same merchant as a row you set';
      }
    });
    renderStatementReview();
  }
}

function insertStatementRows(){
  const chosen = stmt.rows.filter(r => r.use);
  if (!chosen.length) return;
  const missing = chosen.filter(stmtNeedsCategory);
  if (missing.length) {
    if (!confirm(`${missing.length} selected row(s) have no category. Put them in “Misc Expenses”? (Cancel to go back and choose.)`)) {
      stmt.filter = 'need'; renderStatementReview(); return;
    }
  }
  // Read the box directly: a typed value only reaches stmt.method on blur.
  const methodInput = document.querySelector('#stmtMap [data-k=method]');
  const method = (methodInput ? methodInput.value : stmt.method).trim();
  stmt.method = method;
  if (!method && !confirm('“Paid with” is empty, so these transactions will have no payment method. Add them anyway? (Cancel to fill it in.)')) {
    if (methodInput) { methodInput.focus(); methodInput.classList.add('need'); }
    return;
  }
  const notes = `Statement import · ${stmt.fileName}`;
  const txs = chosen.map(r => {
    const base = { date: r.date, description: (r.desc || '').trim() || r.raw, method, notes,
                   fingerprint: r.fp, bankDesc: r.raw, source: 'statement', bucketOverride: null };
    if (r.type === 'income') return { ...base, type: 'income', category: 'Income', amount: r.amount };
    if (r.type === 'cardpayment') return { ...base, type: 'cardpayment', category: 'Card Payment', amount: r.amount };
    const category = r.category || 'Misc Expenses';
    return { ...base, type: 'expense', category, amount: r.type === 'refund' ? -r.amount : r.amount };
  });

  // New vendor rules from "Always" ticks; pattern is the cleaned merchant name.
  const newRules = [...vendorRules];
  chosen.forEach(r => {
    if (!r.remember || !r.category) return;
    const pattern = merchantKey(r.raw, 2) || r.desc;
    if (pattern && !newRules.some(x => x.pattern.toLowerCase() === pattern.toLowerCase())) newRules.push({ pattern, category: r.category });
  });
  // Remember this bank's column layout and account for next time.
  const sig = headerSignature(stmt.sheets[stmt.sheetIdx].rows[stmt.headerRow] || []);
  const profiles = importProfiles().filter(p => p.sig !== sig);
  profiles.push({ sig, mapping: stmt.mapping, dateOrder: stmt.dateOrder, spendSign: stmt.spendSign, method });
  const writes = [{ id: 'importProfiles', data: profiles.slice(-20) }];
  if (newRules.length !== vendorRules.length) writes.push({ id: 'vendorRules', data: newRules });
  settingsSetMany(writes);

  Promise.resolve(adapter.transactions.addMany(txs)).then(() => {
    document.getElementById('stmtOverlay').classList.add('hidden');
    alert(`Added ${txs.length} transaction(s) from ${stmt.fileName}.`);
  }).catch(err => alert('Import failed: ' + err.message));
}

// ---------- Live prices ----------

async function refreshPrices(manual){
  const holdings = assets.filter(isHolding);
  const statusEl = document.getElementById('priceStatus');
  if (!holdings.length) { if (manual) statusEl.textContent = 'No holdings with tickers yet'; return; }
  if (!manual && Date.now() - lastPriceFetchAt < 10 * 60 * 1000) return;
  lastPriceFetchAt = Date.now();
  statusEl.textContent = 'Fetching prices…';
  const errs = [];
  for (const a of holdings) {
    try {
      const q = await fetchPriceAED(a.ticker, budgetConfig.priceProxy);
      adapter.assets.update(a.id, { lastPrice: q.price, lastCurrency: q.currency, lastPriceAED: q.priceAED, lastPriceAt: Date.now() });
    } catch (e) { errs.push(`${a.ticker}: ${e.message}`); }
  }
  statusEl.textContent = errs.length
    ? `Could not fetch ${errs.length} of ${holdings.length} — using last known/manual prices. (${errs[0]})`
    : `Prices updated ${new Date().toLocaleTimeString([], {hour:'2-digit', minute:'2-digit'})} · Yahoo Finance`;
}

// ---------- Wiring ----------

function wireEventListeners(){
  window.addEventListener('scroll', () => {
    document.querySelector('.topbar').classList.toggle('scrolled', window.scrollY > 8);
  }, {passive:true});

  document.querySelectorAll('#txTable th[data-sort]').forEach(th => {
    th.addEventListener('click', () => {
      const col = th.dataset.sort;
      if (sortState.col === col) sortState.dir = sortState.dir === 'asc' ? 'desc' : 'asc';
      else { sortState.col = col; sortState.dir = 'asc'; }
      currentPage = 1;
      renderTable();
    });
  });

  document.querySelectorAll('.tab-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
      document.querySelectorAll('.tab-panel').forEach(p => p.classList.remove('active'));
      btn.classList.add('active');
      document.getElementById('tab-' + btn.dataset.tab).classList.add('active');
      if (btn.dataset.tab === 'networth') refreshPrices(false);
    });
  });

  // Budget tab toolbar
  const monthInput = document.getElementById('budgetMonth');
  budgetMonth = defaultViewMonth();
  monthInput.value = budgetMonth;
  monthInput.max = currentYm();
  monthInput.addEventListener('change', () => {
    if (monthInput.value) { budgetMonthPicked = true; budgetMonth = monthInput.value; renderBudget(); }
  });
  document.getElementById('budgetAllTimeBtn').addEventListener('click', () => {
    budgetMonthPicked = true;
    budgetMonth = budgetMonth === 'all' ? (monthInput.value || defaultViewMonth()) : 'all';
    renderBudget();
  });
  document.getElementById('excludeOneOff').addEventListener('change', e => { excludeOneOff = e.target.checked; renderBudget(); });
  document.getElementById('openSettingsBtn').addEventListener('click', openSettings);
  document.getElementById('settingsCancelBtn').addEventListener('click', () => document.getElementById('settingsOverlay').classList.add('hidden'));
  document.getElementById('settingsSaveBtn').addEventListener('click', () => {
    if (document.getElementById('settingsOverlay').dataset.mode === 'cards') saveCardSettings();
    else saveSettings();
  });

  // Cards tab
  const cardsMonthInput = document.getElementById('cardsMonth');
  cardsMonth = defaultViewMonth();
  cardsMonthInput.value = cardsMonth;
  cardsMonthInput.max = currentYm();
  cardsMonthInput.addEventListener('change', () => { if (cardsMonthInput.value) { cardsMonthPicked = true; cardsMonth = cardsMonthInput.value; renderCards(); } });
  document.getElementById('openCardSettingsBtn').addEventListener('click', openCardSettings);
  document.getElementById('logPaymentBtn').addEventListener('click', () => openPaymentModal('', ''));
  document.getElementById('settingsResetBtn').addEventListener('click', () => {
    if (!confirm('Reset budgets, mapping and sub-caps to the defaults? Card map and vendor rules are kept.')) return;
    settingsSet('budgetConfig', null);
    document.getElementById('settingsOverlay').classList.add('hidden');
  });
  document.getElementById('openCleanupBtn').addEventListener('click', openCleanup);
  document.getElementById('cleanupCloseBtn').addEventListener('click', () => document.getElementById('cleanupOverlay').classList.add('hidden'));

  // Scan modal
  document.getElementById('scanBtn').addEventListener('click', openScan);
  document.getElementById('scanCancelBtn').addEventListener('click', () => document.getElementById('scanOverlay').classList.add('hidden'));
  document.getElementById('scanModeImage').addEventListener('click', () => {
    document.getElementById('scanModeImage').classList.add('active');
    document.getElementById('scanModeText').classList.remove('active');
    document.getElementById('scanImagePane').classList.remove('hidden');
    document.getElementById('scanTextPane').classList.add('hidden');
  });
  document.getElementById('scanModeText').addEventListener('click', () => {
    document.getElementById('scanModeText').classList.add('active');
    document.getElementById('scanModeImage').classList.remove('active');
    document.getElementById('scanTextPane').classList.remove('hidden');
    document.getElementById('scanImagePane').classList.add('hidden');
  });
  document.getElementById('scanFiles').addEventListener('change', e => {
    if (e.target.files.length) runScanFiles([...e.target.files]);
  });
  document.getElementById('scanParseBtn').addEventListener('click', () => {
    const cands = parseSmsText(document.getElementById('scanText').value);
    document.getElementById('scanProgress').textContent = '';
    showScanCandidates(cands);
  });
  document.getElementById('scanInsertBtn').addEventListener('click', insertScanCandidates);

  // Statement import modal
  document.getElementById('stmtBtn').addEventListener('click', openStatementImport);
  document.getElementById('stmtCancelBtn').addEventListener('click', () => document.getElementById('stmtOverlay').classList.add('hidden'));
  document.getElementById('stmtFile').addEventListener('change', e => { if (e.target.files[0]) loadStatementFile(e.target.files[0]); });
  document.getElementById('stmtMap').addEventListener('change', onStatementMappingChange);
  document.getElementById('stmtTable').addEventListener('change', onStatementTableEvent);
  document.getElementById('stmtTable').addEventListener('input', onStatementTableEvent);
  document.getElementById('stmtSummary').addEventListener('click', e => {
    const b = e.target.closest('button[data-f]');
    if (b) { stmt.filter = b.dataset.f; renderStatementReview(); }
  });
  document.getElementById('stmtInsertBtn').addEventListener('click', insertStatementRows);

  // Bulk actions
  document.getElementById('bulkApplyBucket').addEventListener('click', () => {
    const b = document.getElementById('bulkBucket').value;
    selectedIds.forEach(id => adapter.transactions.update(id, { bucketOverride: b }));
    selectedIds.clear(); updateBulkBar();
  });
  document.getElementById('bulkClearOverride').addEventListener('click', () => {
    selectedIds.forEach(id => adapter.transactions.update(id, { bucketOverride: null }));
    selectedIds.clear(); updateBulkBar();
  });
  document.getElementById('bulkApplyCategory').addEventListener('click', () => {
    const c = document.getElementById('bulkCategory').value;
    selectedIds.forEach(id => adapter.transactions.update(id, { category: c }));
    selectedIds.clear(); updateBulkBar();
  });
  document.getElementById('bulkApplyPerson').addEventListener('click', () => {
    const p = document.getElementById('bulkPerson').value;
    selectedIds.forEach(id => adapter.transactions.update(id, { person: p }));
    selectedIds.clear(); updateBulkBar();
  });
  document.getElementById('bulkToggleOneOff').addEventListener('click', () => {
    // If every selected row is already a one-off, treat the action as "unmark".
    const rows = [...selectedIds].map(id => transactions.find(t => t.id === id)).filter(Boolean);
    const allOne = rows.length > 0 && rows.every(t => t.oneOff);
    rows.forEach(t => adapter.transactions.update(t.id, { oneOff: allOne ? null : true }));
    selectedIds.clear(); updateBulkBar();
  });
  document.getElementById('bulkSelectAll').addEventListener('click', () => {
    tableTransactions().forEach(t => selectedIds.add(t.id));
    renderTable(); updateBulkBar();
  });
  document.getElementById('bulkApplyMethod').addEventListener('click', () => {
    const m = document.getElementById('bulkMethod').value.trim();
    if (!m) { document.getElementById('bulkMethod').focus(); return; }
    if (!confirm(`Set payment method to “${m}” on ${selectedIds.size} transaction(s)?`)) return;
    selectedIds.forEach(id => adapter.transactions.update(id, { method: m }));
    selectedIds.clear(); document.getElementById('bulkMethod').value = ''; renderTable(); updateBulkBar();
  });
  document.getElementById('bulkCancel').addEventListener('click', () => { selectedIds.clear(); renderTable(); updateBulkBar(); });

  document.getElementById('refreshPricesBtn').addEventListener('click', () => refreshPrices(true));

  document.getElementById('searchBox').addEventListener('input', e => { tableFilters.search = e.target.value; currentPage = 1; renderTable(); });
  document.getElementById('filterType').addEventListener('change', e => { tableFilters.type = e.target.value; currentPage = 1; renderTable(); });
  document.getElementById('filterCategory').addEventListener('change', e => { tableFilters.category = e.target.value; currentPage = 1; renderTable(); });
  document.getElementById('filterMethod').addEventListener('change', e => { tableFilters.method = e.target.value; currentPage = 1; renderTable(); });
  document.getElementById('filterPerson').addEventListener('change', e => { tableFilters.person = e.target.value; currentPage = 1; renderTable(); });
  document.getElementById('clearFilters').addEventListener('click', () => {
    tableFilters = {search:'', type:'', category:'', method:'', person:''};
    document.getElementById('searchBox').value = '';
    document.getElementById('filterType').value = '';
    document.getElementById('filterCategory').value = '';
    document.getElementById('filterMethod').value = '';
    document.getElementById('filterPerson').value = '';
    currentPage = 1; renderTable();
  });
  document.getElementById('applyRange').addEventListener('click', () => {
    const s = document.getElementById('rangeStart').value;
    const e = document.getElementById('rangeEnd').value;
    if (s && e && s <= e) {
      dateRange = {start:s, end:e};
      document.querySelectorAll('.presets button').forEach(b => b.classList.remove('active'));
      currentPage = 1; render();
    }
  });
  document.querySelectorAll('.presets button').forEach(b => b.addEventListener('click', () => applyPreset(b.dataset.preset)));
  document.getElementById('addBtn').addEventListener('click', openAddModal);
  document.getElementById('cancelBtn').addEventListener('click', closeModal);
  document.getElementById('modalOverlay').addEventListener('click', e => { if (e.target.id === 'modalOverlay') closeModal(); });
  document.getElementById('exportCsv').addEventListener('click', exportCsv);
  document.getElementById('themeToggle').addEventListener('click', toggleTheme);
  document.getElementById('exportJsonBtn').addEventListener('click', exportJsonBackup);
  document.getElementById('resetBtn').addEventListener('click', resetToImported);
  document.getElementById('importBtn').addEventListener('click', () => document.getElementById('importFile').click());
  document.getElementById('importFile').addEventListener('change', e => { if (e.target.files[0]) importJsonFile(e.target.files[0]); e.target.value=''; });
  document.getElementById('signoutBtn').addEventListener('click', () => adapter.auth.signOut());

  document.getElementById('fType').addEventListener('change', () => {
    populateCategorySelect(document.getElementById('fType').value);
    populateBucketSelect(null);
    syncFormMode(null);
  });
  document.getElementById('fCategory').addEventListener('change', () => {
    const sel = document.getElementById('fCategory');
    if (sel.value === '__new__') {
      const name = (prompt('New category name:') || '').trim();
      if (name) {
        if (!customCategories.includes(name)) { customCategories = [...customCategories, name]; settingsSet('categoryList', customCategories); }
        populateCategorySelect('expense', name);
      } else populateCategorySelect('expense');
    }
    populateBucketSelect(editingId ? transactions.find(x => x.id === editingId) : null);
  });

  document.getElementById('txForm').addEventListener('submit', e => {
    e.preventDefault();
    const bucketSel = document.getElementById('fBucket').value;
    const payload = {
      type: document.getElementById('fType').value,
      date: document.getElementById('fDate').value,
      category: document.getElementById('fCategory').value.trim(),
      description: document.getElementById('fDescription').value.trim(),
      amount: parseFloat(document.getElementById('fAmount').value) || 0,
      method: document.getElementById('fMethod').value.trim(),
      notes: document.getElementById('fNotes').value.trim(),
      bucketOverride: (bucketSel && bucketSel !== 'auto') ? bucketSel : null,
      person: document.getElementById('fPerson').value || null,
      oneOff: document.getElementById('fOneOff').checked || null,
    };
    if (payload.category === '__new__') { alert('Pick or create a category first.'); return; }
    if (editingId) adapter.transactions.update(editingId, payload);
    else adapter.transactions.add(payload);
    closeModal();
  });

  document.getElementById('addAssetBtn').addEventListener('click', openAddAssetModal);
  document.getElementById('assetCancelBtn').addEventListener('click', closeAssetModal);
  document.getElementById('assetModalOverlay').addEventListener('click', e => { if (e.target.id === 'assetModalOverlay') closeAssetModal(); });
  document.getElementById('assetForm').addEventListener('submit', e => {
    e.preventDefault();
    const numOrNull = id => { const v = parseFloat(document.getElementById(id).value); return isNaN(v) ? null : v; };
    const payload = {
      name: document.getElementById('aName').value.trim(),
      category: document.getElementById('aCategory').value,
      institution: document.getElementById('aInstitution').value.trim(),
      ticker: document.getElementById('aTicker').value.trim(),
      exchange: document.getElementById('aExchange').value.trim(),
      shares: numOrNull('aShares'),
      buyPriceAED: numOrNull('aBuyPrice'),
      buyDate: document.getElementById('aBuyDate').value || '',
      manualPriceAED: numOrNull('aManualPrice'),
    };
    if (editingAssetId) adapter.assets.update(editingAssetId, payload);
    else adapter.assets.add(payload);
    closeAssetModal();
  });

  document.getElementById('entryCancelBtn').addEventListener('click', closeEntryModal);
  document.getElementById('entryModalOverlay').addEventListener('click', e => { if (e.target.id === 'entryModalOverlay') closeEntryModal(); });
  document.getElementById('entryForm').addEventListener('submit', e => {
    e.preventDefault();
    const payload = {
      assetId: activeAssetId,
      kind: document.getElementById('eKind').value,
      date: document.getElementById('eDate').value,
      amount: parseFloat(document.getElementById('eAmount').value) || 0,
      note: document.getElementById('eNote').value.trim(),
    };
    adapter.assetEntries.add(payload);
    closeEntryModal();
  });

  document.getElementById('assetDetailCloseBtn').addEventListener('click', () => document.getElementById('assetDetailOverlay').classList.add('hidden'));
  document.getElementById('assetDetailOverlay').addEventListener('click', e => { if (e.target.id === 'assetDetailOverlay') document.getElementById('assetDetailOverlay').classList.add('hidden'); });
}

// ---------- Boot ----------

async function init(){
  loadTheme();
  adapter = await createDataAdapter();
  document.getElementById('syncBadge').textContent = adapter.mode === 'cloud' ? 'Cloud sync' : 'Local only';
  document.getElementById('syncBadge').className = 'sync-badge ' + adapter.mode;
  document.getElementById('signoutBtn').classList.toggle('hidden', adapter.mode !== 'cloud');

  document.getElementById('signinForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const email = document.getElementById('siEmail').value;
    const password = document.getElementById('siPassword').value;
    const errEl = document.getElementById('siError');
    errEl.textContent = '';
    try { await adapter.auth.signIn(email, password); }
    catch(err) { errEl.textContent = 'Sign-in failed: ' + err.message; }
  });

  adapter.auth.onAuthChange((user) => {
    if (user) {
      document.getElementById('signinScreen').classList.add('hidden');
      document.getElementById('mainApp').classList.remove('hidden');
      if (!listenersWired) { wireEventListeners(); listenersWired = true; }
      adapter.settings.subscribe(items => { applySettingsDocs(items); refreshOptionLists(); render(); renderNetWorth(); });
      adapter.transactions.subscribe(items => { transactions = items; refreshOptionLists(); render(); });
      adapter.assets.subscribe(items => { assets = items; renderNetWorth(); });
      adapter.assetEntries.subscribe(items => { assetEntries = items; renderNetWorth(); });
      applyPreset('thisMonth');
    } else {
      document.getElementById('mainApp').classList.add('hidden');
      document.getElementById('signinScreen').classList.remove('hidden');
    }
  });
}

init();

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  });
}
