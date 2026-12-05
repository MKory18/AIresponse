-- Additive only: new table, nothing altered or dropped.
-- Page-side replies (Messenger `is_echo` sent from the page inbox, not through us).
-- No message text, no PSID, no name — only the message ref, its time and its conversation.
CREATE TABLE IF NOT EXISTS "PageEcho" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "channelId" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "externalMessageId" TEXT NOT NULL,
    "appId" TEXT,
    "sentAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PageEcho_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "PageEcho_conversationId_externalMessageId_key" ON "PageEcho"("conversationId", "externalMessageId");
CREATE INDEX IF NOT EXISTS "PageEcho_workspaceId_sentAt_idx" ON "PageEcho"("workspaceId", "sentAt");

DO $$ BEGIN
  ALTER TABLE "PageEcho" ADD CONSTRAINT "PageEcho_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "Conversation"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
