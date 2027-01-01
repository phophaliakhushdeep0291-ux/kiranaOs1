-- @replay-safe
CREATE TABLE IF NOT EXISTS "SignInThrottle" (
 "id" TEXT NOT NULL PRIMARY KEY,
 "failures" INTEGER NOT NULL,
 "windowEndsAt" TIMESTAMP(3) NOT NULL
);
CREATE INDEX IF NOT EXISTS "SignInThrottle_windowEndsAt_idx" ON "SignInThrottle"("windowEndsAt");
