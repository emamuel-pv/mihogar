// Mi Hogar — bot de Telegram.
// Recibe notas de voz, fotos de facturas o mensajes ("gasté 50 mil en el mercado con la tarjeta"),
// los entiende con Gemini y los guarda en hogar_registros con el mismo formato que usa la app.
//
// Secretos (Supabase → Edge Functions → Secrets):
//   TELEGRAM_BOT_TOKEN  token que da @BotFather
//   GEMINI_API_KEY      clave de Google AI Studio
//   GEMINI_MODEL        opcional (por defecto gemini-3.5-flash-lite)
// SUPABASE_URL y SUPABASE_SERVICE_ROLE_KEY los pone Supabase solo.
//
// Configurar el webhook una vez: abrir en el navegador
//   https://<proyecto>.supabase.co/functions/v1/hogar-telegram?setup=1

import { createClient } from "npm:@supabase/supabase-js@2";
import { encodeBase64 } from "jsr:@std/encoding@1/base64";

const BOT = Deno.env.get("TELEGRAM_BOT_TOKEN") ?? "";
const GEMINI_KEY = Deno.env.get("GEMINI_API_KEY") ?? "";
const GEMINI_MODEL = Deno.env.get("GEMINI_MODEL") || "gemini-3.5-flash-lite";
const SB_URL = Deno.env.get("SUPABASE_URL") ?? "";
const db = createClient(SB_URL, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "", { auth: { persistSession: false } });
const TABLE = "hogar_registros";

/* ---------- utilidades ---------- */
// Secreto del webhook derivado del token: así no hay que crear otro secreto a mano.
async function webhookSecret(): Promise<string> {
  const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("mihogar:" + BOT));
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 48);
}
const COP = new Intl.NumberFormat("es-CO", { style: "currency", currency: "COP", maximumFractionDigits: 0, minimumFractionDigits: 0 });
const money = (n: number) => COP.format(Math.round(n || 0)).replace(/\s/g, " ");
// Colombia es UTC-5 todo el año.
const todayCO = () => new Date(Date.now() - 5 * 3600e3).toISOString().slice(0, 10);
const newId = () => crypto.randomUUID();
const isDate = (s: unknown) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s));

async function tg(method: string, body: Record<string, unknown>) {
  const r = await fetch(`https://api.telegram.org/bot${BOT}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  if (!j.ok) console.error("telegram", method, JSON.stringify(j));
  return j;
}
const say = (chat: number, text: string, extra: Record<string, unknown> = {}) =>
  tg("sendMessage", { chat_id: chat, text, ...extra });

/* ---------- datos de la usuaria ---------- */
type Rec = Record<string, any>;
interface Data { accounts: Rec[]; cats: Rec[]; debts: Rec[]; txns: Rec[]; goals: Rec[] }

async function loadData(uid: string): Promise<Data> {
  const out: Data = { accounts: [], cats: [], debts: [], txns: [], goals: [] };
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db.from(TABLE).select("coll,id,data")
      .eq("user_id", uid).eq("deleted", false)
      .in("coll", ["accounts", "cats", "debts", "txns", "goals"])
      .order("coll").order("id").range(from, from + 999);
    if (error) throw error;
    for (const r of data ?? []) if (r.data) (out as any)[r.coll].push({ ...r.data, id: r.id });
    if (!data || data.length < 1000) break;
  }
  return out;
}
async function save(uid: string, coll: string, rec: Rec) {
  const { error } = await db.from(TABLE).upsert({ user_id: uid, coll, id: rec.id, data: rec, deleted: false }, { onConflict: "user_id,coll,id" });
  if (error) throw error;
}

const activeAcc = (d: Data) => d.accounts.filter((a) => !a.archived);
function accBalance(d: Data, a: Rec) {
  let b = Number(a.initial) || 0;
  for (const t of d.txns) {
    const amt = Number(t.amount) || 0;
    if (t.accountId === a.id) b += t.type === "ingreso" ? amt : -amt;
    if (t.type === "transferencia" && t.toAccountId === a.id) b += amt;
  }
  for (const g of d.goals) for (const m of g.moves || []) if (m.acc === a.id) b -= Number(m.amt) || 0;
  return b;
}
// Ahorros y cadenas viven en goals (kind "ahorro" | "cadena"); amt > 0 sale de la cuenta, amt < 0 vuelve.
const goalSaved = (g: Rec) => (g.moves || []).reduce((s: number, m: Rec) => s + (Number(m.amt) || 0), 0);
const lastCycle = (g: Rec) => (g.cycles || [])[(g.cycles || []).length - 1] || null;
const shiftMonth = (key: string, n: number) => { const [y, m] = key.split("-").map(Number); const t = y * 12 + (m - 1) + n; return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, "0")}`; };
// El mes en que le dan la plata no paga cuota: una cadena de N meses tiene N − 1 cuotas (igual que en la app).
const cycleNeed = (c: Rec) => (c.months > 1 ? c.months - 1 : 1);
function cyclePaid(g: Rec, c: Rec) {
  const paid = (g.moves || []).filter((m: Rec) => m.c === c.id && m.amt > 0).reduce((s: number, m: Rec) => s + (Number(m.amt) || 0), 0);
  // Mismo reparto por meses que cycleSlots() de la app, para saber cuál es el próximo mes por pagar.
  const months = Array.from({ length: c.months }, (_, i) => shiftMonth(c.start, i));
  const st: string[] = months.map(() => ""), later: string[] = [];
  for (const m of (g.moves || []).filter((x: Rec) => x.c === c.id)) {
    const k = m.amt > 0 ? "paid" : "recv";
    if (k === "recv" && (st.includes("recv") || later.includes("recv"))) continue;
    const i = months.indexOf(m.m || (m.d ? String(m.d).slice(0, 7) : ""));
    if (i >= 0 && !st[i]) st[i] = k; else later.push(k);
  }
  for (const k of later) { const i = st.indexOf(""); if (i >= 0) st[i] = k; }
  const next = st.indexOf("");
  return { paid, need: cycleNeed(c), n: c.cuota > 0 ? Math.min(cycleNeed(c), Math.floor(paid / c.cuota + 1e-9)) : 0, next: next >= 0 ? months[next] : null, months };
}
const debtBalance = (x: Rec) => (Number(x.initial) || 0) - (x.payments || []).reduce((s: number, p: Rec) => s + (Number(p.amt) || 0), 0);
function catName(d: Data, id: string) {
  const c = d.cats.find((x) => x.id === id);
  if (!c) return "Sin categoría";
  const p = c.parentId && d.cats.find((x) => x.id === c.parentId);
  return p ? `${p.name} › ${c.name}` : c.name;
}

/* ---------- Gemini ---------- */
const SCHEMA = {
  type: "OBJECT",
  properties: {
    transcripcion: { type: "STRING", description: "Lo que dijo o escribió la persona, tal cual." },
    movimientos: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          tipo: { type: "STRING", enum: ["gasto", "ingreso", "abono_deuda", "pago_tarjeta", "transferencia", "aporte_ahorro", "retiro_ahorro"] },
          monto: { type: "INTEGER", description: "Pesos colombianos, número entero" },
          cuentaId: { type: "STRING", description: "id de la cuenta de donde sale (o a donde entra si es ingreso); vacío si no se sabe" },
          cuentaDestinoId: { type: "STRING", description: "id de la cuenta destino (tarjeta que se paga o transferencia); vacío si no aplica" },
          categoriaId: { type: "STRING", description: "id de la categoría o subcategoría más específica; vacío si no aplica" },
          deudaId: { type: "STRING", description: "id de la deuda si es un abono; vacío si no aplica" },
          ahorroId: { type: "STRING", description: "id del ahorro, cadena o meta (lista AHORROS) si es aporte_ahorro o retiro_ahorro; vacío si no aplica" },
          nota: { type: "STRING", description: "Descripción corta, 2 a 6 palabras" },
          fecha: { type: "STRING", description: "YYYY-MM-DD" },
        },
        required: ["tipo", "monto", "nota", "fecha"],
      },
    },
    pregunta: { type: "STRING", description: "Si falta algo indispensable (el monto), la pregunta corta para la persona; si no, vacío" },
  },
  required: ["transcripcion", "movimientos"],
};

function context(d: Data) {
  const accs = activeAcc(d).map((a) => `- ${a.id} | ${a.name} | ${a.type}`).join("\n") || "(sin cuentas)";
  const cats = d.cats.map((c) => {
    const p = c.parentId && d.cats.find((x) => x.id === c.parentId);
    return `- ${c.id} | ${p ? p.name + " > " : ""}${c.name} | ${c.kind}`;
  }).join("\n") || "(sin categorías)";
  const debts = d.debts.filter((x) => debtBalance(x) > 0).map((x) => `- ${x.id} | ${x.name} | ${x.dir === "medeben" ? "me deben" : "yo debo"} | saldo ${Math.round(debtBalance(x))}`).join("\n") || "(sin deudas)";
  const saves = d.goals.map((g) => {
    if (g.kind === "cadena") { const c = lastCycle(g); return `- ${g.id} | ${g.name} | cadena${c ? ` | cuota ${c.cuota} al mes, ${cyclePaid(g, c).n} de ${cycleNeed(c)} cuotas pagadas, le dan ${c.pot}` : ""}`; }
    return `- ${g.id} | ${g.name} | ${g.kind === "ahorro" ? "ahorro" : "meta"} | guardado ${Math.round(goalSaved(g))}`;
  }).join("\n") || "(sin ahorros)";
  return `Hoy es ${todayCO()} (Colombia).\n\nCUENTAS (id | nombre | tipo):\n${accs}\n\nCATEGORÍAS (id | nombre | gasto/ingreso):\n${cats}\n\nDEUDAS (id | nombre | dirección | saldo):\n${debts}\n\nAHORROS, CADENAS Y METAS (id | nombre | tipo | detalle):\n${saves}`;
}

const SYSTEM = `Eres el asistente de las cuentas de una casa en Colombia. Recibes una nota de voz, una foto de una factura o un mensaje de una señora que lleva los gastos del hogar y lo conviertes en movimientos.
Reglas:
- Montos en pesos colombianos. "50 mil" = 50000, "un millón doscientos" = 1200000, "cien lucas" = 100000, "dos palos" = 2000000.
- Un mensaje puede traer varios movimientos ("20 mil de pan y 35 mil de gas" son dos gastos).
- tipo: "gasto" (compró o pagó algo, también con tarjeta de crédito), "ingreso" (le llegó plata), "abono_deuda" (abonó o pagó a una deuda de la lista DEUDAS; si la deuda es "me deben", es cuando le pagan a ella), "pago_tarjeta" (pagó la tarjeta de crédito desde una cuenta o efectivo), "transferencia" (pasó plata entre sus cuentas, o sacó del cajero = de banco a efectivo).
- Usa solo ids de las listas. Si dice "con la tarjeta" usa la cuenta de tipo credito que mejor coincida; "en efectivo" la de tipo efectivo. Si no dice con qué pagó, deja cuentaId vacío.
- En pago_tarjeta, cuentaDestinoId es la tarjeta y cuentaId de dónde salió la plata.
- "aporte_ahorro": metió o guardó plata en un ahorro o meta de la lista AHORROS, o pagó la cuota de una cadena ("metí 100 mil de Nequi al ahorro de diciembre", "pagué la cadena"). cuentaId = de dónde salió la plata. Si es la cuota de una cadena y no dice el valor, usa la cuota de la lista.
- "retiro_ahorro": sacó plata de un ahorro o meta, o le dieron (le tocó) la plata de la cadena. cuentaId = a dónde entró la plata.
- Una cadena, natillera o "san" son lo mismo. No confundas guardar en un ahorro (aporte_ahorro) con pasar plata entre cuentas (transferencia).
- Elige la categoría más específica que encaje (subcategoría si existe). Ejemplos: luz/agua/gas → Servicios; arroz, carne, verduras, supermercado → Mercado.
- fecha: hoy, salvo que diga "ayer", "el lunes", "el 5", etc.
- nota: corta y clara, en español, con mayúscula inicial ("Mercado en el D1", "Recibo de la luz").
- Si no hay monto o el mensaje no es sobre plata, deja movimientos vacío y escribe en "pregunta" algo corto y amable.
Fotos de facturas, tirillas o recibos:
- Registra UN solo gasto por el TOTAL a pagar (no cada producto), salvo que el texto que acompaña la foto diga otra cosa.
- nota: el nombre del negocio o del servicio ("Mercado en el D1", "Recibo de la luz Emcali").
- Categoría según lo que se compró (supermercado → Mercado, droguería → Salud, recibo de servicios → la subcategoría de Servicios).
- fecha: la de la factura si se ve y no es futura; si no, hoy. En recibos de servicios por pagar, usa hoy.
- Si la factura muestra cómo se pagó (efectivo, tarjeta crédito/débito, Nequi), úsalo para cuentaId. El texto que acompaña la foto manda sobre lo que diga la factura.
- transcripcion: un resumen corto de lo que se ve, por ejemplo "Factura de D1 por $85.400".
- Si la foto no es una factura o no se lee el total, deja movimientos vacío y pide en "pregunta" el valor.`;

type Media = { b64: string; mime: string; kind: "audio" | "imagen" };

async function interpret(d: Data, input: { text?: string; media?: Media }) {
  const parts: Rec[] = [{ text: context(d) }];
  if (input.media) {
    parts.push({ inline_data: { mime_type: input.media.mime, data: input.media.b64 } });
    parts.push({ text: input.media.kind === "audio" ? "Esta es la nota de voz." : "Esta es la foto de una factura o recibo." });
    if (input.text) parts.push({ text: `Texto que la acompaña: ${input.text}` });
  } else parts.push({ text: `Mensaje: ${input.text}` });
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": GEMINI_KEY },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: SYSTEM }] },
      contents: [{ role: "user", parts }],
      generationConfig: { responseMimeType: "application/json", responseSchema: SCHEMA, temperature: 0.1 },
    }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Gemini ${r.status}: ${JSON.stringify(j).slice(0, 300)}`);
  const txt = j?.candidates?.[0]?.content?.parts?.map((p: Rec) => p.text || "").join("") || "";
  return JSON.parse(txt) as { transcripcion: string; movimientos: Rec[]; pregunta?: string };
}

/* ---------- guardar lo que entendió ---------- */
function pickAcc(d: Data, id: string | undefined, prefer: "efectivo" | "nocredito" | "credito") {
  const accs = activeAcc(d);
  const hit = id && accs.find((a) => a.id === id);
  if (hit) return hit;
  if (prefer === "credito") return null;
  return accs.find((a) => a.type === "efectivo") || accs.find((a) => a.type !== "credito") || accs[0] || null;
}

async function apply(uid: string, d: Data, m: Rec, via = "telegram"): Promise<{ text: string; tid: string } | { error: string }> {
  const amount = Math.round(Number(m.monto) || 0);
  if (amount <= 0) return { error: "No entendí el monto." };
  const date = isDate(m.fecha) && m.fecha <= todayCO() ? m.fecha : todayCO();
  const note = String(m.nota || "").slice(0, 120).trim();
  const base = { amount, date, note, createdAt: Date.now(), via };
  const when = date === todayCO() ? "hoy" : date;
  const cat = d.cats.find((c) => c.id === m.categoriaId);

  if (m.tipo === "gasto" || m.tipo === "ingreso") {
    const acc = pickAcc(d, m.cuentaId, "efectivo");
    if (!acc) return { error: "Primero crea una cuenta en la app (Ajustes → Cuentas)." };
    const okCat = cat && cat.kind === m.tipo ? cat : d.cats.find((c) => c.kind === m.tipo && /^otros/i.test(c.name));
    const t = { id: newId(), type: m.tipo, accountId: acc.id, catId: okCat?.id || "", ...base };
    await save(uid, "txns", t); d.txns.push(t);
    const bal = accBalance(d, acc);
    const extra = acc.type === "credito" ? `\nDeuda de ${acc.name}: ${money(Math.max(0, -bal))}` : `\nQueda en ${acc.name}: ${money(bal)}`;
    return { tid: t.id, text: `${m.tipo === "gasto" ? "🧾 Gasto" : "💰 Ingreso"}: ${money(amount)}\n${note || catName(d, t.catId)} · ${catName(d, t.catId)}\n${acc.name} · ${when}${extra}` };
  }

  if (m.tipo === "pago_tarjeta" || m.tipo === "transferencia") {
    const to = m.tipo === "pago_tarjeta"
      ? (activeAcc(d).find((a) => a.id === m.cuentaDestinoId && a.type === "credito") || (activeAcc(d).filter((a) => a.type === "credito").length === 1 ? activeAcc(d).find((a) => a.type === "credito") : null))
      : activeAcc(d).find((a) => a.id === m.cuentaDestinoId);
    if (!to) return { error: m.tipo === "pago_tarjeta" ? "No supe a cuál tarjeta. Dime el nombre de la tarjeta." : "No supe a qué cuenta pasó la plata." };
    const from = pickAcc(d, m.cuentaId, "nocredito");
    if (!from || from.id === to.id) return { error: "No supe de qué cuenta salió la plata." };
    const t = { id: newId(), type: "transferencia", accountId: from.id, toAccountId: to.id, ...base, note: note || (m.tipo === "pago_tarjeta" ? `Pago ${to.name}` : "Transferencia") };
    await save(uid, "txns", t); d.txns.push(t);
    const extra = to.type === "credito" ? `\nAhora debes en ${to.name}: ${money(Math.max(0, -accBalance(d, to)))}` : "";
    return { tid: t.id, text: `${m.tipo === "pago_tarjeta" ? "💳 Pago de tarjeta" : "🔁 Transferencia"}: ${money(amount)}\n${from.name} → ${to.name} · ${when}${extra}` };
  }

  if (m.tipo === "abono_deuda") {
    const debt = d.debts.find((x) => x.id === m.deudaId);
    if (!debt) return { error: "No supe a cuál deuda es el abono. Créala primero en la app (Planear → Deudas) o dime el nombre." };
    const medeben = debt.dir === "medeben";
    const acc = pickAcc(d, m.cuentaId, "nocredito");
    const tid = newId();
    if (acc) {
      const c = medeben ? d.cats.find((x) => x.kind === "ingreso" && /otros ingresos/i.test(x.name)) : d.cats.find((x) => x.kind === "gasto" && /deuda/i.test(x.name));
      const t = { id: tid, type: medeben ? "ingreso" : "gasto", accountId: acc.id, catId: c?.id || "", ...base, note: note || `Abono ${debt.name}` };
      await save(uid, "txns", t); d.txns.push(t);
    }
    const payments = [...(debt.payments || []), { d: date, amt: amount, tid }].slice(-400);
    const nd = { ...debt, payments };
    await save(uid, "debts", nd); Object.assign(debt, nd);
    return { tid, text: `✅ Abono a ${debt.name}: ${money(amount)}${acc ? ` (de ${acc.name})` : ""} · ${when}\n${medeben ? "Te falta por cobrar" : "Queda debiendo"}: ${money(Math.max(0, debtBalance(nd)))}` };
  }
  if (m.tipo === "aporte_ahorro" || m.tipo === "retiro_ahorro") {
    const g = d.goals.find((x) => x.id === m.ahorroId) || (d.goals.length === 1 ? d.goals[0] : null);
    if (!g) return { error: "No supe a cuál ahorro o cadena. Créalo primero en la app (Planear → Ahorros) o dime el nombre." };
    const out = m.tipo === "aporte_ahorro";
    if (!out && g.kind !== "cadena" && amount > goalSaved(g)) return { error: `En ${g.name} solo hay ${money(goalSaved(g))}.` };
    const acc = pickAcc(d, m.cuentaId, "nocredito");
    const c = g.kind === "cadena" ? lastCycle(g) : null;
    const tid = newId();
    const mv: Rec = { d: date, amt: out ? amount : -amount, tid, ...(acc ? { acc: acc.id } : {}) };
    if (c) {
      const p0 = cyclePaid(g, c), ym = date.slice(0, 7);
      Object.assign(mv, { c: c.id, t: out ? "cuota" : "retiro" }, out ? (p0.next ? { m: p0.next } : {}) : (p0.months.includes(ym) ? { m: ym } : {}));
    }
    const ng = { ...g, moves: [...(g.moves || []), mv].slice(-300) };
    await save(uid, "goals", ng); Object.assign(g, ng);
    const accLine = acc ? `\n${out ? "Desde" : "Entró a"} ${acc.name} · ${when}\nQueda en ${acc.name}: ${money(accBalance(d, acc))}` : ` · ${when}`;
    if (c) {
      const p = cyclePaid(g, c);
      return { tid, text: out
        ? `🔗 Cuota de ${g.name}: ${money(amount)}\nVas en ${p.n} de ${p.need} cuotas${accLine}`
        : `🔗 Te dieron la plata de ${g.name}: ${money(amount)}${accLine}` };
    }
    return { tid, text: `🐷 ${out ? "Guardaste" : "Sacaste"} ${money(amount)} ${out ? "en" : "de"} ${g.name}\nAhora hay ${money(goalSaved(g))}${accLine}` };
  }
  return { error: "No entendí qué tipo de movimiento era." };
}

async function undo(uid: string, tid: string) {
  const d = await loadData(uid);
  let found = false;
  if (d.txns.some((t) => t.id === tid)) {
    const { error } = await db.from(TABLE).update({ deleted: true, data: null }).eq("user_id", uid).eq("coll", "txns").eq("id", tid);
    if (error) throw error;
    found = true;
  }
  for (const debt of d.debts) {
    if ((debt.payments || []).some((p: Rec) => p.tid === tid)) {
      await save(uid, "debts", { ...debt, payments: debt.payments.filter((p: Rec) => p.tid !== tid) });
      found = true;
    }
  }
  for (const g of d.goals) {
    if ((g.moves || []).some((m: Rec) => m.tid === tid)) {
      await save(uid, "goals", { ...g, moves: g.moves.filter((m: Rec) => m.tid !== tid) });
      found = true;
    }
  }
  return found;
}

/* ---------- comandos ---------- */
function resumen(d: Data) {
  const today = todayCO(), from = today.slice(0, 8) + "01";
  const g = d.txns.filter((t) => t.type === "gasto" && t.date >= from && t.date <= today);
  const ing = d.txns.filter((t) => t.type === "ingreso" && t.date >= from && t.date <= today).reduce((s, t) => s + (Number(t.amount) || 0), 0);
  const total = g.reduce((s, t) => s + (Number(t.amount) || 0), 0);
  const by = new Map<string, number>();
  for (const t of g) {
    const c = d.cats.find((x) => x.id === t.catId);
    const top = c?.parentId ? d.cats.find((x) => x.id === c.parentId) : c;
    const k = top?.name || "Sin categoría";
    by.set(k, (by.get(k) || 0) + (Number(t.amount) || 0));
  }
  const lines = [...by.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, v]) => `• ${k}: ${money(v)}`);
  return `📊 Este mes\nGastos: ${money(total)}\nIngresos: ${money(ing)}\n\n${lines.join("\n") || "Todavía no hay gastos este mes."}`;
}
function saldos(d: Data) {
  const lines = activeAcc(d).map((a) => {
    const b = accBalance(d, a);
    return a.type === "credito" ? `💳 ${a.name}: debes ${money(Math.max(0, -b))}` : `• ${a.name}: ${money(b)}`;
  });
  const saves = d.goals.filter((g) => g.kind === "ahorro").map((g) => `🐷 ${g.name}: ${money(goalSaved(g))}`);
  const chains = d.goals.filter((g) => g.kind === "cadena").map((g) => { const c = lastCycle(g); return c ? `🔗 ${g.name}: ${cyclePaid(g, c).n} de ${cycleNeed(c)} cuotas de ${money(c.cuota)}` : `🔗 ${g.name}`; });
  return `💵 Saldos\n${lines.join("\n") || "No hay cuentas."}${saves.length || chains.length ? `\n\nAhorros y cadenas\n${[...saves, ...chains].join("\n")}` : ""}`;
}
function deudas(d: Data) {
  const cards = activeAcc(d).filter((a) => a.type === "credito").map((a) => `💳 ${a.name}: ${money(Math.max(0, -accBalance(d, a)))}`);
  const ds = d.debts.map((x) => `${x.dir === "medeben" ? "➕ Te debe" : "➖"} ${x.name}: ${money(Math.max(0, debtBalance(x)))}`);
  return `📌 Deudas\n${[...cards, ...ds].join("\n") || "No hay deudas registradas."}`;
}
const AYUDA = `Mándame una nota de voz, una foto de la factura o escríbeme lo que gastaste. Por ejemplo:
• "Gasté 85 mil en el mercado con la tarjeta"
• "Pagué la luz, 120 mil en efectivo"
• "Abono de 200 mil a la deuda de Carlos"
• "Me llegó la pensión, un millón ochocientos"
• "Metí 100 mil de Nequi al ahorro de diciembre"
• "Pagué la cuota de la cadena"

Comandos: /resumen (gastos del mes), /saldos, /deudas.`;

/* ---------- manejo de cada mensaje ---------- */
async function linkedUser(chat: number) {
  const { data } = await db.from("hogar_telegram").select("user_id").eq("chat_id", chat).maybeSingle();
  return data?.user_id as string | undefined;
}

async function handle(u: Rec) {
  if (u.callback_query) {
    const q = u.callback_query, chat = q.message?.chat?.id;
    const uid = chat && (await linkedUser(chat));
    const [kind, tid] = String(q.data || "").split(":");
    if (uid && kind === "u" && tid) {
      const ok = await undo(uid, tid);
      await tg("answerCallbackQuery", { callback_query_id: q.id, text: ok ? "Deshecho" : "Ya no estaba" });
      if (ok) await tg("editMessageText", { chat_id: chat, message_id: q.message.message_id, text: `↩️ Deshecho:\n${q.message.text}` });
    } else await tg("answerCallbackQuery", { callback_query_id: q.id });
    return;
  }

  const msg = u.message;
  if (!msg || msg.chat?.type !== "private") return;
  const chat: number = msg.chat.id;
  const text: string = (msg.text || msg.caption || "").trim();

  if (/^\/start\b/.test(text)) {
    const code = text.split(/\s+/)[1]?.toUpperCase();
    if (!code) {
      const uid = await linkedUser(chat);
      return say(chat, uid ? AYUDA : "Hola 👋 Para usarme, abre Mi Hogar → Ajustes → Telegram y toca “Vincular mi Telegram”.");
    }
    const { data: c } = await db.from("hogar_telegram_codes").select("user_id,expires_at").eq("code", code).maybeSingle();
    if (!c || Date.parse(c.expires_at) < Date.now()) return say(chat, "Ese código no sirve o ya venció. Genera uno nuevo en Mi Hogar → Ajustes → Telegram.");
    const nombre = [msg.from?.first_name, msg.from?.last_name].filter(Boolean).join(" ") || msg.from?.username || "Telegram";
    const { error } = await db.from("hogar_telegram").upsert({ chat_id: chat, user_id: c.user_id, nombre });
    if (error) throw error;
    await db.from("hogar_telegram_codes").delete().eq("code", code);
    return say(chat, `¡Listo, ${msg.from?.first_name || ""}! Quedé conectado a Mi Hogar ✅\n\n${AYUDA}`);
  }

  const uid = await linkedUser(chat);
  if (!uid) return say(chat, "Todavía no sé de quién es este Telegram. Abre Mi Hogar → Ajustes → Telegram y toca “Vincular mi Telegram”.");

  if (/^\/(ayuda|help)\b/.test(text)) return say(chat, AYUDA);
  if (/^\/resumen\b/.test(text)) return say(chat, resumen(await loadData(uid)));
  if (/^\/saldos?\b/.test(text)) return say(chat, saldos(await loadData(uid)));
  if (/^\/deudas?\b/.test(text)) return say(chat, deudas(await loadData(uid)));

  const voice = msg.voice || msg.audio;
  // Foto normal (Telegram manda varios tamaños: el último es el más grande) o imagen enviada como archivo.
  const imgDoc = msg.document && /^image\/(jpeg|png|webp|heic|heif)$/.test(msg.document.mime_type || "") ? msg.document : null;
  const photo = Array.isArray(msg.photo) && msg.photo.length ? msg.photo[msg.photo.length - 1] : imgDoc;
  if (!voice && !photo && !text) return say(chat, "Mándame una nota de voz, una foto de la factura o un mensaje de texto con el gasto.");
  if (voice && (voice.duration || 0) > 120) return say(chat, "La nota es muy larga. Mándame notas de menos de 2 minutos.");
  if (photo && (photo.file_size || 0) > 15e6) return say(chat, "La foto es muy pesada. Mándala como foto normal (no como archivo).");

  await tg("sendChatAction", { chat_id: chat, action: "typing" });
  let media: Media | undefined;
  const src = voice || photo;
  if (src) {
    const f = await tg("getFile", { file_id: src.file_id });
    if (!f.ok) return say(chat, voice ? "No pude descargar la nota de voz. Intenta otra vez." : "No pude descargar la foto. Intenta otra vez.");
    const bin = new Uint8Array(await (await fetch(`https://api.telegram.org/file/bot${BOT}/${f.result.file_path}`)).arrayBuffer());
    media = voice
      ? { b64: encodeBase64(bin), mime: voice.mime_type || "audio/ogg", kind: "audio" }
      : { b64: encodeBase64(bin), mime: imgDoc?.mime_type || "image/jpeg", kind: "imagen" };
  }
  const icon = voice ? "🎙️" : "📷";

  const d = await loadData(uid);
  let r;
  try { r = await interpret(d, media ? { media, text } : { text }); }
  catch (e) { console.error(e); return say(chat, "Uy, no pude entender el mensaje en este momento. Intenta de nuevo en un ratico."); }

  const movs = Array.isArray(r.movimientos) ? r.movimientos.slice(0, 10) : [];
  if (!movs.length) return say(chat, (media && r.transcripcion ? `${icon} “${r.transcripcion}”\n\n` : "") + (r.pregunta || "No encontré ningún gasto o ingreso en el mensaje. ¿Cuánto fue y en qué?"));

  if (media && r.transcripcion) await say(chat, `${icon} “${r.transcripcion}”`);
  for (const m of movs) {
    const res = await apply(uid, d, m);
    if ("error" in res) await say(chat, `⚠️ ${res.error}`);
    else await say(chat, res.text, { reply_markup: { inline_keyboard: [[{ text: "↩️ Deshacer", callback_data: `u:${res.tid}` }]] } });
  }
}

/* ---------- asistente dentro de la app (beta) ----------
   La app manda una nota de voz (WAV) o la foto de una factura con el token de la sesión de Supabase.
   Solo responde a cuentas que estén en la tabla hogar_beta. */
const APP_ORIGINS = ["https://emamuel-pv.github.io", "http://localhost:8766"];
function cors(req: Request) {
  const o = req.headers.get("origin") || "";
  return { "Access-Control-Allow-Origin": APP_ORIGINS.includes(o) ? o : APP_ORIGINS[0], "Access-Control-Allow-Headers": "authorization, content-type, apikey, x-client-info", "Access-Control-Allow-Methods": "POST, OPTIONS", "Vary": "Origin" };
}
const json = (req: Request, body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors(req), "Content-Type": "application/json; charset=utf-8" } });

async function appRequest(req: Request, action: string) {
  const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!token) return json(req, { error: "Entra otra vez a tu cuenta." }, 401);
  const { data: ud, error } = await db.auth.getUser(token);
  if (error || !ud?.user) return json(req, { error: "Tu sesión venció. Entra otra vez a tu cuenta." }, 401);
  const uid = ud.user.id;
  const { data: beta } = await db.from("hogar_beta").select("user_id").eq("user_id", uid).maybeSingle();
  if (!beta) return json(req, { error: "El asistente todavía está en prueba." }, 403);
  const body = await req.json().catch(() => ({}));

  if (action === "undo") {
    if (!body.tid) return json(req, { error: "Falta el movimiento." }, 400);
    return json(req, { ok: await undo(uid, String(body.tid)) });
  }
  if (action !== "interpret") return json(req, { error: "No existe." }, 404);

  const kind: "audio" | "imagen" = body.kind === "imagen" ? "imagen" : "audio";
  const mime = String(body.mime || "");
  const okMime = kind === "audio" ? /^audio\/(wav|x-wav|mp3|mpeg|aac|ogg|flac)$/.test(mime) : /^image\/(jpeg|png|webp)$/.test(mime);
  if (!okMime) return json(req, { error: "Ese archivo no lo puedo leer." }, 400);
  const b64 = String(body.b64 || "");
  if (!b64) return json(req, { error: "No llegó nada. Intenta otra vez." }, 400);
  if (b64.length > 14e6) return json(req, { error: kind === "audio" ? "El audio es muy largo. Graba uno más corto." : "La foto es muy pesada." }, 413);

  const d = await loadData(uid);
  let r;
  try { r = await interpret(d, { media: { b64, mime, kind } }); }
  catch (e) { console.error(e); return json(req, { error: "No pude entenderlo en este momento. Intenta de nuevo en un ratico." }, 502); }
  const movs = Array.isArray(r.movimientos) ? r.movimientos.slice(0, 10) : [];
  const results: Rec[] = [];
  for (const m of movs) {
    const res = await apply(uid, d, m, "app");
    results.push("error" in res ? { error: res.error } : { text: res.text, tid: res.tid });
  }
  return json(req, {
    transcripcion: r.transcripcion || "",
    pregunta: movs.length ? "" : (r.pregunta || "No encontré ningún gasto o ingreso. ¿Cuánto fue y en qué?"),
    results,
  });
}

Deno.serve(async (req) => {
  const url = new URL(req.url);
  const appAction = url.searchParams.get("app");
  if (appAction) {
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(req) });
    if (req.method !== "POST") return json(req, { error: "no" }, 405);
    try { return await appRequest(req, appAction); }
    catch (e) { console.error(e); return json(req, { error: "Algo falló guardando eso. Intenta otra vez." }, 500); }
  }
  if (req.method === "GET") {
    if (url.searchParams.get("setup") === "1") {
      if (!BOT) return new Response("Falta el secreto TELEGRAM_BOT_TOKEN.", { status: 500 });
      const hook = `${SB_URL}/functions/v1/hogar-telegram`;
      const r1 = await tg("setWebhook", { url: hook, secret_token: await webhookSecret(), allowed_updates: ["message", "callback_query"], drop_pending_updates: true });
      await tg("setMyCommands", { commands: [
        { command: "resumen", description: "Gastos del mes por categoría" },
        { command: "saldos", description: "Saldo de cada cuenta" },
        { command: "deudas", description: "Deudas y tarjetas" },
        { command: "ayuda", description: "Cómo usar el bot" },
      ] });
      const me = await tg("getMe", {});
      return new Response(r1.ok ? `Listo. El bot @${me.result?.username} quedó conectado.${GEMINI_KEY ? "" : " Ojo: falta el secreto GEMINI_API_KEY."}` : `No se pudo: ${JSON.stringify(r1)}`, { headers: { "Content-Type": "text/plain; charset=utf-8" } });
    }
    return new Response("Mi Hogar", { status: 200 });
  }
  if (req.method !== "POST") return new Response("no", { status: 405 });
  if (req.headers.get("x-telegram-bot-api-secret-token") !== (await webhookSecret())) return new Response("no", { status: 401 });

  const u = await req.json().catch(() => null);
  if (!u || typeof u.update_id !== "number") return new Response("ok");
  // Telegram reintenta si tardamos: registrar el update_id evita anotar el mismo gasto dos veces.
  const { error } = await db.from("hogar_telegram_updates").insert({ update_id: u.update_id });
  if (error) return new Response("ok");
  try { await handle(u); }
  catch (e) {
    console.error(e);
    const chat = u.message?.chat?.id;
    if (chat) await say(chat, "Algo falló guardando eso. Intenta otra vez, por favor.");
  }
  return new Response("ok");
});
