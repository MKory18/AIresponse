/**
 * Command — التقاط ردود الصفحة المباشرة (is_echo): قبل هالتغيير كان الصدى يترمي فمحادثة انردّ عليها الموظف
 * من فيسبوك مباشرة كانت تضل «مفتوحة» وبلا قياس. هلأ بنسجّل مرجع الرسالة ووقتها بس — بلا نص ولا PSID —
 * وبلا ما نغيّر أي سلوك قائم (الصدى بيضل مش رسالة ولا محادثة).
 */
import { beforeEach, describe, expect, it } from "vitest";
import type { Prisma } from "@prisma/client";
import { createFakeDb } from "./helpers/inmemory-db";
import { extractFacebookPageEchoes, normalizeFacebookWebhook } from "@/modules/channels/facebook/normalizer";
import { ingestMetaWebhook } from "@/modules/channels/facebook/webhook";
import { capturePageEchoes } from "@/modules/integrations/page-echoes";
import { runJobs } from "@/modules/jobs/handlers";
import { encryptSecret } from "@/core/crypto";

type Db = Prisma.TransactionClient;
type Row = Record<string, any>;

const WS = "ws-echo";
const PAGE = "page-777";
const PSID = "1234567890123456";
let db: ReturnType<typeof createFakeDb>;

const echoPayload = (mid: string, over: Row = {}) => ({
  object: "page",
  entry: [
    {
      id: PAGE,
      time: 1_700_000_000_000,
      messaging: [
        { sender: { id: PAGE }, recipient: { id: PSID }, timestamp: 1_700_000_000_000, message: { mid, text: "نص رد الموظف السري", is_echo: true, app_id: 263902037430900 }, ...over },
      ],
    },
  ],
});

async function connectPage() {
  const ch = (await db.channel.create({ data: { workspaceId: WS, type: "FACEBOOK", status: "CONNECTED", displayName: "Page", externalId: PAGE } } as never)) as Row;
  await db.channelAccount.create({
    data: { channelId: ch.id, provider: "FACEBOOK", externalAccountId: PAGE, pageName: "Page", encryptedCredentials: encryptSecret("tok") },
  } as never);
  const conv = (await db.conversation.create({
    data: { workspaceId: WS, customerId: "cu1", channelId: ch.id, channelConversationId: PSID, status: "OPEN" },
  } as never)) as Row;
  return { ch, conv };
}

beforeEach(() => {
  db = createFakeDb();
});

describe("extractFacebookPageEchoes — صدى الصفحة بس", () => {
  it("بيلتقط الصدى (مرجع + وقت + تطبيق) والـPSID للحل بس، وبيتجاهل رسالة الزبون", () => {
    const payload = echoPayload("m.echo1");
    payload.entry[0].messaging.push({ sender: { id: PSID }, recipient: { id: PAGE }, timestamp: 2, message: { mid: "m.cust", text: "مرحبا" } } as never);
    const out = extractFacebookPageEchoes(payload as never, PAGE);
    expect(out).toEqual([{ psid: PSID, mid: "m.echo1", appId: "263902037430900", timestamp: new Date(1_700_000_000_000) }]);
    expect(JSON.stringify(out)).not.toContain("نص رد الموظف");
  });

  it("صدى صفحة تانية (entry مش لهالصفحة) أو بلا mid أو محذوف أو مرسله مش الصفحة = ولا شي", () => {
    expect(extractFacebookPageEchoes(echoPayload("m1") as never, "other-page")).toEqual([]);
    expect(extractFacebookPageEchoes(echoPayload("") as never, PAGE)).toEqual([]);
    const deleted = echoPayload("m2");
    (deleted.entry[0].messaging[0].message as Row).is_deleted = true;
    expect(extractFacebookPageEchoes(deleted as never, PAGE)).toEqual([]);
    expect(extractFacebookPageEchoes(echoPayload("m3", { sender: { id: "someone-else" } }) as never, PAGE)).toEqual([]);
  });

  it("ما تغيّر سلوك قائم: الـnormalizer لسا بيرمي الصدى (ولا رسالة زبون)", () => {
    expect(normalizeFacebookWebhook(echoPayload("m.echo1") as never, "acc", PAGE, "raw")).toEqual([]);
  });
});

describe("capturePageEchoes — مرجع ووقت بس", () => {
  it("بيسجّل صف PageEcho لمحادثة موجودة: بلا نص ولا PSID ولا اسم، وإعادة التسليم ما بتكرر", async () => {
    const { ch, conv } = await connectPage();
    const echoes = [{ psid: PSID, mid: "m.echo1", appId: "263902037430900", timestamp: "2026-12-01T08:12:00.000Z" }];
    expect(await capturePageEchoes(db as Db, { workspaceId: WS, channelId: ch.id, echoes })).toBe(1);
    expect(await capturePageEchoes(db as Db, { workspaceId: WS, channelId: ch.id, echoes })).toBe(0); // redelivery
    const rows = db._stores.pageEcho as Row[];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ workspaceId: WS, channelId: ch.id, conversationId: conv.id, externalMessageId: "m.echo1", appId: "263902037430900" });
    expect(new Date(rows[0].sentAt).toISOString()).toBe("2026-12-01T08:12:00.000Z");
    const dump = JSON.stringify(rows[0]);
    expect(dump).not.toContain(PSID);
    expect(Object.keys(rows[0]).sort()).toEqual(["appId", "channelId", "conversationId", "createdAt", "externalMessageId", "id", "sentAt", "updatedAt", "workspaceId"]);
  });

  it("محادثة غير موجودة أو من قناة تانية = ما بينسجّل ولا بينخلق شي", async () => {
    const { ch } = await connectPage();
    const other = (await db.channel.create({ data: { workspaceId: WS, type: "FACEBOOK", status: "CONNECTED", displayName: "P2", externalId: "page-2" } } as never)) as Row;
    expect(await capturePageEchoes(db as Db, { workspaceId: WS, channelId: ch.id, echoes: [{ psid: "no-such-psid", mid: "m1", timestamp: "2026-12-01T08:00:00Z" }] })).toBe(0);
    expect(await capturePageEchoes(db as Db, { workspaceId: WS, channelId: other.id, echoes: [{ psid: PSID, mid: "m2", timestamp: "2026-12-01T08:00:00Z" }] })).toBe(0);
    expect(await capturePageEchoes(db as Db, { workspaceId: "ws-other", channelId: ch.id, echoes: [{ psid: PSID, mid: "m3", timestamp: "2026-12-01T08:00:00Z" }] })).toBe(0);
    expect(db._stores.pageEcho).toHaveLength(0);
    expect(db._stores.conversation).toHaveLength(1);
    expect(db._stores.message).toHaveLength(0);
  });
});

describe("من الويبهوك للجدول (المسار الحي)", () => {
  it("صدى لحاله بيفتح مهمة، وبيسجَّل PageEcho — بلا رسالة ولا محادثة جديدة", async () => {
    const { conv } = await connectPage();
    const res = await ingestMetaWebhook(db as Db, echoPayload("m.live1"));
    expect(res.status).toBe("OK");
    expect(res.normalizedCount).toBe(0);
    await runJobs(db as Db);
    const rows = db._stores.pageEcho as Row[];
    expect(rows).toHaveLength(1);
    expect(rows[0].conversationId).toBe(conv.id);
    expect(db._stores.message).toHaveLength(0);
    expect(db._stores.conversation).toHaveLength(1);
    // الحدث الخام اتعلّم معالَج (ما بيضل معلّق).
    expect((db._stores.webhookEvent as Row[])[0].processedAt).toBeTruthy();
  });

  it("إعادة تسليم نفس الحدث = صف واحد", async () => {
    await connectPage();
    await ingestMetaWebhook(db as Db, echoPayload("m.live2"));
    const dup = await ingestMetaWebhook(db as Db, echoPayload("m.live2"));
    expect(dup.status).toBe("DUPLICATE");
    await runJobs(db as Db);
    expect(db._stores.pageEcho).toHaveLength(1);
  });
});
