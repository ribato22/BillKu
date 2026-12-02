ALTER TABLE "users" ADD COLUMN "needs_invite_password" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "business_members" ADD COLUMN "accepted_at" DATETIME;
ALTER TABLE "business_members" ADD COLUMN "invite_token_hash" TEXT;
ALTER TABLE "business_members" ADD COLUMN "invite_expires_at" DATETIME;
CREATE UNIQUE INDEX "business_members_invite_token_hash_key" ON "business_members"("invite_token_hash");

-- Ownership was the only working login before membership sessions. Existing invitations must be reissued.
UPDATE "business_members" SET "accepted_at" = "created_at", "role" = 'owner'
WHERE EXISTS (SELECT 1 FROM "businesses" b WHERE b.id = "business_members".business_id AND b.user_id = "business_members".user_id);
UPDATE "users" SET "needs_invite_password" = true
WHERE NOT EXISTS (SELECT 1 FROM "businesses" b WHERE b.user_id = "users".id)
  AND EXISTS (SELECT 1 FROM "business_members" m WHERE m.user_id = "users".id)
  AND "session_version" = 0;
