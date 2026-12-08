#!/usr/bin/env node
/* สรุปหัวเชื่อม (Electrode) NG ประจำเดือน → ส่งเข้า LINE เป็น Flex Message
 *
 * อ่านข้อมูลจาก Supabase ตาราง electrode_state (id=1, คอลัมน์ data เป็น jsonb)
 * สรุป NG แยกตาม Line / Model พร้อมบอกว่าหลุดสเปกที่มิติไหน (กว้าง/ยาว/หนา)
 *
 * environment variables
 *   SUPABASE_URL                (ต้องมี)  เช่น https://xxxx.supabase.co
 *   SUPABASE_KEY                (ต้องมี)  publishable / anon key
 *   LINE_CHANNEL_ACCESS_TOKEN   (ต้องมี)  Channel access token ของ Messaging API
 *   LINE_MODE                   (ไม่ใส่ก็ได้) broadcast (ค่าเริ่มต้น) = ส่งทุกคนที่แอดบอท
 *                                            push = ส่งเจาะคนเดียว ต้องมี LINE_TO (ใช้ตอนเทส)
 *   LINE_TO                     (เฉพาะ push) userId ปลายทาง (ขึ้นต้นด้วย U)
 *   REPORT_MONTH                (ไม่ใส่ก็ได้) YYYY-MM — ไม่ใส่ = เดือนก่อนหน้า
 *   DRY_RUN=1                   (ไม่ใส่ก็ได้) พิมพ์ JSON ออกจอ ไม่ส่งเข้า LINE
 *   DATA_FILE                   (ไม่ใส่ก็ได้) อ่าน data จากไฟล์ JSON แทน Supabase (ใช้ตอนเทส)
 */

import { readFile } from 'node:fs/promises';

const TH_MON = ['มกราคม', 'กุมภาพันธ์', 'มีนาคม', 'เมษายน', 'พฤษภาคม', 'มิถุนายน',
                'กรกฎาคม', 'สิงหาคม', 'กันยายน', 'ตุลาคม', 'พฤศจิกายน', 'ธันวาคม'];

/* มิติที่วัด — ชื่อไทยไว้โชว์ในข้อความ ตรงกับ FIELDS ใน app.js */
const DIMS = [['w', 'ความกว้าง'], ['l', 'ความยาว'], ['t', 'ความหนา']];

const C = { ink: '#0F172A', mute: '#64748B', line: '#E2E8F0', ng: '#DC2626', ok: '#16A34A', head: '#1E293B' };
const CAROUSEL_MAX = 12;   // carousel ใส่ได้มากสุด 12 bubble

const env = k => { const v = process.env[k]; return v === undefined || v === null || v === '' ? '' : v; };
const die = m => { console.error(`::error::${m}`); process.exit(1); };
const need = k => env(k) || die(`ขาด environment variable ${k}`);

const DRY = env('DRY_RUN') === '1';
const DATA_FILE = env('DATA_FILE');
const MODE = (env('LINE_MODE') || 'broadcast').toLowerCase();
if (!['broadcast', 'push'].includes(MODE)) die(`LINE_MODE ต้องเป็น broadcast หรือ push (ได้มา "${MODE}")`);
if (!DRY && MODE === 'push' && !env('LINE_TO')) die('LINE_MODE=push ต้องมี LINE_TO ด้วย');

/* ---------- ตรรกะเดียวกับในหน้าเว็บ (app.js / charts.js) ---------- */
const noLine = s => /AS186|AS187/.test(s.name || '');
const lineOf = s => (s.lineOv || '').trim() || ((s.name || '').match(/AS\d+/) || [s.name])[0];
const isNG = r => r.ok === 'NG' || r.res === 'NG';
const isNum = v => typeof v === 'number' && isFinite(v);
const rty = r => (r.ty === 'new' ? 'new' : 'wc');
const limKey = r => (rty(r) === 'new' ? `${r.g}_new` : r.g);                    // คีย์เก็บ LSL/USL
const getLim = (s, g, k) => { const l = s.lim && s.lim[g] && s.lim[g][k]; return l ? [l[0] ?? '', l[1] ?? ''] : ['', '']; };

/* ค่าหลุดสเปกไหม — ยกมาจาก oos() ใน app.js ให้ผลตรงกับที่หน้าเว็บไฮไลต์สีแดง */
const oos = (s, r, k) => {
  const v = r[k];
  if (!isNum(v)) return false;
  const [a, b] = getLim(s, limKey(r), k), E = 1e-9;
  return (a !== '' && isNum(+a) && v < +a - E) || (b !== '' && isNum(+b) && v > +b + E);
};

/* "22/10/2026" → {d,m,y} ; เผื่อปี พ.ศ. ที่หลุดมาจาก Excel */
const dmy = v => {
  const m = String(v || '').match(/^\s*(\d{1,2})\/(\d{1,2})\/(\d{4})\s*$/);
  if (!m) return null;
  let y = +m[3];
  if (y > 2400) y -= 543;
  return { d: +m[1], m: +m[2], y };
};

function targetMonth() {
  const raw = env('REPORT_MONTH');
  if (raw) {
    const m = raw.match(/^(\d{4})-(\d{1,2})$/);
    if (!m || +m[2] < 1 || +m[2] > 12) die(`REPORT_MONTH ต้องเป็นรูปแบบ YYYY-MM (ได้มา "${raw}")`);
    return { y: +m[1], m: +m[2] };
  }
  const now = new Date(Date.now() + 7 * 3600e3);                 // เวลาไทย
  let y = now.getUTCFullYear(), m = now.getUTCMonth() + 1 - 1;   // เดือนก่อนหน้า
  if (m === 0) { m = 12; y -= 1; }
  return { y, m };
}

async function loadData() {
  if (DATA_FILE) return JSON.parse(await readFile(DATA_FILE, 'utf8'));
  const url = need('SUPABASE_URL').replace(/\/+$/, '');
  const key = need('SUPABASE_KEY');
  const res = await fetch(`${url}/rest/v1/electrode_state?id=eq.1&select=data`, {
    headers: { apikey: key, Authorization: `Bearer ${key}` },
  });
  if (!res.ok) die(`อ่าน Supabase ไม่ได้ (HTTP ${res.status}) ${(await res.text()).slice(0, 300)}`);
  const rows = await res.json();
  if (!rows.length || !rows[0].data) die('ไม่พบแถว id=1 ในตาราง electrode_state หรือคอลัมน์ data ว่าง');
  return rows[0].data;
}

/* ---------- สรุป ---------- */
function summarize(data, Y, M) {
  const groups = new Map();
  let total = 0, ng = 0;

  for (const s of (data && data.sheets) || []) {
    const fallbackLine = noLine(s) ? '' : (lineOf(s) || '');
    for (const r of s.rows || []) {
      const p = dmy(r.d);
      if (!p || p.y !== Y || p.m !== M) continue;
      const ln = (r.line != null && String(r.line).trim()) || fallbackLine;
      const k = `${ln}\u0000${s.name}`;
      let g = groups.get(k);
      if (!g) groups.set(k, g = { line: ln, sheet: s.name || '-', model: String(s.model || '').trim(), total: 0, rows: [], sheetRef: s });
      g.total++; total++;
      if (isNG(r)) { g.rows.push(r); ng++; }
    }
  }

  /* แจกแจงต่อกลุ่ม: หลุดสเปกกี่ชิ้น มิติไหนบ้าง / ตำหนิภายนอกกี่ชิ้น / up-low */
  for (const g of groups.values()) {
    const s = g.sheetRef;
    g.up = g.rows.filter(r => r.g === 'up').length;
    g.low = g.rows.filter(r => r.g === 'low').length;
    g.app = g.rows.filter(r => r.ok === 'NG').length;
    g.oosRows = g.rows.filter(r => r.res === 'NG');
    g.dims = DIMS
      .map(([k, label]) => [label, g.oosRows.filter(r => oos(s, r, k)).length])
      .filter(([, n]) => n > 0);
    g.pcs = [...g.rows].sort((a, b) => (+a.p || 0) - (+b.p || 0)).map(r => `${r.p}${r.g === 'up' ? '↑' : '↓'}`);
    g.days = [...new Set(g.rows.map(r => { const p = dmy(r.d); return p ? `${p.d}/${p.m}` : null; }).filter(Boolean))];
    const raw = g.line || g.model || g.sheet;                                  // ชื่อซีตบางอันยาวมาก ตัดให้พอดีหัวการ์ด
    g.label = raw.length > 22 ? `${raw.slice(0, 21)}…` : raw;
  }

  return { groups: [...groups.values()], total, ng };
}

/* ---------- ชิ้นส่วน Flex ---------- */
const txt = (text, o = {}) => ({ type: 'text', text: String(text), wrap: true, ...o });
const kv = (label, value, color) => ({
  type: 'box', layout: 'horizontal', contents: [
    txt(label, { size: 'sm', color: C.mute, flex: 4, wrap: false }),
    txt(value, { size: 'sm', color: color || C.ink, flex: 6, weight: color ? 'bold' : 'regular' }),
  ],
});
const sep = (margin = 'lg') => ({ type: 'separator', margin, color: C.line });
const head = (title, sub) => ({
  type: 'box', layout: 'vertical', backgroundColor: C.head, paddingAll: '16px', contents: [
    txt(title, { color: '#FFFFFF', size: 'lg', weight: 'bold' }),
    txt(sub, { color: '#94A3B8', size: 'sm', margin: 'xs' }),
  ],
});
const foot = t => ({ type: 'box', layout: 'vertical', paddingAll: '12px',
  contents: [txt(t, { size: 'xxs', color: C.mute })] });
const bubble = (header, bodyContents, footer) => ({
  type: 'bubble', size: 'mega', header,
  body: { type: 'box', layout: 'vertical', paddingAll: '16px', contents: bodyContents },
  ...(footer ? { footer } : {}),
});

/* การ์ดที่ 1 — สรุปภาพรวม */
function summaryBubble({ groups, total, ng }, Y, M) {
  const header = head('สรุปหัวเชื่อม NG', `ประจำเดือน ${TH_MON[M - 1]} ${Y}`);
  if (!total) return bubble(header, [txt('เดือนนี้ยังไม่มีการบันทึกข้อมูลตรวจวัด', { size: 'sm', color: C.mute, align: 'center' })]);

  const bad = groups.filter(g => g.rows.length).sort((a, b) => b.rows.length - a.rows.length);
  const clean = groups.filter(g => !g.rows.length).sort((a, b) => a.label.localeCompare(b.label));
  const pct = ((ng / total) * 100).toFixed(1);

  const stat = (label, value, color) => ({
    type: 'box', layout: 'vertical', flex: 1, contents: [
      txt(label, { size: 'xs', color: C.mute, align: 'center', wrap: false }),
      txt(value, { size: 'xl', weight: 'bold', color, align: 'center', wrap: false }),
    ],
  });

  const body = [
    { type: 'box', layout: 'horizontal', contents: [
      stat('ตรวจทั้งหมด', `${total}`, C.ink),
      stat('พบ NG', `${ng}`, ng ? C.ng : C.ok),
      stat('คิดเป็น', `${pct}%`, ng ? C.ng : C.ok),
    ] },
    sep('xl'),
  ];

  if (!bad.length) {
    body.push(txt('✅ เดือนนี้ไม่พบหัวเชื่อม NG เลย', { margin: 'xl', size: 'md', weight: 'bold', color: C.ok, align: 'center' }));
  } else {
    body.push(txt('NG อยู่ที่ไหนบ้าง', { margin: 'lg', size: 'xs', color: C.mute }));
    body.push({ type: 'box', layout: 'vertical', margin: 'sm', spacing: 'sm',
      contents: bad.map(g => kv(g.label, `${g.rows.length} ชิ้น`, C.ng)) });
    body.push(txt('← ปัดไปทางซ้ายเพื่อดูรายละเอียดแต่ละไลน์', { margin: 'lg', size: 'xs', color: C.mute, align: 'center' }));
  }
  if (clean.length) {
    body.push(sep('lg'));
    body.push(txt(`✅ ไม่พบ NG: ${clean.map(g => g.label).join(', ')}`, { margin: 'md', size: 'xs', color: C.ok }));
  }
  return bubble(header, body, foot('ส่งอัตโนมัติจาก Electrode Change Check Sheet'));
}

/* การ์ดถัดไป — รายละเอียดทีละไลน์ */
function detailBubble(g, Y, M) {
  const header = head(g.label, `${TH_MON[M - 1]} ${Y} · Model ${g.model || g.sheet}`);
  const body = [
    { type: 'box', layout: 'baseline', contents: [
      txt(`${g.rows.length}`, { size: '3xl', weight: 'bold', color: C.ng, flex: 0, wrap: false }),
      txt(`ชิ้น NG  จากที่ตรวจ ${g.total} ชิ้น`, { size: 'sm', color: C.mute, margin: 'md' }),
    ] },
    sep('lg'),
    txt('NG เพราะอะไร', { margin: 'lg', size: 'xs', color: C.mute }),
    { type: 'box', layout: 'vertical', margin: 'sm', spacing: 'xs', contents: [
      ...(g.oosRows.length ? [kv('หลุดสเปก', `${g.oosRows.length} ชิ้น`, C.ng)] : []),
      ...g.dims.map(([d, n]) => kv(`   • ${d}`, `${n} ชิ้น`)),
      ...(g.oosRows.length && !g.dims.length ? [kv('   • มิติ', 'ยังไม่ได้กรอก LSL/USL')] : []),
      ...(g.app ? [kv('ตำหนิภายนอก', `${g.app} ชิ้น`, C.ng)] : []),
    ] },
    sep('lg'),
    txt('อยู่ตรงไหน', { margin: 'lg', size: 'xs', color: C.mute }),
    { type: 'box', layout: 'vertical', margin: 'sm', spacing: 'xs', contents: [
      kv('ตำแหน่ง', `บน ${g.up} ชิ้น · ล่าง ${g.low} ชิ้น`),
      kv('ชิ้นที่', g.pcs.slice(0, 12).join(', ') + (g.pcs.length > 12 ? ` …อีก ${g.pcs.length - 12}` : '')),
      kv('วันที่พบ', g.days.slice(0, 8).join(', ') + (g.days.length > 8 ? ' …' : '')),
    ] },
  ];
  return bubble(header, body, foot('↑ = หัวบน (up) · ↓ = หัวล่าง (low)'));
}

/* ข้อความสำรอง โชว์ในหน้ารายการแชทและบนอุปกรณ์ที่แสดง Flex ไม่ได้ */
function altText({ groups, total, ng }, Y, M) {
  if (!total) return `สรุปหัวเชื่อม NG ${TH_MON[M - 1]} ${Y} — เดือนนี้ยังไม่มีข้อมูล`;
  const bad = groups.filter(g => g.rows.length).sort((a, b) => b.rows.length - a.rows.length);
  const h = `สรุปหัวเชื่อม NG ${TH_MON[M - 1]} ${Y} — ตรวจ ${total} ชิ้น พบ NG ${ng} ชิ้น`;
  if (!bad.length) return `${h} (ไม่พบ NG)`;
  return `${h} · ${bad.map(g => `${g.label} ${g.rows.length}`).join(', ')}`.slice(0, 395);
}

function buildMessage(sum, Y, M) {
  const bad = sum.groups.filter(g => g.rows.length).sort((a, b) => b.rows.length - a.rows.length);
  const bubbles = [summaryBubble(sum, Y, M), ...bad.slice(0, CAROUSEL_MAX - 1).map(g => detailBubble(g, Y, M))];
  const contents = bubbles.length > 1 ? { type: 'carousel', contents: bubbles } : bubbles[0];
  return { type: 'flex', altText: altText(sum, Y, M), contents };
}

/* ---------- ส่งเข้า LINE ---------- */
const lineHd = token => ({ 'Content-Type': 'application/json', Authorization: `Bearer ${token}` });

/* broadcast จะล้มทั้งยวงถ้าโควตาเหลือน้อยกว่าจำนวนคนที่แอดบอท ดึงมา log ไว้ เวลาพังจะรู้สาเหตุทันที */
async function logQuota(token) {
  try {
    const [q, c] = await Promise.all(
      ['quota', 'quota/consumption'].map(e =>
        fetch(`https://api.line.me/v2/bot/message/${e}`, { headers: lineHd(token) }).then(r => (r.ok ? r.json() : null)))
    );
    if (!q) return;
    if (q.type === 'none') { console.log('โควตา: ไม่จำกัด'); return; }
    const used = c ? c.totalUsage : null;
    const left = q.value != null && used != null ? q.value - used : null;
    console.log(`โควตาเดือนนี้: ${used ?? '?'} / ${q.value ?? '?'} ข้อความ${left != null ? ` (เหลือ ${left})` : ''}`);
    if (left === 0) die('โควตาเดือนนี้หมดแล้ว ส่งไม่ได้ (รอรีเซ็ตวันที่ 1 เดือนหน้า หรืออัปแผน)');
  } catch { /* เช็คโควตาไม่ได้ ก็ส่งต่อไป ไม่ต้องล้มงานเพราะเรื่องนี้ */ }
}

async function send(message) {
  const token = need('LINE_CHANNEL_ACCESS_TOKEN');
  await logQuota(token);
  const messages = [message];
  const [url, body] = MODE === 'broadcast'
    ? ['https://api.line.me/v2/bot/message/broadcast', { messages }]
    : ['https://api.line.me/v2/bot/message/push', { to: need('LINE_TO'), messages }];
  const res = await fetch(url, { method: 'POST', headers: lineHd(token), body: JSON.stringify(body) });
  if (!res.ok) die(`ส่ง LINE ไม่สำเร็จ (HTTP ${res.status}) ${(await res.text()).slice(0, 300)}`);
}

/* ---------- main ---------- */
const { y: Y, m: M } = targetMonth();
const sum = summarize(await loadData(), Y, M);
const message = buildMessage(sum, Y, M);
const target = MODE === 'broadcast' ? 'ทุกคนที่แอดบอท (broadcast)' : 'เจาะคนเดียว (push)';

const nCards = message.contents.type === 'carousel' ? message.contents.contents.length : 1;
console.log(`--- เดือน ${M}/${Y} · ปลายทาง: ${target} · ${nCards} การ์ด · JSON ${JSON.stringify(message.contents).length} ไบต์ ---`);
console.log(`altText: ${message.altText}`);
if (DRY) {
  console.log('--- Flex JSON (เอาไปวางดูหน้าตาได้ที่ Flex Message Simulator) ---');
  console.log(JSON.stringify(message.contents, null, 1));
  console.log('DRY_RUN=1 → ไม่ส่งเข้า LINE');
  process.exit(0);
}
await send(message);
console.log(`ส่งเข้า LINE แล้ว ✓ (${target})`);
