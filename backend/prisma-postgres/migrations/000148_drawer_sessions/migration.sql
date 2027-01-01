-- @replay-safe: an interrupted run can resume after the table or any index.
CREATE TABLE IF NOT EXISTS "DrawerSession" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "shopId" TEXT NOT NULL REFERENCES "Shop"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "locationId" TEXT NOT NULL REFERENCES "StoreLocation"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "deviceId" TEXT NOT NULL,
  "openedBy" TEXT NOT NULL,
  "cashierName" TEXT NOT NULL,
  "openedAt" TIMESTAMP(3) NOT NULL,
  "openingPaise" INTEGER NOT NULL,
  "requestId" TEXT NOT NULL,
  "openDeviceId" TEXT,
  "closedAt" TIMESTAMP(3),
  "closedBy" TEXT,
  "countedPaise" INTEGER,
  "salesPaise" INTEGER,
  "otherInPaise" INTEGER,
  "otherOutPaise" INTEGER,
  "note" TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS "DrawerSession_shopId_locationId_openDeviceId_key" ON "DrawerSession"("shopId","locationId","openDeviceId");
CREATE UNIQUE INDEX IF NOT EXISTS "DrawerSession_shopId_requestId_key" ON "DrawerSession"("shopId","requestId");
CREATE INDEX IF NOT EXISTS "DrawerSession_shopId_locationId_openedAt_idx" ON "DrawerSession"("shopId","locationId","openedAt");
