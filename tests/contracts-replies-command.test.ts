/**
 * حارس عقد replies-command.v1 (مركز القيادة ← سيستم 7): المثال الحرفي + المخطط بـ `contracts/replies-command.v1/`
 * هم الأصل. الاختبار بيفحص **المثال** و**الرد الحي** للمسار على نفس المخطط — فأي تغيير بشكل الرد يكسر هون
 * (أحمر بالـCI) قبل ما يكسر مركز القيادة. v1 ما بينكسر: حقل جديد = اختياري جوّا `data` + تحديث المثال والمخطط.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { clearRateLimitMemory } from "@/core/api/rate-limit";
import type { Db } from "@/modules/customers/service";
import { createIntegrationToken } from "@/modules/integrations/tokens";
import { findPii } from "@/modules/integrations/pii-guard";
import { OBJECTIONS_BASIS, ANSWERED_OUTSIDE_CHANNELS } from "@/modules/integrations/command-snapshot";
import { OBJECTION_TOPICS } from "@/modules/sales/plan-schemas";
import { GET as snapshotGET } from "@/app/api/v1/command/snapshot/route";
import { NAV_GROUPS } from "@/lib/nav-model";

vi.mock("@/core/db/prisma", async () => {
  const { createFakeDb } = await import("./helpers/inmemory-db");
  const db = createFakeDb();
  (globalThis as Record<string, unknown>).__cmdContractDb = db;
  return { prisma: db };
});

type Row = Record<string, any>;
type FakeDb = ReturnType<typeof import("./helpers/inmemory-db").createFakeDb>;
const db = () => (globalThis as Record<string, unknown>).__cmdContractDb as FakeDb;
const stores = () => db()._stores as Record<string, Row[]>;

const DIR = join(process.cwd(), "contracts", "replies-command.v1");
const read = (f: string): string => readFileSync(join(DIR, f), "utf8");
const schema = JSON.parse(read("snapshot.schema.json")) as Row;
const example = JSON.parse(read("snapshot.example.json")) as Row;

/** مدقق مخطط صغير بالمجموعة الفرعية اللي بيستعملها العقد: type (مفرد/مصفوفة) · enum · pattern · minimum · properties · required · additionalProperties:false · items. */
function validate(value: unknown, sch: Row, path = "$", errs: string[] = []): string[] {
  const typeOk = (t: string): boolean =>
    t === "null" ? value === null : t === "array" ? Array.isArray(value) : t === "integer" ? Number.isInteger(value) : t === "object" ? typeof value === "object" && value !== null && !Array.isArray(value) : typeof value === t;
  if (sch.enum && !sch.enum.includes(value)) errs.push(`${path}: not in enum ${JSON.stringify(sch.enum)} (got ${JSON.stringify(value)})`);
  if (sch.type) {
    const types: string[] = Array.isArray(sch.type) ? sch.type : [sch.type];
    if (!types.some(typeOk)) {
      errs.push(`${path}: expected ${types.join("|")} (got ${JSON.stringify(value)})`);
      return errs;
    }
  }
  if (typeof value === "string" && sch.pattern && !new RegExp(sch.pattern).test(value)) errs.push(`${path}: pattern ${sch.pattern}`);
  if (typeof value === "number" && sch.minimum !== undefined && value < sch.minimum) errs.push(`${path}: < ${sch.minimum}`);
  if (Array.isArray(value) && sch.items) value.forEach((v, i) => validate(v, sch.items, `${path}[${i}]`, errs));
  if (value && typeof value === "object" && !Array.isArray(value) && sch.properties) {
    const o = value as Row;
    for (const r of sch.required ?? []) if (!(r in o)) errs.push(`${path}.${r}: missing`);
    for (const [k, v] of Object.entries(o)) {
      if (sch.properties[k]) validate(v, sch.properties[k], `${path}.${k}`, errs);
      else if (sch.additionalProperties === false) errs.push(`${path}.${k}: unexpected field`);
    }
  }
  return errs;
}

describe("المخطط والمثال الحرفي", () => {
  it("المثال الذهبي بيطابق المخطط", () => {
    expect(validate(example, schema)).toEqual([]);
  });

  it("المدقق فعلًا بيمسك الانحراف (حقل ناقص · زيادة · نوع غلط · قناة/تسمية مجهولة)", () => {
    const clone = (): Row => JSON.parse(JSON.stringify(example));
    const miss = clone();
    delete miss.data.conversations_daily[0].answered_outside;
    expect(validate(miss, schema).join()).toMatch(/answered_outside: missing/);
    const extra = clone();
    extra.data.conversations_daily[0].customer_name = "x";
    expect(validate(extra, schema).join()).toMatch(/unexpected field/);
    const wrongType = clone();
    wrongType.data.conversations_daily[0].opened = "42";
    expect(validate(wrongType, schema).join()).toMatch(/expected integer/);
    const badChannel = clone();
    badChannel.data.conversations_daily[0].channel = "sms";
    expect(validate(badChannel, schema).join()).toMatch(/not in enum/);
    const badLabel = clone();
    badLabel.data.objections[0].label = "FREE_TEXT";
    expect(validate(badLabel, schema).join()).toMatch(/not in enum/);
  });

  it("المثال نفسه بلا بيانات شخصية، ومطابق لثوابت الكود", () => {
    expect(findPii(example)).toEqual([]);
    expect(example.data.objections_basis).toBe(OBJECTIONS_BASIS);
    expect(example.data.answered_outside_channels).toEqual([...ANSWERED_OUTSIDE_CHANNELS]);
    expect(schema.properties.data.properties.objections.items.properties.label.enum).toEqual([...OBJECTION_TOPICS]);
  });

  it("الغلاف حرفيًا من المهمة: system · version · generated_at · range · data وبـdata الحقلين المطلوبين", () => {
    expect(Object.keys(example).sort()).toEqual(["data", "generated_at", "range", "system", "version"]);
    expect(Object.keys(example.data.conversations_daily[0]).sort()).toEqual(
      ["answered_in_system", "answered_outside", "channel", "country", "date", "median_first_reply_sec", "opened", "page", "to_order"]
    );
    expect(Object.keys(example.data.objections[0]).sort()).toEqual(["count", "label", "product"]);
  });
});

describe("الرد الحي بيطابق العقد", () => {
  beforeEach(() => {
    for (const k of Object.keys(stores())) stores()[k].length = 0;
    stores().workspace.push({ id: "ws-c", name: "Z", slug: "z", timezone: "Asia/Amman", integrationSettings: {} });
    clearRateLimitMemory();
  });

  async function live(seed: boolean): Promise<Row> {
    if (seed) {
      stores().channel.push({ id: "ch1", workspaceId: "ws-c", type: "FACEBOOK", status: "CONNECTED", displayName: "Zaki Shop SY", market: "SY" });
      stores().channel.push({ id: "ch2", workspaceId: "ws-c", type: "WHATSAPP", status: "CONNECTED", displayName: "Zaki WA", market: null });
      stores().conversation.push(
        { id: "c1", workspaceId: "ws-c", customerId: "u1", channelId: "ch1", channelConversationId: "p1", status: "OPEN", createdAt: new Date("2026-12-01T08:00:00Z"), deletedAt: null },
        { id: "c2", workspaceId: "ws-c", customerId: "u2", channelId: "ch2", channelConversationId: "p2", status: "OPEN", createdAt: new Date("2026-12-01T08:00:00Z"), deletedAt: null }
      );
      stores().message.push(
        { id: "m1", workspaceId: "ws-c", conversationId: "c1", senderType: "CUSTOMER", senderId: null, direction: "INBOUND", isNote: false, deletedAt: null, createdAt: new Date("2026-12-01T08:00:00Z"), text: "غالي", externalMessageId: null, metadata: {} },
        { id: "m2", workspaceId: "ws-c", conversationId: "c2", senderType: "CUSTOMER", senderId: null, direction: "INBOUND", isNote: false, deletedAt: null, createdAt: new Date("2026-12-01T08:00:00Z"), text: "مرحبا", externalMessageId: null, metadata: {} }
      );
      stores().pageEcho.push({ id: "e1", workspaceId: "ws-c", channelId: "ch1", conversationId: "c1", externalMessageId: "m.p", appId: null, sentAt: new Date("2026-12-01T08:03:00Z"), createdAt: new Date() });
    }
    const t = (await createIntegrationToken(db() as unknown as Db, { userId: "o", workspaceId: "ws-c" }, { system: "command" })).token;
    const res = await snapshotGET(new NextRequest("http://localhost/api/v1/command/snapshot?from=2026-12-01&to=2026-12-03", { headers: { authorization: `Bearer ${t}` } }));
    expect(res.status).toBe(200);
    return (await res.json()) as Row;
  }

  it("بيانات حقيقية: المخطط نظيف ومفاتيح الغلاف/الخلية/الاعتراض مطابقة للمثال", async () => {
    const body = await live(true);
    expect(validate(body, schema)).toEqual([]);
    expect(Object.keys(body).sort()).toEqual(Object.keys(example).sort());
    expect(Object.keys(body.data).sort()).toEqual(Object.keys(example.data).sort());
    expect(Object.keys(body.data.conversations_daily[0]).sort()).toEqual(Object.keys(example.data.conversations_daily[0]).sort());
    expect(body.data.conversations_daily).toHaveLength(2);
    expect(body.data.conversations_daily.find((r: Row) => r.channel === "messenger").answered_outside).toBe(1);
    expect(body.data.objections).toEqual([{ product: null, label: "PRICE_HIGH", count: 1 }]);
    expect(findPii(body)).toEqual([]);
  });

  it("بلا بيانات (قوائم فاضية) كمان بيطابق المخطط", async () => {
    const body = await live(false);
    expect(validate(body, schema)).toEqual([]);
    expect(body.data.conversations_daily).toEqual([]);
    expect(body.data.objections).toEqual([]);
  });
});

describe("التوثيق والواجهة", () => {
  it("README العقد بيذكر المسار والصلاحية والحدود الحمراء مع تصحيحها", () => {
    const readme = read("README.md");
    expect(readme).toContain("/api/v1/command/snapshot");
    expect(readme).toContain("command.read");
    expect(readme).toContain("answered_outside_since");
    expect(readme).toMatch(/⚠️/);
    expect(readme).toMatch(/🔧/);
  });

  it("فهرس العقود وINTEGRATIONS.md بيشيروا للعقد", () => {
    expect(readFileSync(join(process.cwd(), "contracts", "README.md"), "utf8")).toContain("replies-command.v1");
    const doc = readFileSync(join(process.cwd(), "docs", "INTEGRATIONS.md"), "utf8");
    expect(doc).toContain("/api/v1/command/snapshot");
    expect(doc).toContain("command.read");
  });

  it("شاشة توكنات الأنظمة: تسمية الصلاحية + ملاحظتين حمراء/برتقالي لمركز القيادة (Callout risk+fix)", () => {
    const src = readFileSync(join(process.cwd(), "src/app/(dashboard)/settings/system-tokens/system-tokens-view.tsx"), "utf8");
    expect(src).toContain('"command.read"');
    const start = src.indexOf('system === "command"');
    const block = src.slice(start, src.indexOf("</>", start));
    expect((block.match(/<Callout/g) ?? []).length).toBe(2);
    expect((block.match(/risk=/g) ?? []).length).toBe(2);
    expect((block.match(/fix=/g) ?? []).length).toBe(2);
    expect(block).toContain("answered_outside_since");
  });

  it("ما أضفنا صفحة جديدة بلوحة التحكم (الشاشة موجودة): التنقل ما اتغيّر", () => {
    const hrefs = JSON.stringify(NAV_GROUPS);
    expect(hrefs).toContain("system-tokens");
    expect(hrefs).not.toContain("command");
  });
});
