import type { Db } from "@/modules/customers/service";

/**
 * Command — يسجّل ردود الصفحة المباشرة (صدى `is_echo`) بجدول PageEcho.
 *
 * ⚠️ أحمر: قبل هالتعديل صدى الصفحة كان يترمي، فمحادثة انردّ عليها الموظف من فيسبوك مباشرة كانت تضل «مفتوحة»
 *    وبلا قياس. 🔧 هلأ بنسجّل مرجع الرسالة ووقتها بس (بلا نص · بلا PSID · بلا اسم) — وما بنخلق رسالة ولا محادثة،
 *    فمسار الرد والإنبوكس ما بيتغيّروا. صدى رسائلنا نحنا بيتفلتر وقت القراءة (`command-snapshot.ts`).
 *
 * محادثة غير موجودة = ما منسجّل (رد من الصفحة لزبون ما كتب لنا مش «محادثة مفتوحة»).
 */
export async function capturePageEchoes(
  db: Db,
  input: { workspaceId: string; channelId: string; echoes: Array<Record<string, unknown>> }
): Promise<number> {
  let saved = 0;
  for (const e of input.echoes) {
    const psid = typeof e.psid === "string" ? e.psid : "";
    const mid = typeof e.mid === "string" ? e.mid : "";
    if (!psid || !mid) continue;
    const conversation = (await db.conversation.findUnique({
      where: { workspaceId_channelConversationId: { workspaceId: input.workspaceId, channelConversationId: psid } },
      select: { id: true, channelId: true },
    })) as { id: string; channelId: string } | null;
    if (!conversation || conversation.channelId !== input.channelId) continue;
    const ts = e.timestamp ? new Date(e.timestamp as string) : new Date();
    try {
      await db.pageEcho.create({
        data: {
          workspaceId: input.workspaceId,
          channelId: input.channelId,
          conversationId: conversation.id,
          externalMessageId: mid,
          appId: typeof e.appId === "string" ? e.appId : null,
          sentAt: Number.isNaN(ts.getTime()) ? new Date() : ts,
        },
      });
      saved += 1;
    } catch (err) {
      // إعادة تسليم = نفس الصدى مرة تانية: مفتاح عدم التكرار (محادثة + mid) بيبلعها.
      if ((err as { code?: string })?.code !== "P2002") throw err;
    }
  }
  return saved;
}
