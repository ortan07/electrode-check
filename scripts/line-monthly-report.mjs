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
 *   SEED_FILE                   (ไม่ใส่ก็ได้) พาธ data.js — ปกติหาเองจากที่ตั้งของสคริปต์
 *   SITE_URL                    (ไม่ใส่ก็ได้) ลิงก์ปุ่ม "เปิดเว็บดูรายละเอียด"
 */

import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const TH_MON = ['ม.ค.', 'ก.พ.', 'มี.ค.', 'เม.ย.', 'พ.ค.', 'มิ.ย.', 'ก.ค.', 'ส.ค.', 'ก.ย.', 'ต.ค.', 'พ.ย.', 'ธ.ค.'];

/* สถานะการซ่อม — ต้องตรงกับ ST ใน site/js/storage.js
   เรียงแบบ "ที่ยังค้าง" ขึ้นก่อน "ที่จบแล้ว" เพราะรายงานมีไว้ให้ตามงาน */
const STATUS = [['', 'ยังไม่ส่ง'], ['sent', 'ส่งซ่อมแล้ว'], ['delay', 'Delay'], ['fixed', 'ซ่อมเสร็จแล้ว'], ['scrap', 'ทิ้ง (ซ่อมไม่ได้)']];

/* มิติที่วัด — ใช้ชื่ออังกฤษให้ตรงกับที่ขึ้นในหน้าเว็บ (FIELDS ใน app.js) */
const DIMS = [['t', 'Thickness'], ['l', 'Length'], ['w', 'Width']];

const C = { ink: '#0F172A', mute: '#64748B', line: '#E2E8F0', ng: '#DC2626', ok: '#16A34A', head: '#1E293B' };
const BUBBLE_MAX = 9400;   // ลิมิต bubble = 10KB เผื่อไว้ · นับเป็น "ไบต์" ไม่ใช่ตัวอักษร
                           // (ภาษาไทยกิน 3 ไบต์/ตัวใน UTF-8 ถ้านับด้วย .length จะต่ำกว่าจริงเกือบ 20%)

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

/* model ของ upper/lower = label ใต้รูป Drawing เก็บอยู่ใน data.js เท่านั้น
   (storage.js pack() ตัด imgs ทิ้งก่อน push ขึ้น Supabase) จึงอ่านจากไฟล์เหมือนที่หน้าเว็บทำ */
async function loadModels() {
  const f = env('SEED_FILE') || fileURLToPath(new URL('../site/js/data.js', import.meta.url));
  try {
    const m = (await readFile(f, 'utf8')).match(/window\.SEED\s*=\s*(\{[\s\S]*\})\s*;?\s*$/);
    if (!m) { console.log('ℹ️ อ่าน data.js ไม่ได้รูปแบบที่คาดไว้ → ใช้ชื่อซีตแทน model'); return {}; }
    const out = {};
    for (const s of JSON.parse(m[1]).sheets || []) if (s.imgs) out[s.name] = s.imgs;
    return out;
  } catch (e) {
    console.log(`ℹ️ ไม่พบ ${f} → ใช้ชื่อซีตแทน model`);
    return {};
  }
}

/* "AS186-204 upper · AS186-205 lower" */
function modelText(imgs, g) {
  if (imgs) {
    if (imgs.both && imgs.both.label) return `${imgs.both.label} (upper/lower)`;
    const u = imgs.upper && imgs.upper.label, l = imgs.lower && imgs.lower.label;
    if (u && l) return `${u} upper · ${l} lower`;
    if (u || l) return u || l;
  }
  return g.model || g.sheet;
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
function summarize(data, Y, M, models = {}) {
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
    g.dims = DIMS.map(([k, label]) => {
      const hit = g.oosRows.filter(r => oos(s, r, k));
      if (!hit.length) return null;
      const under = [], over = [];                   // ระยะที่หลุด แยกฝั่งต่ำกว่า LSL / เกิน USL (รายชิ้น)
      const vals = [], specs = new Set();
      for (const r of hit) {
        const [a, b] = getLim(s, limKey(r), k);
        const lo = a !== '' && isNum(+a) ? +a : null;
        const hi = b !== '' && isNum(+b) ? +b : null;
        vals.push(r[k]);
        if (lo !== null && hi !== null) specs.add(`${lo}|${hi}`);
        if (lo !== null && r[k] < lo) under.push(lo - r[k]);
        if (hi !== null && r[k] > hi) over.push(r[k] - hi);
      }
      // สเปกต่างกันตาม upper/lower หรือ Wire Cut/New ได้ → โชว์ก็ต่อเมื่อทุกชิ้นใช้ชุดเดียวกัน
      const spec = specs.size === 1 ? [...specs][0].split('|').map(Number) : null;
      const desc = a => a.sort((x, y) => y - x);     // แย่สุดขึ้นก่อน เวลาตัดจะได้ไม่ตัดตัวสำคัญทิ้ง
      return { label, n: hit.length, spec, min: Math.min(...vals), max: Math.max(...vals), under: desc(under), over: desc(over) };
    }).filter(Boolean);
    g.pcs = [...g.rows].sort((a, b) => (+a.p || 0) - (+b.p || 0)).map(r => `${r.p}${r.g === 'up' ? '↑' : '↓'}`);
    g.days = [...new Set(g.rows.map(r => { const p = dmy(r.d); return p ? `${p.d}/${p.m}` : null; }).filter(Boolean))];
    g.modelText = modelText(models[g.sheet], g);
    const raw = g.line || g.model || g.sheet;                                  // ชื่อซีตบางอันยาวมาก ตัดให้พอดีหัวการ์ด
    g.label = raw.length > 22 ? `${raw.slice(0, 21)}…` : raw;
  }

  const list = [...groups.values()];
  for (const g of list) g.status = tallyStatus(g.rows);           // แยกตาม model/ไลน์
  return { groups: list, total, ng, status: tallyStatus(list.flatMap(g => g.rows)) };
}

/* นับสถานะการซ่อม — ใช้ได้ทั้งกับ NG ทั้งเดือน และกับ NG ของไลน์เดียว */
function tallyStatus(rows) {
  return STATUS.map(([code, label]) => {
    const hit = rows.filter(r => (r.st || '') === code);
    const why = code === 'delay'
      ? [...new Set(hit.map(r => String(r.rm || '').trim()).filter(Boolean))]     // เหตุผล Delay ดึงจาก Remark
      : [];
    return { label, n: hit.length, why };
  }).filter(x => x.n > 0);
}

/* ---------- ชิ้นส่วน Flex ----------
   การ์ดเดียว เอาแค่ยอดต่อไลน์: ตรวจ / OK / NG
   รายละเอียด (มิติที่หลุด, ค่าที่วัดได้, สถานะรายชิ้น) ยังคำนวณไว้ครบใน summarize()
   แต่ไม่เอามาใส่ข้อความ ให้กดปุ่มเข้าเว็บดูแทน */
const SITE = env('SITE_URL') || 'https://ortan07.github.io/electrode-check/site/';
const txt = (text, o = {}) => ({ type: 'text', text: String(text), wrap: true, ...o });
const sep = (margin = 'lg') => ({ type: 'separator', margin, color: C.line });
const size = b => Buffer.byteLength(JSON.stringify(b), 'utf8');

/* แถวตาราง: ชื่อไลน์ซ้าย ตัวเลขชิดขวา 3 ช่อง */
const row = (name, a, b2, c, o = {}) => ({
  type: 'box', layout: 'horizontal', margin: o.margin || 'md', contents: [
    txt(name, { flex: 5, size: o.size || 'sm', color: o.nameColor || C.ink, weight: o.weight || 'regular' }),
    txt(String(a), { flex: 2, size: o.size || 'sm', color: o.mute || C.mute, align: 'end', wrap: false }),
    txt(String(b2), { flex: 2, size: o.size || 'sm', color: o.mute || C.mute, align: 'end', wrap: false }),
    txt(String(c), { flex: 2, size: o.size || 'sm', color: o.ngColor || C.ng, align: 'end', weight: 'bold', wrap: false }),
  ],
});

function buildMessages(sum, Y, M) {
  const { groups, total, ng, status = [] } = sum;
  const header = {
    type: 'box', layout: 'vertical', backgroundColor: C.head, paddingAll: '16px', contents: [
      txt('📋 สรุปหัวเชื่อม (Electrode) NG', { color: '#FFFFFF', size: 'lg', weight: 'bold' }),
      txt(`ประจำเดือน ${TH_MON[M - 1]} ${Y}`, { color: '#94A3B8', size: 'sm', margin: 'xs' }),
    ],
  };

  const body = [];
  if (!total) {
    body.push(txt('เดือนนี้ยังไม่มีการบันทึกข้อมูลตรวจวัด', { size: 'sm', color: C.mute, align: 'center' }));
  } else {
    const ok = total - ng;
    const stat = (label, value, color) => ({
      type: 'box', layout: 'vertical', flex: 1, contents: [
        txt(label, { size: 'xs', color: C.mute, align: 'center', wrap: false }),
        txt(value, { size: 'xl', weight: 'bold', color, align: 'center', wrap: false }),
      ],
    });
    body.push({ type: 'box', layout: 'horizontal', contents: [
      stat('ตรวจทั้งหมด', `${total}`, C.ink),
      stat('OK', `${ok}`, C.ok),
      stat('NG', `${ng}`, ng ? C.ng : C.ok),
    ] });
    body.push(txt(`คิดเป็น NG ${((ng / total) * 100).toFixed(1)}%`, { size: 'xs', color: C.mute, align: 'center', margin: 'sm' }));

    body.push(sep('xl'));
    body.push(row('Line', 'ตรวจ', 'OK', 'NG', { margin: 'lg', size: 'xs', nameColor: C.mute, ngColor: C.mute }));
    for (const g of [...groups].sort((a, b) => b.rows.length - a.rows.length)) {
      const n = g.rows.length;
      body.push(row(g.label, g.total, g.total - n, n, { ngColor: n ? C.ng : C.ok }));
    }

    if (status.length) {                                    // บรรทัดเดียว: จบแล้วเท่าไหร่ ค้างเท่าไหร่
      const done = status.filter(x => /ซ่อมเสร็จ|ทิ้ง/.test(x.label)).reduce((a, x) => a + x.n, 0);
      body.push(sep('xl'));
      body.push(txt(`ซ่อม: จบแล้ว ${done} · ค้างอยู่ ${ng - done} ชิ้น`, { size: 'sm', color: C.ink, margin: 'lg' }));
    }
  }

  const footer = {
    type: 'box', layout: 'vertical', paddingAll: '12px', contents: [{
      type: 'button', style: 'primary', height: 'sm', color: C.head,
      action: { type: 'uri', label: 'เปิดเว็บดูรายละเอียด', uri: SITE },
    }],
  };

  const bubble = { type: 'bubble', size: 'mega', header,
    body: { type: 'box', layout: 'vertical', paddingAll: '16px', contents: body }, footer };
  return [{ type: 'flex', altText: altText(sum, Y, M), contents: bubble }];
}

/* ข้อความสำรอง โชว์ในหน้ารายการแชทและบนอุปกรณ์ที่แสดง Flex ไม่ได้ */
function altText({ total, ng }, Y, M) {
  if (!total) return `สรุปหัวเชื่อม NG ${TH_MON[M - 1]} ${Y} — เดือนนี้ยังไม่มีข้อมูล`;
  return `สรุปหัวเชื่อม NG ${TH_MON[M - 1]} ${Y} — ตรวจ ${total} ชิ้น OK ${total - ng} NG ${ng} (${((ng / total) * 100).toFixed(1)}%)`.slice(0, 395);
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

async function send(messages) {
  const token = need('LINE_CHANNEL_ACCESS_TOKEN');
  await logQuota(token);
  const [url, body] = MODE === 'broadcast'
    ? ['https://api.line.me/v2/bot/message/broadcast', { messages }]
    : ['https://api.line.me/v2/bot/message/push', { to: need('LINE_TO'), messages }];
  const res = await fetch(url, { method: 'POST', headers: lineHd(token), body: JSON.stringify(body) });
  if (!res.ok) die(`ส่ง LINE ไม่สำเร็จ (HTTP ${res.status}) ${(await res.text()).slice(0, 300)}`);
}

/* ---------- main ---------- */
const { y: Y, m: M } = targetMonth();
const [data, models] = await Promise.all([loadData(), loadModels()]);
const sum = summarize(data, Y, M, models);
const messages = buildMessages(sum, Y, M);
const target = MODE === 'broadcast' ? 'ทุกคนที่แอดบอท (broadcast)' : 'เจาะคนเดียว (push)';

console.log(`--- เดือน ${M}/${Y} · ปลายทาง: ${target} · ${messages.length} การ์ด (นับเป็น 1 ข้อความต่อคน) ---`);
messages.forEach((m, i) => console.log(`   การ์ดที่ ${i + 1}: ${size(m.contents)} ไบต์`));
console.log(`altText: ${messages[0].altText}`);
if (DRY) {
  console.log('--- Flex JSON (เอาไปวางดูหน้าตาได้ที่ Flex Message Simulator) ---');
  console.log(JSON.stringify(messages.map(m => m.contents), null, 1));
  console.log('DRY_RUN=1 → ไม่ส่งเข้า LINE');
  process.exit(0);
}
await send(messages);
console.log(`ส่งเข้า LINE แล้ว ✓ (${target})`);
