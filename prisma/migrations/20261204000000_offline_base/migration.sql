-- Modo sin conexión, fase 1 (despliegue 1): base de datos. Ver docs/plan-offline-fase1.md.
-- SOLO AGREGA: no renombra ni borra nada, y el código anterior sigue funcionando sobre esta base.
-- Requiere PostgreSQL 13 o más nuevo (gen_random_uuid y sha256 vienen incluidos, sin extensiones).

-- ---------------------------------------------------------------------------
-- Restaurante: interruptor del modo sin conexión (apagado) y llave para el hash de los PIN
-- ---------------------------------------------------------------------------
ALTER TABLE "Restaurant" ADD COLUMN "offlineMode" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Restaurant" ADD COLUMN "pinKey" TEXT NOT NULL DEFAULT replace((gen_random_uuid())::text, '-'::text, ''::text);

-- ---------------------------------------------------------------------------
-- updatedAt donde faltaba (para que los aparatos bajen solo lo que cambió)
-- ---------------------------------------------------------------------------
ALTER TABLE "Area" ADD COLUMN "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE "Category" ADD COLUMN "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE "Product" ADD COLUMN "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE "ComboSlot" ADD COLUMN "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE "ComboOption" ADD COLUMN "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE "User" ADD COLUMN "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE "InvoiceRange" ADD COLUMN "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- ---------------------------------------------------------------------------
-- PIN cifrado: sha256(pinKey + ":" + pin) en hex (lib/pin.ts calcula lo mismo).
-- La columna "pin" se queda por ahora; se retira en una fase posterior.
-- ---------------------------------------------------------------------------
ALTER TABLE "User" ADD COLUMN "pinHash" TEXT;
UPDATE "User" u
SET "pinHash" = encode(sha256(convert_to(r."pinKey" || ':' || u."pin", 'UTF8')), 'hex')
FROM "Restaurant" r
WHERE r."id" = u."restaurantId";
CREATE UNIQUE INDEX "User_restaurantId_pinHash_key" ON "User"("restaurantId", "pinHash");

-- ---------------------------------------------------------------------------
-- Aparatos
-- ---------------------------------------------------------------------------
CREATE TABLE "Device" (
    "id" SERIAL NOT NULL,
    "restaurantId" INTEGER NOT NULL DEFAULT (current_setting('app.restaurant_id'::text, true))::integer,
    "name" TEXT NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'CAJA',
    "canInvoice" BOOLEAN NOT NULL DEFAULT false,
    "uid" UUID,
    "tokenHash" TEXT,
    "pairingCodeHash" TEXT,
    "pairingExpiresAt" TIMESTAMP(3),
    "lastSeenAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Device_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "Device_tokenHash_key" ON "Device"("tokenHash");
CREATE UNIQUE INDEX "Device_restaurantId_uid_key" ON "Device"("restaurantId", "uid");
CREATE INDEX "Device_restaurantId_idx" ON "Device"("restaurantId");
ALTER TABLE "Device" ADD CONSTRAINT "Device_restaurantId_fkey" FOREIGN KEY ("restaurantId") REFERENCES "Restaurant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------
-- Bitácora de sincronización
-- ---------------------------------------------------------------------------
CREATE TABLE "SyncOperation" (
    "id" SERIAL NOT NULL,
    "restaurantId" INTEGER NOT NULL DEFAULT (current_setting('app.restaurant_id'::text, true))::integer,
    "opId" UUID NOT NULL,
    "deviceId" INTEGER NOT NULL,
    "type" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "clientAt" TIMESTAMP(3) NOT NULL,
    "status" TEXT NOT NULL,
    "result" JSONB,
    "reviewedBy" TEXT,
    "reviewedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SyncOperation_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "SyncOperation_restaurantId_opId_key" ON "SyncOperation"("restaurantId", "opId");
CREATE INDEX "SyncOperation_restaurantId_status_idx" ON "SyncOperation"("restaurantId", "status");
CREATE INDEX "SyncOperation_deviceId_createdAt_idx" ON "SyncOperation"("deviceId", "createdAt");
ALTER TABLE "SyncOperation" ADD CONSTRAINT "SyncOperation_restaurantId_fkey" FOREIGN KEY ("restaurantId") REFERENCES "Restaurant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "SyncOperation" ADD CONSTRAINT "SyncOperation_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "Device"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------
-- Bloques de números de factura apartados para un aparato
-- ---------------------------------------------------------------------------
CREATE TABLE "InvoiceBlock" (
    "id" SERIAL NOT NULL,
    "restaurantId" INTEGER NOT NULL DEFAULT (current_setting('app.restaurant_id'::text, true))::integer,
    "rangeId" INTEGER NOT NULL,
    "deviceId" INTEGER NOT NULL,
    "fromNumber" INTEGER NOT NULL,
    "toNumber" INTEGER NOT NULL,
    "lastUsed" INTEGER,
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "closedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "InvoiceBlock_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "InvoiceBlock_numbers_check" CHECK ("fromNumber" <= "toNumber")
);
CREATE INDEX "InvoiceBlock_restaurantId_deviceId_idx" ON "InvoiceBlock"("restaurantId", "deviceId");
CREATE INDEX "InvoiceBlock_rangeId_idx" ON "InvoiceBlock"("rangeId");
ALTER TABLE "InvoiceBlock" ADD CONSTRAINT "InvoiceBlock_restaurantId_fkey" FOREIGN KEY ("restaurantId") REFERENCES "Restaurant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "InvoiceBlock" ADD CONSTRAINT "InvoiceBlock_rangeId_fkey" FOREIGN KEY ("rangeId") REFERENCES "InvoiceRange"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "InvoiceBlock" ADD CONSTRAINT "InvoiceBlock_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "Device"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------
-- Identificador universal (UUID) en lo que un aparato puede crear sin conexión.
-- Las filas existentes reciben el suyo; el id numérico y las relaciones no cambian.
-- ---------------------------------------------------------------------------
ALTER TABLE "Order" ADD COLUMN "uid" UUID NOT NULL DEFAULT gen_random_uuid();
ALTER TABLE "OrderItem" ADD COLUMN "uid" UUID NOT NULL DEFAULT gen_random_uuid();
ALTER TABLE "OrderItemPart" ADD COLUMN "uid" UUID NOT NULL DEFAULT gen_random_uuid();
ALTER TABLE "KitchenItem" ADD COLUMN "uid" UUID NOT NULL DEFAULT gen_random_uuid();
ALTER TABLE "Payment" ADD COLUMN "uid" UUID NOT NULL DEFAULT gen_random_uuid();
ALTER TABLE "PaymentDiscount" ADD COLUMN "uid" UUID NOT NULL DEFAULT gen_random_uuid();
ALTER TABLE "Invoice" ADD COLUMN "uid" UUID NOT NULL DEFAULT gen_random_uuid();

CREATE UNIQUE INDEX "Order_restaurantId_uid_key" ON "Order"("restaurantId", "uid");
CREATE UNIQUE INDEX "OrderItem_restaurantId_uid_key" ON "OrderItem"("restaurantId", "uid");
CREATE UNIQUE INDEX "OrderItemPart_restaurantId_uid_key" ON "OrderItemPart"("restaurantId", "uid");
CREATE UNIQUE INDEX "KitchenItem_restaurantId_uid_key" ON "KitchenItem"("restaurantId", "uid");
CREATE UNIQUE INDEX "Payment_restaurantId_uid_key" ON "Payment"("restaurantId", "uid");
CREATE UNIQUE INDEX "PaymentDiscount_restaurantId_uid_key" ON "PaymentDiscount"("restaurantId", "uid");
CREATE UNIQUE INDEX "Invoice_restaurantId_uid_key" ON "Invoice"("restaurantId", "uid");

-- Qué aparato lo hizo y cuándo llegó al servidor (null = se hizo en línea, como hasta hoy)
ALTER TABLE "Order" ADD COLUMN "deviceId" INTEGER;
ALTER TABLE "Order" ADD COLUMN "syncedAt" TIMESTAMP(3);
ALTER TABLE "Payment" ADD COLUMN "deviceId" INTEGER;
ALTER TABLE "Payment" ADD COLUMN "syncedAt" TIMESTAMP(3);
ALTER TABLE "Invoice" ADD COLUMN "deviceId" INTEGER;
ALTER TABLE "Invoice" ADD COLUMN "syncedAt" TIMESTAMP(3);
ALTER TABLE "Invoice" ADD COLUMN "offline" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Invoice" ADD COLUMN "blockId" INTEGER;

ALTER TABLE "Order" ADD CONSTRAINT "Order_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "Device"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "Device"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "Device"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_blockId_fkey" FOREIGN KEY ("blockId") REFERENCES "InvoiceBlock"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------
-- Candado por restaurante (tenant_guard) para las llaves nuevas
-- ---------------------------------------------------------------------------
CREATE TRIGGER "SyncOperation_tenant_guard" BEFORE INSERT OR UPDATE OF "restaurantId", "deviceId" ON "SyncOperation"
  FOR EACH ROW EXECUTE FUNCTION "tenant_guard"('deviceId', 'Device');
CREATE TRIGGER "InvoiceBlock_tenant_guard" BEFORE INSERT OR UPDATE OF "restaurantId", "rangeId", "deviceId" ON "InvoiceBlock"
  FOR EACH ROW EXECUTE FUNCTION "tenant_guard"('rangeId', 'InvoiceRange', 'deviceId', 'Device');

-- Los de Order, Payment e Invoice se reemplazan para revisar también deviceId (y blockId)
DROP TRIGGER "Order_tenant_guard" ON "Order";
CREATE TRIGGER "Order_tenant_guard" BEFORE INSERT OR UPDATE OF "restaurantId", "tableId", "userId", "deviceId" ON "Order"
  FOR EACH ROW EXECUTE FUNCTION "tenant_guard"('tableId', 'Table', 'userId', 'User', 'deviceId', 'Device');

DROP TRIGGER "Payment_tenant_guard" ON "Payment";
CREATE TRIGGER "Payment_tenant_guard" BEFORE INSERT OR UPDATE OF "restaurantId", "orderId", "deviceId" ON "Payment"
  FOR EACH ROW EXECUTE FUNCTION "tenant_guard"('orderId', 'Order', 'deviceId', 'Device');

DROP TRIGGER "Invoice_tenant_guard" ON "Invoice";
CREATE TRIGGER "Invoice_tenant_guard" BEFORE INSERT OR UPDATE OF "restaurantId", "rangeId", "paymentId", "blockId", "deviceId" ON "Invoice"
  FOR EACH ROW EXECUTE FUNCTION "tenant_guard"('rangeId', 'InvoiceRange', 'paymentId', 'Payment', 'blockId', 'InvoiceBlock', 'deviceId', 'Device');
