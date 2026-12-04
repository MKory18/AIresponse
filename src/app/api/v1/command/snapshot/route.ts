import { createSystemHandler, v1Json } from "@/modules/integrations/system-handler";
import { computeCommandSnapshot } from "@/modules/integrations/command-snapshot";

export const runtime = "nodejs";

/**
 * Command — لقطة مركز القيادة (عقد replies-command.v1): محادثات باليوم والدولة والقناة والصفحة + الاعتراضات.
 * توكن بصلاحية command.read. قراءة بس · أعداد بس — ولا نص ولا اسم ولا PSID ولا رقم بأي حقل.
 * `from`/`to` (YYYY-MM-DD شامل · حد أقصى 92 يوم) بتوقيت مساحة التوكن.
 */
export const GET = createSystemHandler({ scope: "command.read" }, async ({ req, db, workspaceId, requestId }) => {
  const p = new URL(req.url).searchParams;
  const snapshot = await computeCommandSnapshot(db, workspaceId, { from: p.get("from"), to: p.get("to") });
  return v1Json(snapshot, requestId);
});
