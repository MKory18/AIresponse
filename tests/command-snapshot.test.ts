/**
 * Command — GET /api/v1/command/snapshot (عقد replies-command.v1): توكن `command.read` بمساحته · قراءة بس · أعداد بس.
 * الأرقام (ردّ النظام · ردّ من برّا · لسا بلا ردّ · طلب · وسيط أول رد · اعتراضات) + غلاف الأخطاء + عزل المساحات +
 * **ولا حقل شخصي**: لا نص رسالة ولا اسم ولا PSID ولا رقم بأي مكان بالرد.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { clearRateLimitMemory } from "@/core/api/rate-limit";
import type { Db } from "@/modules/customers/service";
import { createIntegrationToken } from "@/modules/integrations/tokens";
import { TOKEN_PRESETS } from "@/modules/integrations/systems";
import { findPii } from "@/modules/integrations/pii-guard";
import { parseCommandRange, safeLabel, COMMAND_MAX_DAYS } from "@/modules/integrations/command-snapshot";
import { GET as snapshotGET } from "@/app/api/v1/command/snapshot/route";
import { GET as capacityGET } from "@/app/api/v1/capacity/route";

vi.mock("@/core/db/prisma", async () => {
  const { createFakeDb } = await import("./helpers/inmemory-db");
  const db = createFakeDb();
  (globalThis as Record<string, unknown>).__cmdDb = db;
  return { prisma: db };
});

type FakeDb = ReturnType<typeof import("./helpers/inmemory-db").createFakeDb>;
type Row = Record<string, any>;
const db = () => (globalThis as Record<string, unknown>).__cmdDb as FakeDb;
const asDb = () => db() as unknown as Db;
const stores = () => db()._stores as Record<string, Row[]>;

const WS = "ws-cmd-1";
const WS_B = "ws-cmd-b";
const ctx = { userId: "owner-1", workspaceId: WS };
const NOW = new Date("2026-12-04T10:00:00Z");
const PSID = "1234567890123456";
const PHONE = "0791234567";
const SECRET_TEXT = "رقمي 0791234567 والاسم أبو خالد";
let seq = 0;
const T = (iso: string) => new Date(iso);

const req = (url: string, headers: Record<string, string> = {}) => new NextRequest(`http://localhost${url}`, { headers });
const bearer = (t: string) => ({ authorization: `Bearer ${t}` });
const call = (t: string, qs = "from=2026-12-01&to=2026-12-03") => snapshotGET(req(`/api/v1/command/snapshot?${qs}`, bearer(t)));
const json = async (r: Response): Promise<Row> => (await r.json()) as Row;
const cmdToken = async (c = ctx) => (await createIntegrationToken(asDb(), c, { system: "command" })).token;

function channel(o: Row) {
  const id = o.id ?? `ch${++seq}`;
  stores().channel.push({ id, workspaceId: WS, type: "FACEBOOK", status: "CONNECTED", displayName: "Zaki Shop SY", market: "SY", externalId: `ext-${id}`, ...o });
  return id;
}
function conv(o: { ws?: string; ch: string; at: string; first?: string | null; text?: string; deleted?: boolean }) {
  const id = `cv${++seq}`;
  const ws = o.ws ?? WS;
  stores().conversation.push({ id, workspaceId: ws, customerId: `cu${seq}`, channelId: o.ch, channelConversationId: PSID + seq, status: "OPEN", createdAt: T(o.at), deletedAt: o.deleted ? T(o.at) : null });
  const first = o.first === undefined ? o.at : o.first;
  if (first) msg({ ws, c: id, dir: "INBOUND", sender: "CUSTOMER", at: first, text: o.text ?? "مرحبا" });
  return id;
}
function msg(o: { ws?: string; c: string; dir: "INBOUND" | "OUTBOUND"; sender: string; at: string; text?: string; note?: boolean; senderId?: string | null; mid?: string; meta?: Row }) {
  stores().message.push({
    id: `m${++seq}`, workspaceId: o.ws ?? WS, conversationId: o.c, senderType: o.sender, senderId: o.senderId ?? null, direction: o.dir,
    isNote: Boolean(o.note), deletedAt: null, createdAt: T(o.at), text: o.text ?? "رد", externalMessageId: o.mid ?? null, metadata: o.meta ?? {},
  });
}
const echo = (c: string, mid: string, at: string, ws = WS) =>
  stores().pageEcho.push({ id: `e${++seq}`, workspaceId: ws, channelId: "x", conversationId: c, externalMessageId: mid, appId: null, sentAt: T(at), createdAt: T(at) });
const order = (c: string, sku: string, productId: string) => {
  const id = `o${++seq}`;
  stores().order.push({ id, workspaceId: WS, conversationId: c, orderNumber: `N${seq}`, createdAt: T("2026-12-01T09:00:00Z") });
  stores().orderItem.push({ id: `oi${seq}`, orderId: id, productId, skuSnapshot: sku, createdAt: T("2026-12-01T09:00:00Z") });
};

beforeEach(() => {
  for (const k of Object.keys(stores())) stores()[k].length = 0;
  stores().workspace.push(
    { id: WS, name: "Zaki", slug: "zaki", timezone: "Asia/Amman", integrationSettings: {} },
    { id: WS_B, name: "Other", slug: "other", timezone: "UTC", integrationSettings: {} }
  );
  clearRateLimitMemory();
  seq = 0;
});

describe("الباب: توكن command.read فقط", () => {
  it("مركز القيادة preset بصلاحية command.read وحدها، والتوكن zr_cmd_ ومجزّأ", async () => {
    expect(TOKEN_PRESETS.command.scopes).toEqual(["command.read"]);
    const { token, view } = await createIntegrationToken(asDb(), ctx, { system: "command" });
    expect(token).toMatch(/^zr_cmd_[A-Za-z0-9_-]{20,}$/);
    expect(view.scopes).toEqual(["command.read"]);
    expect(JSON.stringify(stores().integrationToken[0])).not.toContain(token);
  });

  it("بلا توكن/غلط = 401 بغلاف الخطأ الموحّد + X-Request-Id", async () => {
    const res = await snapshotGET(req("/api/v1/command/snapshot?from=2026-12-01&to=2026-12-03", { "x-request-id": "req-cmd-1" }));
    expect(res.status).toBe(401);
    expect(res.headers.get("x-request-id")).toBe("req-cmd-1");
    expect(await json(res)).toMatchObject({ error: { code: "UNAUTHORIZED", details: [] }, request_id: "req-cmd-1" });
    expect((await call(`zr_cmd_${"x".repeat(32)}`)).status).toBe(401);
  });

  it("توكن الميديا باير والكليبر = 403 SCOPE_NOT_ALLOWED، وتوكن القيادة ما بيفتح capacity", async () => {
    for (const system of ["mediabuyer", "clipper"] as const) {
      const t = (await createIntegrationToken(asDb(), ctx, { system })).token;
      const res = await call(t);
      expect(res.status).toBe(403);
      expect((await json(res)).error.code).toBe("SCOPE_NOT_ALLOWED");
    }
    const cmd = await cmdToken();
    expect((await capacityGET(req("/api/v1/capacity", bearer(cmd)))).status).toBe(403);
  });

  it("ميديا باير ما بيقدر يطلب command.read عند الإنشاء (حدود النظام)", async () => {
    await expect(createIntegrationToken(asDb(), ctx, { system: "mediabuyer", scopes: ["command.read"] })).rejects.toMatchObject({ code: "SCOPE_NOT_ALLOWED" });
  });

  it("توكن موقوف = 401", async () => {
    const t = await cmdToken();
    expect((await call(t)).status).toBe(200);
    stores().integrationToken[0].revokedAt = new Date();
    expect((await call(t)).status).toBe(401);
  });
});

describe("التحقق من المدخلات (400 VALIDATION_FAILED)", () => {
  it("from/to مطلوبين وبصيغة صحيحة وبالترتيب وبحد أقصى", async () => {
    const t = await cmdToken();
    for (const qs of ["", "from=2026-12-01", "to=2026-12-03", "from=2026-13-01&to=2026-12-03", "from=2026-02-30&to=2026-03-03", "from=2026-12-01&to=12/03/2026", "from=2026-12-05&to=2026-12-01", "from=2026-01-01&to=2026-12-31"]) {
      const res = await call(t, qs);
      expect(res.status, qs).toBe(400);
      const body = await json(res);
      expect(body.error.code).toBe("VALIDATION_FAILED");
      expect(body.request_id).toBeTruthy();
    }
  });
  it("المدى بالحد (92 يوم) مقبول، و93 مرفوض", () => {
    expect(() => parseCommandRange({ from: "2026-09-01", to: "2026-12-01" })).not.toThrow(); // 92 يوم شامل
    expect(COMMAND_MAX_DAYS).toBe(92);
    expect(() => parseCommandRange({ from: "2026-09-01", to: "2026-12-02" })).toThrow();
    expect(parseCommandRange({ from: "2026-12-01", to: "2026-12-01" })).toEqual({ from: "2026-12-01", to: "2026-12-01" });
  });
});

describe("الأرقام", () => {
  async function seed() {
    const chA = channel({ id: "chA" });
    const chB = channel({ id: "chB", type: "WHATSAPP", market: "JO", displayName: "+962 79 123 4567" });
    const D1 = "2026-12-01T08:00:00Z";
    // c1: ردّ ذكاء بعد 40ث + طلب · c2: ردّ الصفحة مباشرة بعد 120ث · c3: ردّنا + صداه (mid مطابق) = رد نظام
    const c1 = conv({ ch: chA, at: D1 });
    msg({ c: c1, dir: "OUTBOUND", sender: "AI", at: "2026-12-01T08:00:40Z", mid: "m.c1" });
    order(c1, "SKU-1001", "p1");
    const c2 = conv({ ch: chA, at: "2026-12-01T08:10:00Z" });
    echo(c2, "m.page.c2", "2026-12-01T08:12:00Z");
    const c3 = conv({ ch: chA, at: "2026-12-01T08:20:00Z" });
    msg({ c: c3, dir: "OUTBOUND", sender: "HUMAN", at: "2026-12-01T08:20:20Z", mid: "m.ours3" });
    echo(c3, "m.ours3", "2026-12-01T08:20:21Z");
    // c4: ما انردّ عليها نهائيًا
    const c4 = conv({ ch: chA, at: "2026-12-01T08:30:00Z" });
    // c5: ردّنا أول ثم الصفحة بعدين = آخر رد من برّا
    const c5 = conv({ ch: chA, at: "2026-12-01T08:40:00Z" });
    msg({ c: c5, dir: "OUTBOUND", sender: "AI", at: "2026-12-01T08:40:10Z", mid: "m.c5" });
    echo(c5, "m.page.c5", "2026-12-01T08:50:00Z");
    // c6: ملاحظة داخلية + رسالة حملة = مش رد
    const c6 = conv({ ch: chA, at: "2026-12-01T08:50:00Z" });
    msg({ c: c6, dir: "OUTBOUND", sender: "HUMAN", at: "2026-12-01T08:51:00Z", note: true });
    msg({ c: c6, dir: "OUTBOUND", sender: "AI", at: "2026-12-01T08:52:00Z", senderId: "campaign-system" });
    // c7: رسالتنا بجزئين — صدى الجزء التاني (mid بالـmetadata) = رسالتنا مش من برّا
    const c7 = conv({ ch: chA, at: "2026-12-01T09:00:00Z" });
    msg({ c: c7, dir: "OUTBOUND", sender: "AI", at: "2026-12-01T09:00:15Z", mid: "m.c7a", meta: { secondExternalMessageId: "m.second7" } });
    echo(c7, "m.second7", "2026-12-01T09:00:16Z");
    // يتجاهلهم: محذوفة · مساحة تانية · خارج المدى
    conv({ ch: chA, at: D1, deleted: true });
    const other = conv({ ws: WS_B, ch: "chZ", at: D1 });
    msg({ ws: WS_B, c: other, dir: "OUTBOUND", sender: "AI", at: "2026-12-01T08:00:05Z" });
    conv({ ch: chA, at: "2026-12-05T08:00:00Z" });
    // يوم 12-02 محلي: انفتحت 12-01 22:30 UTC = 12-02 00:30 بعمّان
    const c9 = conv({ ch: chA, at: "2026-12-01T22:30:00Z" });
    // واتساب JO: ردّ موظف بعد 30ث
    const c10 = conv({ ch: chB, at: "2026-12-01T10:00:00Z" });
    msg({ c: c10, dir: "OUTBOUND", sender: "HUMAN", at: "2026-12-01T10:00:30Z" });
    return { c1, c2, c3, c4, c5, c6, c7, c9, c10 };
  }

  it("خلايا اليوم × الدولة × القناة × الصفحة بالتعريفات المكتوبة", async () => {
    await seed();
    const body = await json(await call(await cmdToken()));
    expect(body.system).toBe("replies");
    expect(body.version).toBe("v1");
    expect(body.range).toEqual({ from: "2026-12-01", to: "2026-12-03" });
    expect(body.generated_at).toMatch(/\+0[23]:00$|\+02:00$/);
    const rows: Row[] = body.data.conversations_daily;
    const sy = rows.find((r) => r.date === "2026-12-01" && r.channel === "messenger")!;
    // c1..c7 = 7 مفتوحة · نظام: c1 c3 c7 · برّا: c2 c5 · طلب: c1 · وسيط (40,120,20,10,15)ث = 20
    expect(sy).toEqual({ date: "2026-12-01", country: "SY", channel: "messenger", page: "Zaki Shop SY", opened: 7, answered_in_system: 3, answered_outside: 2, to_order: 1, median_first_reply_sec: 20 });
    // واتساب JO: اسم الصفحة فيه شكل هاتف ← وسم معتم، مش الرقم
    const jo = rows.find((r) => r.channel === "whatsapp")!;
    expect(jo).toMatchObject({ date: "2026-12-01", country: "JO", opened: 1, answered_in_system: 1, answered_outside: 0, to_order: 0, median_first_reply_sec: 30 });
    expect(jo.page).toMatch(/^ch_[a-p]{8}$/);
    // اليوم بتوقيت المساحة (عمّان) مش UTC
    const next = rows.find((r) => r.date === "2026-12-02")!;
    expect(next).toMatchObject({ channel: "messenger", opened: 1, answered_in_system: 0, answered_outside: 0, median_first_reply_sec: null });
    expect(rows).toHaveLength(3);
    // مرتّب بالتاريخ
    expect(rows.map((r) => r.date)).toEqual([...rows.map((r) => r.date)].sort());
    // المحذوفة والمساحة التانية وخارج المدى ما بتنحسب
    expect(rows.reduce((n, r) => n + r.opened, 0)).toBe(9);
  });

  it("«آخر رد بيحكم» والاتنين ما بيتقاطعوا، وصدى رسالتنا (mid أول أو تاني) مش «من برّا»", async () => {
    await seed();
    const rows: Row[] = (await json(await call(await cmdToken()))).data.conversations_daily;
    for (const r of rows) expect(r.answered_in_system + r.answered_outside).toBeLessThanOrEqual(r.opened);
    const sy = rows.find((r) => r.channel === "messenger" && r.date === "2026-12-01")!;
    expect(sy.answered_outside).toBe(2); // c2 + c5 فقط؛ c3 وc7 صدى رسائلنا
  });

  it("answered_outside_since = أول صدى مسجّل بتوقيت المساحة، والقنوات المقاسة ماسنجر، وnull بلا صدى", async () => {
    const t = await cmdToken();
    expect((await json(await call(t))).data).toMatchObject({ answered_outside_since: null, answered_outside_channels: ["messenger"] });
    await seed();
    const body = await json(await call(t));
    expect(body.data.answered_outside_since).toBe("2026-12-01");
    expect(body.data.truncated).toBe(false);
  });

  it("مدى بلا محادثات = قوائم فاضية (200) مش خطأ", async () => {
    await seed();
    const body = await json(await call(await cmdToken(), "from=2026-11-01&to=2026-11-03"));
    expect(body.data.conversations_daily).toEqual([]);
    expect(body.data.objections).toEqual([]);
  });

  it("عزل المساحات: توكن مساحة تانية بيشوف مساحته بس", async () => {
    await seed();
    const tb = await cmdToken({ userId: "ob", workspaceId: WS_B });
    const body = await json(await call(tb));
    // مساحة B عندها محادثة وحدة بس (قناتها chZ مش موجودة بالبذرة)، ولا شي من مساحة A.
    expect(body.data.conversations_daily.reduce((n: number, r: Row) => n + r.opened, 0)).toBe(1);
    expect(body.data.conversations_daily.every((r: Row) => r.channel === "web" && r.country === null)).toBe(true);
    expect(JSON.stringify(body)).not.toContain("Zaki Shop SY");
    expect(body.data.answered_outside_since).toBeNull(); // صدى مساحة A ما بيتسرّب
  });
});

describe("الاعتراضات: التصنيف الموجود بس، بلا موديل وبلا نص", () => {
  it("مرة وحدة لكل تسمية بكل محادثة، على أول منتج بطلبها/مسودتها، وبلا منتج = null", async () => {
    const chA = channel({ id: "chA" });
    const a = conv({ ch: chA, at: "2026-12-01T08:00:00Z", text: "السعر غالي" });
    msg({ c: a, dir: "INBOUND", sender: "CUSTOMER", at: "2026-12-01T08:05:00Z", text: "غالي كتير" }); // نفس التسمية ثاني مرة = ما بتتكرر
    order(a, "SKU-1001", "p1");
    const b = conv({ ch: chA, at: "2026-12-01T09:00:00Z", text: "بفكر وبعدين برد" });
    stores().orderDraft.push({ id: "d1", workspaceId: WS, conversationId: b, productId: "p2", items: [], createdAt: T("2026-12-01T09:01:00Z") });
    stores().product.push({ id: "p2", workspaceId: WS, sku: "SKU-2002", name: "منتج" });
    const c = conv({ ch: chA, at: "2026-12-01T10:00:00Z", text: `الفرق بين النوعين؟ ${SECRET_TEXT}` });
    conv({ ch: chA, at: "2026-12-01T11:00:00Z", text: "مرحبا شو عندكم" }); // ما فيه اعتراض
    void c;
    const body = await json(await call(await cmdToken()));
    expect(body.data.objections).toEqual(
      expect.arrayContaining([
        { product: "SKU-1001", label: "PRICE_HIGH", count: 1 },
        { product: "SKU-2002", label: "HESITANT", count: 1 },
        { product: null, label: "COMPARISON", count: 1 },
      ])
    );
    expect(body.data.objections).toHaveLength(3);
    expect(body.data.objections_basis).toMatch(/no model call/);
  });

  it("بلا ولا اعتراض بالنص = قائمة فاضية (مش تقدير ولا نداء موديل)", async () => {
    const chA = channel({ id: "chA" });
    conv({ ch: chA, at: "2026-12-01T08:00:00Z", text: "مرحبا" });
    const body = await json(await call(await cmdToken()));
    expect(body.data.objections).toEqual([]);
    expect(body.data.conversations_daily).toHaveLength(1);
  });

  it("ما في أي نداء شبكة/موديل (fetch) أثناء الحساب", async () => {
    const chA = channel({ id: "chA" });
    conv({ ch: chA, at: "2026-12-01T08:00:00Z", text: "السعر غالي" });
    const spy = vi.spyOn(globalThis, "fetch");
    await call(await cmdToken());
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe("ولا بيانات شخصية بأي حقل", () => {
  const ALLOWED_KEYS = new Set([
    "system", "version", "generated_at", "range", "from", "to", "data",
    "conversations_daily", "objections", "answered_outside_since", "answered_outside_channels", "objections_basis", "truncated",
    "date", "country", "channel", "page", "opened", "answered_in_system", "answered_outside", "to_order", "median_first_reply_sec",
    "product", "label", "count",
  ]);
  const keysOf = (v: unknown, out = new Set<string>()): Set<string> => {
    if (Array.isArray(v)) v.forEach((x) => keysOf(x, out));
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) { out.add(k); keysOf(x, out); }
    return out;
  };

  it("مفاتيح الرد كلها من القائمة المسموحة (ما في name/phone/psid/text/address…) وحارس البيانات نظيف", async () => {
    const chA = channel({ id: "chA", displayName: "متجر 0791234567" });
    const a = conv({ ch: chA, at: "2026-12-01T08:00:00Z", text: `السعر غالي ${SECRET_TEXT}` });
    msg({ c: a, dir: "OUTBOUND", sender: "AI", at: "2026-12-01T08:00:30Z", text: "ردّ فيه عنوان شارع الثورة", mid: "m.1" });
    echo(a, "m.page", "2026-12-01T08:01:00Z");
    order(a, "SKU-1001", "p1");
    stores().customer.push({ id: "cu1", workspaceId: WS, name: "أبو خالد", phone: PHONE });
    const body = await json(await call(await cmdToken()));
    const unexpected = [...keysOf(body)].filter((k) => !ALLOWED_KEYS.has(k));
    expect(unexpected).toEqual([]);
    expect(findPii(body)).toEqual([]);
    const dump = JSON.stringify(body);
    for (const secret of [PHONE, PSID, "أبو خالد", "شارع الثورة", "رقمي", "السعر غالي", "m.page", "m.1"]) expect(dump, secret).not.toContain(secret);
  });

  it("اسم صفحة فيه رقم/إيميل = وسم معتم، واسم عادي بيمر", () => {
    expect(safeLabel("Zaki Shop SY", "ch", "id1")).toBe("Zaki Shop SY");
    expect(safeLabel("متجر زكي", "ch", "id1")).toBe("متجر زكي");
    for (const bad of ["0791234567", "+962 79 123 4567", "٠٧٩١٢٣٤٥٦٧", "shop@example.com", "WA 962-79-123-4567"]) {
      expect(safeLabel(bad, "ch", "id1"), bad).toMatch(/^ch_[a-p]{8}$/);
    }
    expect(safeLabel("", "ch", "id1")).toMatch(/^ch_[a-p]{8}$/);
    expect(safeLabel(null, "ch", "id1")).toBe(safeLabel(undefined, "ch", "id1"));
  });
});
