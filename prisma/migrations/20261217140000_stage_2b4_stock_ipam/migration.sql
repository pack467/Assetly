BEGIN;

-- CreateEnum
CREATE TYPE "StockTxDirection" AS ENUM ('IN', 'OUT');

-- CreateEnum
CREATE TYPE "NetworkDeviceType" AS ENUM ('SERVER', 'ROUTER', 'SWITCH', 'AP', 'PRINTER', 'CCTV', 'FINGERPRINT', 'NVR', 'PABX', 'OTHER');

-- CreateTable
CREATE TABLE "ConsumableItem" (
    "id" TEXT NOT NULL,
    "sku" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "unit" TEXT NOT NULL,
    "stock" INTEGER NOT NULL DEFAULT 0,
    "minStock" INTEGER NOT NULL DEFAULT 0,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "version" INTEGER NOT NULL DEFAULT 0,
    "lowStockVersion" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ConsumableItem_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ConsumableStockTx" (
    "id" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "direction" "StockTxDirection" NOT NULL,
    "quantity" INTEGER NOT NULL,
    "balanceAfter" INTEGER NOT NULL,
    "actorId" TEXT NOT NULL,
    "clientOpId" TEXT NOT NULL,
    "requestHash" TEXT NOT NULL,
    "note" TEXT,
    "supportTicketId" TEXT,
    "maintenanceTicketId" TEXT,
    "assetId" TEXT,
    "departmentId" TEXT,
    "recipientUserId" TEXT,
    "reversalOfId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ConsumableStockTx_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "NetworkSubnet" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "cidr" TEXT NOT NULL,
    "vlanId" INTEGER,
    "gateway" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "NetworkSubnet_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "NetworkAllocation" (
    "id" TEXT NOT NULL,
    "subnetId" TEXT NOT NULL,
    "ipAddress" TEXT NOT NULL,
    "deviceType" "NetworkDeviceType" NOT NULL,
    "label" TEXT NOT NULL,
    "assetId" TEXT,
    "locationId" TEXT,
    "portNote" TEXT,
    "ssid" TEXT,
    "nvrRef" TEXT,
    "channel" INTEGER,
    "releasedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "NetworkAllocation_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ConsumableItem_sku_key" ON "ConsumableItem"("sku");

-- CreateIndex
CREATE INDEX "ConsumableItem_isActive_name_idx" ON "ConsumableItem"("isActive", "name");

-- CreateIndex
CREATE UNIQUE INDEX "ConsumableStockTx_clientOpId_key" ON "ConsumableStockTx"("clientOpId");

-- CreateIndex
CREATE UNIQUE INDEX "ConsumableStockTx_reversalOfId_key" ON "ConsumableStockTx"("reversalOfId");

-- CreateIndex
CREATE INDEX "ConsumableStockTx_itemId_createdAt_idx" ON "ConsumableStockTx"("itemId", "createdAt");

-- CreateIndex
CREATE INDEX "ConsumableStockTx_actorId_createdAt_idx" ON "ConsumableStockTx"("actorId", "createdAt");

-- CreateIndex
CREATE INDEX "ConsumableStockTx_supportTicketId_createdAt_idx" ON "ConsumableStockTx"("supportTicketId", "createdAt");

-- CreateIndex
CREATE INDEX "ConsumableStockTx_maintenanceTicketId_createdAt_idx" ON "ConsumableStockTx"("maintenanceTicketId", "createdAt");

-- CreateIndex
CREATE INDEX "ConsumableStockTx_assetId_createdAt_idx" ON "ConsumableStockTx"("assetId", "createdAt");

-- CreateIndex
CREATE INDEX "ConsumableStockTx_departmentId_createdAt_idx" ON "ConsumableStockTx"("departmentId", "createdAt");

-- CreateIndex
CREATE INDEX "ConsumableStockTx_recipientUserId_createdAt_idx" ON "ConsumableStockTx"("recipientUserId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "NetworkSubnet_cidr_key" ON "NetworkSubnet"("cidr");

-- CreateIndex
CREATE INDEX "NetworkAllocation_subnetId_releasedAt_idx" ON "NetworkAllocation"("subnetId", "releasedAt");

-- CreateIndex
CREATE INDEX "NetworkAllocation_assetId_idx" ON "NetworkAllocation"("assetId");

-- CreateIndex
CREATE INDEX "NetworkAllocation_locationId_idx" ON "NetworkAllocation"("locationId");

-- AddForeignKey
ALTER TABLE "ConsumableStockTx" ADD CONSTRAINT "ConsumableStockTx_itemId_fkey" FOREIGN KEY ("itemId") REFERENCES "ConsumableItem"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConsumableStockTx" ADD CONSTRAINT "ConsumableStockTx_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConsumableStockTx" ADD CONSTRAINT "ConsumableStockTx_recipientUserId_fkey" FOREIGN KEY ("recipientUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConsumableStockTx" ADD CONSTRAINT "ConsumableStockTx_supportTicketId_fkey" FOREIGN KEY ("supportTicketId") REFERENCES "SupportTicket"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConsumableStockTx" ADD CONSTRAINT "ConsumableStockTx_maintenanceTicketId_fkey" FOREIGN KEY ("maintenanceTicketId") REFERENCES "MaintenanceTicket"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConsumableStockTx" ADD CONSTRAINT "ConsumableStockTx_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES "Asset"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConsumableStockTx" ADD CONSTRAINT "ConsumableStockTx_departmentId_fkey" FOREIGN KEY ("departmentId") REFERENCES "Department"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ConsumableStockTx" ADD CONSTRAINT "ConsumableStockTx_reversalOfId_fkey" FOREIGN KEY ("reversalOfId") REFERENCES "ConsumableStockTx"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "NetworkAllocation" ADD CONSTRAINT "NetworkAllocation_subnetId_fkey" FOREIGN KEY ("subnetId") REFERENCES "NetworkSubnet"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "NetworkAllocation" ADD CONSTRAINT "NetworkAllocation_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES "Asset"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "NetworkAllocation" ADD CONSTRAINT "NetworkAllocation_locationId_fkey" FOREIGN KEY ("locationId") REFERENCES "Location"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE UNIQUE INDEX stock_sku_normalized ON "ConsumableItem" (lower(btrim(sku)));
ALTER TABLE "ConsumableItem" ADD CONSTRAINT stock_master_valid CHECK (
 stock >= 0 AND "minStock" >= 0 AND btrim(sku) <> '' AND btrim(unit) <> ''
);
ALTER TABLE "ConsumableStockTx" ADD CONSTRAINT stock_entry_valid CHECK (
 quantity > 0 AND "balanceAfter" >= 0 AND
 (direction <> 'OUT' OR num_nonnulls("supportTicketId","maintenanceTicketId","assetId","departmentId","recipientUserId") > 0)
);
CREATE FUNCTION reject_stock_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 RAISE EXCEPTION 'ConsumableStockTx is append-only';
END;
$$;
CREATE TRIGGER stock_journal_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON "ConsumableStockTx"
 FOR EACH STATEMENT EXECUTE FUNCTION reject_stock_change();

ALTER TABLE "NetworkSubnet"
 ADD CONSTRAINT subnet_ipv4 CHECK (
 family(cidr::inet) = 4 AND masklen(cidr::inet) BETWEEN 8 AND 30 AND cidr = network(cidr::inet)::text
 AND ("vlanId" IS NULL OR "vlanId" BETWEEN 1 AND 4094)
 AND (gateway IS NULL OR (family(gateway::inet) = 4 AND masklen(gateway::inet) = 32 AND gateway = host(gateway::inet)))
 ),
 ADD CONSTRAINT subnet_no_overlap EXCLUDE USING gist ((cidr::inet) inet_ops WITH &&) WHERE ("isActive" = true);

ALTER TABLE "NetworkAllocation" ADD CONSTRAINT allocation_ipv4 CHECK (
 family("ipAddress"::inet) = 4 AND masklen("ipAddress"::inet) = 32 AND "ipAddress" = host("ipAddress"::inet)
 AND (channel IS NULL OR channel > 0)
);
CREATE UNIQUE INDEX active_ip_unique ON "NetworkAllocation" (("ipAddress"::inet)) WHERE "releasedAt" IS NULL;

CREATE FUNCTION usable_host(ip inet, block_addr inet) RETURNS boolean LANGUAGE sql IMMUTABLE STRICT AS $$
 SELECT ip << block_addr AND host(ip) <> host(network(block_addr)) AND host(ip) <> host(broadcast(block_addr))
$$;
CREATE FUNCTION check_network_subnet() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP = 'UPDATE' AND NEW.cidr IS DISTINCT FROM OLD.cidr THEN
   RAISE EXCEPTION 'CIDR is immutable' USING ERRCODE = '23514';
 END IF;
 IF NEW.gateway IS NOT NULL AND NOT usable_host(NEW.gateway::inet, NEW.cidr::inet) THEN
   RAISE EXCEPTION 'Invalid gateway' USING ERRCODE = '23514';
 END IF;
 IF EXISTS (SELECT 1 FROM "NetworkAllocation" WHERE "subnetId" = NEW.id AND "releasedAt" IS NULL
            AND (NOT NEW."isActive" OR "ipAddress" = NEW.gateway)) THEN
   RAISE EXCEPTION 'Subnet or gateway in use' USING ERRCODE = '23514';
 END IF;
 RETURN NEW;
END;
$$;
CREATE TRIGGER subnet_guard BEFORE INSERT OR UPDATE ON "NetworkSubnet"
 FOR EACH ROW EXECUTE FUNCTION check_network_subnet();

CREATE FUNCTION check_network_allocation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE parent "NetworkSubnet"%ROWTYPE;
BEGIN
 SELECT * INTO parent FROM "NetworkSubnet" WHERE id = NEW."subnetId" FOR UPDATE;
 IF NOT FOUND OR NOT parent."isActive" OR NOT usable_host(NEW."ipAddress"::inet,parent.cidr::inet)
    OR NEW."ipAddress" = parent.gateway THEN
   RAISE EXCEPTION 'Invalid subnet host' USING ERRCODE = '23514';
 END IF;
 RETURN NEW;
END;
$$;
CREATE TRIGGER allocation_guard BEFORE INSERT OR UPDATE ON "NetworkAllocation"
 FOR EACH ROW EXECUTE FUNCTION check_network_allocation();
COMMIT;
