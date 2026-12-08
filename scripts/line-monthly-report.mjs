#!/usr/bin/env node
/* สรุปหัวเชื่อม (Electrode) NG ประจำเดือน → ส่งเข้า LINE ด้วย Messaging API (push)
 *
 * อ่านข้อมูลจาก Supabase ตาราง electrode_state (id=1, คอลัมน์ data เป็น jsonb)
 * แล้วสรุปจำนวน NG แยกตาม Line / Model ส่งเป็นข้อความเดียว
 *
 * environment variables
 *   SUPABASE_URL                (ต้องมี)  เช่น https://xxxx.supabase.co
 *   SUPABASE_KEY                (ต้องมี)  publishable / anon key
 *   LINE_CHANNEL_ACCESS_TOKEN   (ต้องมี)  Channel access token ของ Messaging API
 *   LINE_MODE                   (ไม่ใส่ก็ได้) broadcast (ค่าเริ่มต้น) = ส่งทุกคนที่แอดบอท
 *                                            push = ส่งเจาะคนเดียว ต้องมี LINE_TO (ใช้ตอนเทส)
 *   LINE_TO                     (เฉพาะ push) userId ปลายทาง (ขึ้นต้นด้วย U)
 *   REPORT_MONTH                (ไม่ใส่ก็ได้) YYYY-MM — ไม่ใส่ = เดือนก่อนหน้า
 *   DRY_RUN=1                   (ไม่ใส่ก็ได้) พิมพ์ข้อความออกจอ ไม่ส่งเข้า LINE
 *   DATA_FILE                   (ไม่ใส่ก็ได้) อ่าน data จากไฟล์ JSON แทน Supabase (ใช้ตอนเทส)
 */

import { readFile } from 'node:fs/promises';

const TH_MON = ['ม.ค.', 'ก.พ.', 'มี.ค.', 'เม.ย.', 'พ.ค.', 'มิ.ย.', 'ก.ค.', 'ส.ค.', 'ก.ย.', 'ต.ค.', 'พ.ย.', 'ธ.ค.'];
const LINE_MAX = 4800;   // LINE จำกัดข้อความละ 5000 ตัวอักษร เผื่อไว้หน่อย

const env = k => { const v = process.env[k]; return v === undefined || v === null || v === '' ? '' : v; };
const die = m => { console.error(`::error::${m}`); process.exit(1); };
const need = k => env(k) || die(`ขาด environment variable ${k}`);

const DRY = env('DRY_RUN') === '1';
const DATA_FILE = env('DATA_FILE');
const MODE = (env('LINE_MODE') || 'broadcast').toLowerCase();
if (!['broadcast', 'push'].includes(MODE)) die(`LINE_MODE ต้องเป็น broadcast หรือ push (ได้มา "${MODE}")`);
if (!DRY && MODE === 'push' && !env('LINE_TO')) die('LINE_MODE=push ต้องมี LINE_TO ด้วย');

/* ---------- ตรรกะเดียวกับในหน้าเว็บ (app.js / charts.js) ---------- */
const noLine = s => /AS186|AS187/.test(s.name || '');                                            // ซีต AS186/AS187 ไม่มี Line
const lineOf = s => (s.lineOv || '').trim() || ((s.name || '').match(/AS\d+/) || [s.name])[0];    // Line = เลข AS จากชื่อซีต
const isNG = r => r.ok === 'NG' || r.res === 'NG';                                               // Appearance NG หรือ Result NG

/* "22/10/2026" → {d,m,y} ; เผื่อปี พ.ศ. ที่หลุดมาจาก Excel */
const dmy = v => {
  const m = String(v || '').match(/^\s*(\d{1,2})\/(\d{1,2})\/(\d{4})\s*$/);
  if (!m) return null;
  let y = +m[3];
  if (y > 2400) y -= 543;
  return { d: +m[1], m: +m[2], y };
};

/* ---------- เดือนที่จะสรุป ---------- */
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

/* ---------- ดึงข้อมูล ---------- */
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
  const sheets = (data && data.sheets) || [];
  const groups = new Map();
  let total = 0, ng = 0;

  for (const s of sheets) {
    const fallbackLine = noLine(s) ? '-' : (lineOf(s) || '-');
    for (const r of s.rows || []) {
      const p = dmy(r.d);
      if (!p || p.y !== Y || p.m !== M) continue;
      const ln = (r.line != null && String(r.line).trim()) || fallbackLine;
      const k = `${ln}\u0000${s.name}`;
      let g = groups.get(k);
      if (!g) groups.set(k, g = { line: ln, sheet: s.name || '-', model: String(s.model || '').trim(), total: 0, rows: [] });
      g.total++; total++;
      if (isNG(r)) { g.rows.push(r); ng++; }
    }
  }
  return { groups: [...groups.values()], total, ng };
}

function buildMessage({ groups, total, ng }, Y, M) {
  const head = `📋 สรุปหัวเชื่อม (Electrode) NG\nประจำเดือน ${TH_MON[M - 1]} ${Y}`;
  const foot = '\n— ส่งอัตโนมัติจาก Electrode Change Check Sheet';

  if (!total) return `${head}\n\nเดือนนี้ยังไม่มีการบันทึกข้อมูลตรวจวัด${foot}`;

  const pct = ((ng / total) * 100).toFixed(2);
  const lines = [head, '', `ตรวจทั้งหมด ${total} ชิ้น · พบ NG ${ng} ชิ้น (${pct}%)`];

  const bad = groups.filter(g => g.rows.length).sort((a, b) => b.rows.length - a.rows.length || a.line.localeCompare(b.line));
  const clean = groups.filter(g => !g.rows.length).sort((a, b) => a.sheet.localeCompare(b.sheet));

  if (!bad.length) {
    lines.push('', '✅ เดือนนี้ไม่พบหัวเชื่อม NG เลย');
  } else {
    for (const g of bad) {
      const up = g.rows.filter(r => r.g === 'up').length;
      const low = g.rows.filter(r => r.g === 'low').length;
      const oos = g.rows.filter(r => r.res === 'NG').length;          // หลุดสเปก
      const app = g.rows.filter(r => r.ok === 'NG').length;           // ตำหนิภายนอก
      const model = g.model || g.sheet;

      lines.push('', '━━━━━━━━━━━━━━');
      const head2 = (g.line === '-' ? `Model ${model}` : `Line ${g.line} · Model ${model}`)
        + (g.model && g.model !== g.sheet ? ` (ซีต ${g.sheet})` : '')
        + (g.line === '-' ? ' (ซีตนี้ไม่ใช้ Line)' : '');
      lines.push(head2);
      lines.push(`NG ${g.rows.length} ชิ้น จากที่ตรวจ ${g.total} ชิ้น  (up ${up} / low ${low})`);
      if (oos) lines.push(`  • หลุดสเปก (Result NG) ${oos} ชิ้น`);
      if (app) lines.push(`  • ตำหนิภายนอก (Appearance NG) ${app} ชิ้น`);
      const both = oos + app - g.rows.length;
      if (both > 0) lines.push(`    (เป็นทั้งสองแบบ ${both} ชิ้น จึงนับซ้ำในสองบรรทัดบน)`);

      const pcs = [...g.rows].sort((a, b) => (+a.p || 0) - (+b.p || 0)).map(r => `${r.p}(${r.g})`);
      lines.push(`  ชิ้นที่ ${pcs.slice(0, 15).join(' ')}${pcs.length > 15 ? ` …อีก ${pcs.length - 15} ชิ้น` : ''}`);

      const days = [...new Set(g.rows.map(r => { const p = dmy(r.d); return p ? `${p.d}/${p.m}` : null; }).filter(Boolean))];
      lines.push(`  วันที่พบ ${days.slice(0, 10).join(', ')}${days.length > 10 ? ' …' : ''}`);
    }
  }

  if (clean.length) {
    lines.push('', '━━━━━━━━━━━━━━');
    lines.push(`ไม่พบ NG: ${clean.map(g => g.model || g.sheet).join(', ')}`);
  }

  let text = lines.join('\n') + foot;
  if (text.length > LINE_MAX) text = text.slice(0, LINE_MAX - 20) + '\n… (ตัดบางส่วน)';
  return text;
}

/* ---------- ส่งเข้า LINE ---------- */
const lineHd = token => ({ 'Content-Type': 'application/json', Authorization: `Bearer ${token}` });

/* โควตาคงเหลือ: broadcast จะล้มทั้งยวงถ้าโควตาเหลือน้อยกว่าจำนวนคนที่แอดบอท
   ดึงมา log ไว้ เวลาพังจะรู้สาเหตุทันทีไม่ต้องเดา */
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

async function send(text) {
  const token = need('LINE_CHANNEL_ACCESS_TOKEN');
  await logQuota(token);

  const messages = [{ type: 'text', text }];
  const [url, body] = MODE === 'broadcast'
    ? ['https://api.line.me/v2/bot/message/broadcast', { messages }]                 // ทุกคนที่แอดบอท ไม่ต้องรู้ userId
    : ['https://api.line.me/v2/bot/message/push', { to: need('LINE_TO'), messages }]; // เจาะคนเดียว

  const res = await fetch(url, { method: 'POST', headers: lineHd(token), body: JSON.stringify(body) });
  if (!res.ok) die(`ส่ง LINE ไม่สำเร็จ (HTTP ${res.status}) ${(await res.text()).slice(0, 300)}`);
}

/* ---------- main ---------- */
const { y: Y, m: M } = targetMonth();
const data = await loadData();
const text = buildMessage(summarize(data, Y, M), Y, M);

const target = MODE === 'broadcast' ? 'ทุกคนที่แอดบอท (broadcast)' : 'เจาะคนเดียว (push)';
console.log(`--- ข้อความที่จะส่ง (เดือน ${M}/${Y}, ${text.length} ตัวอักษร, ปลายทาง: ${target}) ---\n${text}\n---`);
if (DRY) { console.log('DRY_RUN=1 → ไม่ส่งเข้า LINE'); process.exit(0); }
await send(text);
console.log(`ส่งเข้า LINE แล้ว ✓ (${target})`);
