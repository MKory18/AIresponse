import { median } from "@/core/analytics/time";
import { AppError } from "@/core/errors";
import { childLogger } from "@/core/logger";
import type { Db } from "@/modules/customers/service";
import { classifyObjection } from "@/modules/sales/plan-builder";
import { channelKey, dateInZone, isoInZone, opaqueTag } from "./format";
import { assertNoPii, redactContacts } from "./pii-guard";

/**
 * Command — لقطة مركز القيادة (`GET /api/v1/command/snapshot` · صلاحية `command.read` · عقد `replies-command.v1`).
 * قراءة بس · **أعداد بس**: ولا نص رسالة ولا اسم زبون ولا PSID ولا رقم بأي حقل (والحارس `assertNoPii` بآخر الطريق).
 *
 * التعريفات (ثابتة ومكتوبة — نفسها بـ `contracts/replies-command.v1/README.md`):
 * - اليوم = يوم **فتح** المحادثة (`Conversation.createdAt`) بتوقيت المساحة. كل محادثة بتنحسب مرة وحدة.
 * - opened: محادثات انفتحت باليوم (غير محذوفة).
 * - الرد الحقيقي = رسالة صادرة AI/HUMAN، مش ملاحظة داخلية ولا رسالة حملة، **أو** ردّ طلع من الصفحة مباشرة (PageEcho
 *   مش من إرسالنا). القرار بـ«آخر رد»: مصدره نظامنا ← answered_in_system · الصفحة مباشرة ← answered_outside.
 *   الاتنين ما بيتقاطعوا؛ opened − answered_in_system − answered_outside = ما انردّ عليها (وهي مفتوحة وبلا قياس قبل).
 * - to_order: محادثات انفتحت باليوم وإلها طلب مسجّل (أي حالة) — المسودة لحالها مش طلب.
 * - median_first_reply_sec: وسيط (أول رد من أي مصدر − أول رسالة زبون) بالثواني للمحادثات اللي انردّ عليها. null = ما في عيّنة.
 * - objections: التصنيف الموجود بالنظام `classifyObjection` (كلمات مفتاحية حتمية — بلا أي موديل) على رسائل الزبون
 *   جوّا الخادم. المحادثة بتنحسب مرة وحدة لكل تسمية، على أول منتج بمسودتها/طلبها (بلا منتج = null). النص ما بيطلع ولا بينحفظ.
 * - الحالة «كما بوقت الطلب» (generated_at): رد جه بعد نهاية المدى على محادثة انفتحت داخله بينحسب.
 */

const log = childLogger("integrations.command");

export const COMMAND_MAX_DAYS = 92;
const MAX_CONVERSATIONS = 20_000;
const MAX_MESSAGES = 200_000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const REPLY_SENDERS = ["AI", "HUMAN"];
export const OBJECTIONS_BASIS = "keyword_classifier_v1: deterministic Arabic keywords on customer messages inside the server; no model call; one count per conversation per label";
/** صدى الصفحة بينلتقط للماسنجر بس (فيسبوك). إنستغرام/واتساب/تيليغرام/تيك توك: ما في قياس بعد. */
export const ANSWERED_OUTSIDE_CHANNELS = ["messenger"] as const;

export interface CommandConversationDaily {
  date: string;
  country: string | null;
  channel: string;
  page: string;
  opened: number;
  answered_in_system: number;
  answered_outside: number;
  to_order: number;
  median_first_reply_sec: number | null;
}
export interface CommandObjection {
  product: string | null;
  label: string;
  count: number;
}
export interface CommandSnapshot {
  system: "replies";
  version: "v1";
  generated_at: string;
  range: { from: string; to: string };
  data: {
    conversations_daily: CommandConversationDaily[];
    objections: CommandObjection[];
    /** من أي تاريخ صدى الصفحة مسجّل (null = ما في صدى). قبله answered_outside = «غير مقاس» مش صفر. */
    answered_outside_since: string | null;
    answered_outside_channels: readonly string[];
    objections_basis: string;
    /** true = وصلنا سقف المحادثات/الرسائل والأرقام ناقصة (بيرجع بالرد بدل ما يكذب بصمت). */
    truncated: boolean;
  };
}

function bad(message: string, details: unknown[] = []): AppError {
  return new AppError(message, 400, "VALIDATION_FAILED", details);
}
const validDate = (s: string): boolean => {
  if (!DATE_RE.test(s)) return false;
  const ms = Date.parse(`${s}T00:00:00Z`);
  // 2026-13-01 / 2026-02-30: Date.parse يرجّع NaN أو يلفّ لتاريخ تاني — الاتنين مرفوضين (400 مش 500).
  return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 10) === s;
};
const dayDiff = (a: string, b: string): number => Math.round((Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86_400_000);

/** from/to مطلوبين (شامل الطرفين) · to ≥ from · بحد أقصى 92 يوم (400 VALIDATION_FAILED). */
export function parseCommandRange(q: { from: string | null; to: string | null }): { from: string; to: string } {
  const from = (q.from ?? "").trim();
  const to = (q.to ?? "").trim();
  const details: Array<{ path: string; message: string }> = [];
  if (!from || !validDate(from)) details.push({ path: "from", message: "required YYYY-MM-DD" });
  if (!to || !validDate(to)) details.push({ path: "to", message: "required YYYY-MM-DD" });
  if (details.length) throw bad("from وto مطلوبين بصيغة YYYY-MM-DD", details);
  if (dayDiff(to, from) < 0) throw bad("to قبل from", [{ path: "to", message: "before from" }]);
  if (dayDiff(to, from) + 1 > COMMAND_MAX_DAYS) throw bad(`المدى أكبر من ${COMMAND_MAX_DAYS} يوم`, [{ path: "to", message: `at most ${COMMAND_MAX_DAYS} days` }]);
  return { from, to };
}

/** تسمية آمنة للخروج: نص فيه شكل هاتف/إيميل بينبدل بوسم معتم — الحارس ما بيمنع الباب كله بسبب اسم صفحة. */
export function safeLabel(raw: string | null | undefined, kind: string, id: string): string {
  const v = (raw ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
  if (!v || redactContacts(v) !== v || /\d{7,}/.test(v.replace(/[\s\-.()]/g, ""))) return `${kind}_${opaqueTag(kind, id, 8)}`;
  return v;
}

type Conv = { id: string; channelId: string; createdAt: Date | string };
type Chan = { id: string; type: string; market: string | null; displayName: string };
type Msg = { conversationId: string; direction: string; senderType: string; createdAt: Date | string; text?: string | null; externalMessageId: string | null; metadata: unknown };

const ts = (v: Date | string): number => new Date(v).getTime();

/** كل مراجع رسائلنا الصادرة (الرسالة الأولى + الجزء التاني/الصورة) — صدى الصفحة المطابق إلها = رسالتنا مش «من برّا». */
function ourMids(m: Msg): string[] {
  const out: string[] = [];
  if (m.externalMessageId) out.push(m.externalMessageId);
  const md = (m.metadata ?? {}) as Record<string, unknown>;
  for (const k of ["secondExternalMessageId", "part1MessageId"]) if (typeof md[k] === "string") out.push(md[k] as string);
  return out;
}

export async function computeCommandSnapshot(
  db: Db,
  workspaceId: string,
  query: { from: string | null; to: string | null },
  now = new Date()
): Promise<CommandSnapshot> {
  const range = parseCommandRange(query);
  const ws = (await db.workspace.findUnique({ where: { id: workspaceId }, select: { timezone: true } })) as { timezone?: string } | null;
  const tz = ws?.timezone ?? "UTC";

  // نافذة آمنة بتغطي أي منطقة زمنية (±14 ساعة) ثم الفلترة النهائية باليوم المحلي.
  const lo = new Date(Date.parse(`${range.from}T00:00:00Z`) - 14 * 3600_000);
  const hi = new Date(Date.parse(`${range.to}T00:00:00Z`) + 24 * 3600_000 + 14 * 3600_000);
  const rawConvs = (await db.conversation.findMany({
    where: { workspaceId, deletedAt: null, createdAt: { gte: lo, lte: hi } },
    select: { id: true, channelId: true, createdAt: true },
    orderBy: { createdAt: "asc" },
    take: MAX_CONVERSATIONS,
  })) as Conv[];
  let truncated = rawConvs.length >= MAX_CONVERSATIONS;
  const dateOf = new Map<string, string>();
  const convs = rawConvs.filter((c) => {
    const d = dateInZone(new Date(c.createdAt), tz);
    if (d < range.from || d > range.to) return false;
    dateOf.set(c.id, d);
    return true;
  });

  const echoSinceRow = (await db.pageEcho.findFirst({ where: { workspaceId }, orderBy: { sentAt: "asc" }, select: { sentAt: true } })) as { sentAt: Date | string } | null;
  const answeredOutsideSince = echoSinceRow ? dateInZone(new Date(echoSinceRow.sentAt), tz) : null;

  const empty = (): CommandSnapshot => ({
    system: "replies",
    version: "v1",
    generated_at: isoInZone(now, tz),
    range,
    data: {
      conversations_daily: [],
      objections: [],
      answered_outside_since: answeredOutsideSince,
      answered_outside_channels: ANSWERED_OUTSIDE_CHANNELS,
      objections_basis: OBJECTIONS_BASIS,
      truncated,
    },
  });
  if (convs.length === 0) return empty();

  const ids = convs.map((c) => c.id);
  const channelIds = [...new Set(convs.map((c) => c.channelId))];
  const [channels, msgs, echoes, orders, drafts] = await Promise.all([
    db.channel.findMany({ where: { id: { in: channelIds } }, select: { id: true, type: true, market: true, displayName: true } }) as Promise<Chan[]>,
    db.message.findMany({
      where: {
        workspaceId,
        conversationId: { in: ids },
        deletedAt: null,
        isNote: false,
        OR: [{ senderType: "CUSTOMER" }, { senderType: { in: REPLY_SENDERS }, direction: "OUTBOUND", OR: [{ senderId: null }, { senderId: { not: "campaign-system" } }] }],
      } as never,
      select: { conversationId: true, direction: true, senderType: true, createdAt: true, text: true, externalMessageId: true, metadata: true },
      orderBy: { createdAt: "asc" },
      take: MAX_MESSAGES,
    }) as Promise<Msg[]>,
    db.pageEcho.findMany({
      where: { workspaceId, conversationId: { in: ids } },
      select: { conversationId: true, externalMessageId: true, sentAt: true },
      take: MAX_MESSAGES,
    }) as Promise<Array<{ conversationId: string; externalMessageId: string; sentAt: Date | string }>>,
    db.order.findMany({ where: { workspaceId, conversationId: { in: ids } }, select: { id: true, conversationId: true, createdAt: true }, orderBy: { createdAt: "asc" } }) as Promise<
      Array<{ id: string; conversationId: string; createdAt: Date | string }>
    >,
    db.orderDraft.findMany({ where: { workspaceId, conversationId: { in: ids } }, select: { conversationId: true, productId: true, items: true, createdAt: true }, orderBy: { createdAt: "asc" } }) as Promise<
      Array<{ conversationId: string; productId: string | null; items: unknown; createdAt: Date | string }>
    >,
  ]);
  if (msgs.length >= MAX_MESSAGES) truncated = true;
  const chanById = new Map(channels.map((c) => [c.id, c]));

  const byConv = new Map<string, Msg[]>();
  const ours = new Set<string>();
  for (const m of msgs) {
    (byConv.get(m.conversationId) ?? byConv.set(m.conversationId, []).get(m.conversationId)!).push(m);
    if (m.direction === "OUTBOUND") for (const mid of ourMids(m)) ours.add(mid);
  }
  const outsideBy = new Map<string, number[]>();
  for (const e of echoes) {
    if (ours.has(e.externalMessageId)) continue; // صدى رسالتنا نحنا
    (outsideBy.get(e.conversationId) ?? outsideBy.set(e.conversationId, []).get(e.conversationId)!).push(ts(e.sentAt));
  }

  type Cell = { date: string; country: string | null; channel: string; page: string; opened: number; inSystem: number; outside: number; toOrder: number; firstReplySec: number[] };
  const cells = new Map<string, Cell>();
  const withOrder = new Set(orders.map((o) => o.conversationId));
  const convInfo = new Map<string, { cell: Cell }>();

  for (const c of convs) {
    const ch = chanById.get(c.channelId);
    const date = dateOf.get(c.id)!;
    const country = ch?.market ? safeLabel(ch.market, "market", c.channelId) : null;
    const channel = channelKey(ch?.type);
    const page = safeLabel(ch?.displayName, "ch", c.channelId);
    const key = JSON.stringify([date, country, channel, page]);
    const cell = cells.get(key) ?? { date, country, channel, page, opened: 0, inSystem: 0, outside: 0, toOrder: 0, firstReplySec: [] };
    cells.set(key, cell);
    convInfo.set(c.id, { cell });
    cell.opened += 1;
    if (withOrder.has(c.id)) cell.toOrder += 1;

    const list = byConv.get(c.id) ?? [];
    const firstInbound = list.find((m) => m.direction === "INBOUND");
    const t0 = firstInbound ? ts(firstInbound.createdAt) : null;
    const sys = list.filter((m) => m.direction === "OUTBOUND" && REPLY_SENDERS.includes(m.senderType)).map((m) => ts(m.createdAt));
    const out = outsideBy.get(c.id) ?? [];
    const all = [...sys.map((t) => ({ t, outside: false })), ...out.map((t) => ({ t, outside: true }))].sort((a, b) => a.t - b.t || (a.outside ? -1 : 1));
    if (all.length === 0) continue;
    // «آخر رد بيحكم»: تعادل بالوقت = النظام.
    const last = all[all.length - 1];
    if (last.outside) cell.outside += 1;
    else cell.inSystem += 1;
    if (t0 !== null) {
      const first = all.find((r) => r.t >= t0);
      if (first) cell.firstReplySec.push((first.t - t0) / 1000);
    }
  }

  const conversations_daily: CommandConversationDaily[] = [...cells.values()]
    .map((c) => {
      const m = median(c.firstReplySec);
      return {
        date: c.date,
        country: c.country,
        channel: c.channel,
        page: c.page,
        opened: c.opened,
        answered_in_system: c.inSystem,
        answered_outside: c.outside,
        to_order: c.toOrder,
        median_first_reply_sec: m === null ? null : Math.round(m),
      };
    })
    .sort((a, b) => (a.date === b.date ? `${a.country}|${a.channel}|${a.page}`.localeCompare(`${b.country}|${b.channel}|${b.page}`) : a.date < b.date ? -1 : 1));

  // ── الاعتراضات: التصنيف الموجود (حتمي · بلا موديل) على نص الزبون جوّا الخادم — النص ما بيطلع ──
  const labelsByConv = new Map<string, Set<string>>();
  for (const m of msgs) {
    if (m.direction !== "INBOUND" || m.senderType !== "CUSTOMER" || !m.text) continue;
    const label = classifyObjection(m.text);
    if (label) (labelsByConv.get(m.conversationId) ?? labelsByConv.set(m.conversationId, new Set()).get(m.conversationId)!).add(label);
  }
  const objections = await countObjections(db, { labelsByConv, orders, drafts });

  const snapshot: CommandSnapshot = {
    system: "replies",
    version: "v1",
    generated_at: isoInZone(now, tz),
    range,
    data: {
      conversations_daily,
      objections,
      answered_outside_since: answeredOutsideSince,
      answered_outside_channels: ANSWERED_OUTSIDE_CHANNELS,
      objections_basis: OBJECTIONS_BASIS,
      truncated,
    },
  };
  // سور أخير: أي شيء يشبه هاتف/إيميل/مفتاح شخصي = رفض الرد كله (500) بدل تسريبه.
  try {
    assertNoPii(snapshot);
  } catch (err) {
    log.error({ workspaceId, err }, "command_snapshot_pii_blocked");
    throw new AppError("Command snapshot blocked by PII guard", 500, "INTERNAL");
  }
  return snapshot;
}

/** المنتج = رمز المنتج (SKU) لأول منتج بطلب/مسودة المحادثة؛ بلا منتج = null. */
async function countObjections(
  db: Db,
  input: {
    labelsByConv: Map<string, Set<string>>;
    orders: Array<{ id: string; conversationId: string; createdAt: Date | string }>;
    drafts: Array<{ conversationId: string; productId: string | null; items: unknown; createdAt: Date | string }>;
  }
): Promise<CommandObjection[]> {
  if (input.labelsByConv.size === 0) return [];
  const convIds = new Set(input.labelsByConv.keys());
  const firstProductId = new Map<string, string>();
  const orderIdToConv = new Map<string, string>();
  const orderIds: string[] = [];
  for (const o of input.orders) if (convIds.has(o.conversationId)) { orderIdToConv.set(o.id, o.conversationId); orderIds.push(o.id); }
  const items = orderIds.length
    ? ((await db.orderItem.findMany({ where: { orderId: { in: orderIds } }, select: { orderId: true, productId: true, skuSnapshot: true, createdAt: true }, orderBy: { createdAt: "asc" } })) as Array<{
        orderId: string;
        productId: string;
        skuSnapshot: string;
        createdAt: Date | string;
      }>)
    : [];
  const skuByProduct = new Map<string, string>();
  for (const it of items) {
    const conv = orderIdToConv.get(it.orderId);
    if (conv && !firstProductId.has(conv)) firstProductId.set(conv, it.productId);
    if (it.skuSnapshot) skuByProduct.set(it.productId, it.skuSnapshot);
  }
  for (const d of input.drafts) {
    if (!convIds.has(d.conversationId) || firstProductId.has(d.conversationId)) continue;
    const arr = Array.isArray(d.items) ? (d.items as Array<{ productId?: string }>) : [];
    const pid = d.productId ?? arr.find((x) => typeof x?.productId === "string")?.productId;
    if (pid) firstProductId.set(d.conversationId, pid);
  }
  const missing = [...new Set(firstProductId.values())].filter((p) => !skuByProduct.has(p));
  if (missing.length) {
    const prods = (await db.product.findMany({ where: { id: { in: missing } }, select: { id: true, sku: true } })) as Array<{ id: string; sku: string }>;
    for (const p of prods) skuByProduct.set(p.id, p.sku);
  }

  const counts = new Map<string, CommandObjection>();
  for (const [conv, labels] of input.labelsByConv) {
    const pid = firstProductId.get(conv);
    const sku = pid ? skuByProduct.get(pid) : undefined;
    const product = sku ? safeLabel(sku, "prod", pid!) : null;
    for (const label of labels) {
      const key = `${product ?? ""}\u0000${label}`;
      const row = counts.get(key) ?? { product, label, count: 0 };
      row.count += 1;
      counts.set(key, row);
    }
  }
  return [...counts.values()].sort((a, b) => b.count - a.count || `${a.product}|${a.label}`.localeCompare(`${b.product}|${b.label}`));
}
