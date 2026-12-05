-- Turnos de caja: apertura con fondo, movimientos de efectivo y cierre por total.
-- Ver docs/plan-turnos-caja.md. SOLO AGREGA: con "shiftsEnabled" apagado (por defecto)
-- todo sigue funcionando como antes.

-- ---------------------------------------------------------------------------
-- Ajustes del restaurante y marca de cajero
-- ---------------------------------------------------------------------------
ALTER TABLE "Restaurant" ADD COLUMN "shiftsEnabled" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Restaurant" ADD COLUMN "withdrawalLimit" DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE "Restaurant" ADD COLUMN "blindClose" BOOLEAN NOT NULL DEFAULT true;

ALTER TABLE "User" ADD COLUMN "canHandleCash" BOOLEAN NOT NULL DEFAULT false;

-- ---------------------------------------------------------------------------
-- Cajas
-- ---------------------------------------------------------------------------
CREATE TABLE "CashRegister" (
    "id" SERIAL NOT NULL,
    "restaurantId" INTEGER NOT NULL DEFAULT (current_setting('app.restaurant_id'::text, true))::integer,
    "name" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "position" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CashRegister_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "CashRegister_restaurantId_name_key" ON "CashRegister"("restaurantId", "name");
ALTER TABLE "CashRegister" ADD CONSTRAINT "CashRegister_restaurantId_fkey" FOREIGN KEY ("restaurantId") REFERENCES "Restaurant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------
-- Turnos
-- ---------------------------------------------------------------------------
CREATE TABLE "CashShift" (
    "id" SERIAL NOT NULL,
    "restaurantId" INTEGER NOT NULL DEFAULT (current_setting('app.restaurant_id'::text, true))::integer,
    "registerId" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "openingCash" DOUBLE PRECISION NOT NULL,
    "openedById" INTEGER,
    "openedByName" TEXT NOT NULL,
    "openedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "closedById" INTEGER,
    "closedByName" TEXT,
    "closedAt" TIMESTAMP(3),
    "expectedCash" DOUBLE PRECISION,
    "countedCash" DOUBLE PRECISION,
    "difference" DOUBLE PRECISION,
    "closeNote" TEXT NOT NULL DEFAULT '',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CashShift_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "CashShift_restaurantId_openedAt_idx" ON "CashShift"("restaurantId", "openedAt");
CREATE INDEX "CashShift_registerId_status_idx" ON "CashShift"("registerId", "status");
-- Un solo turno abierto por caja (Prisma no sabe expresar este índice parcial)
CREATE UNIQUE INDEX "CashShift_registerId_open_key" ON "CashShift"("registerId") WHERE "status" = 'OPEN';
ALTER TABLE "CashShift" ADD CONSTRAINT "CashShift_restaurantId_fkey" FOREIGN KEY ("restaurantId") REFERENCES "Restaurant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CashShift" ADD CONSTRAINT "CashShift_registerId_fkey" FOREIGN KEY ("registerId") REFERENCES "CashRegister"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CashShift" ADD CONSTRAINT "CashShift_openedById_fkey" FOREIGN KEY ("openedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "CashShift" ADD CONSTRAINT "CashShift_closedById_fkey" FOREIGN KEY ("closedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------
-- Movimientos de efectivo
-- ---------------------------------------------------------------------------
CREATE TABLE "CashMovement" (
    "id" SERIAL NOT NULL,
    "restaurantId" INTEGER NOT NULL DEFAULT (current_setting('app.restaurant_id'::text, true))::integer,
    "shiftId" INTEGER NOT NULL,
    "type" TEXT NOT NULL,
    "amount" DOUBLE PRECISION NOT NULL,
    "reason" TEXT NOT NULL,
    "userId" INTEGER,
    "userName" TEXT NOT NULL,
    "authorizedById" INTEGER,
    "authorizedByName" TEXT,
    "expenseId" INTEGER,
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "voidReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CashMovement_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "CashMovement_restaurantId_createdAt_idx" ON "CashMovement"("restaurantId", "createdAt");
CREATE INDEX "CashMovement_shiftId_idx" ON "CashMovement"("shiftId");
ALTER TABLE "CashMovement" ADD CONSTRAINT "CashMovement_restaurantId_fkey" FOREIGN KEY ("restaurantId") REFERENCES "Restaurant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CashMovement" ADD CONSTRAINT "CashMovement_shiftId_fkey" FOREIGN KEY ("shiftId") REFERENCES "CashShift"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "CashMovement" ADD CONSTRAINT "CashMovement_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "CashMovement" ADD CONSTRAINT "CashMovement_authorizedById_fkey" FOREIGN KEY ("authorizedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "CashMovement" ADD CONSTRAINT "CashMovement_expenseId_fkey" FOREIGN KEY ("expenseId") REFERENCES "Expense"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------
-- Cobros, gastos y aparatos ligados al turno / a la caja
-- ---------------------------------------------------------------------------
ALTER TABLE "Payment" ADD COLUMN "shiftId" INTEGER;
CREATE INDEX "Payment_shiftId_idx" ON "Payment"("shiftId");
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_shiftId_fkey" FOREIGN KEY ("shiftId") REFERENCES "CashShift"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "Expense" ADD COLUMN "shiftId" INTEGER;
CREATE INDEX "Expense_shiftId_idx" ON "Expense"("shiftId");
ALTER TABLE "Expense" ADD CONSTRAINT "Expense_shiftId_fkey" FOREIGN KEY ("shiftId") REFERENCES "CashShift"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "Device" ADD COLUMN "registerId" INTEGER;
ALTER TABLE "Device" ADD CONSTRAINT "Device_registerId_fkey" FOREIGN KEY ("registerId") REFERENCES "CashRegister"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------
-- Candado multi-restaurante (ver migración multi_restaurante)
-- ---------------------------------------------------------------------------
CREATE TRIGGER "Device_tenant_guard" BEFORE INSERT OR UPDATE OF "restaurantId", "registerId" ON "Device"
  FOR EACH ROW EXECUTE FUNCTION "tenant_guard"('registerId', 'CashRegister');
CREATE TRIGGER "CashShift_tenant_guard" BEFORE INSERT OR UPDATE OF "restaurantId", "registerId", "openedById", "closedById" ON "CashShift"
  FOR EACH ROW EXECUTE FUNCTION "tenant_guard"('registerId', 'CashRegister', 'openedById', 'User', 'closedById', 'User');
CREATE TRIGGER "CashMovement_tenant_guard" BEFORE INSERT OR UPDATE OF "restaurantId", "shiftId", "userId", "authorizedById", "expenseId" ON "CashMovement"
  FOR EACH ROW EXECUTE FUNCTION "tenant_guard"('shiftId', 'CashShift', 'userId', 'User', 'authorizedById', 'User', 'expenseId', 'Expense');

DROP TRIGGER "Payment_tenant_guard" ON "Payment";
CREATE TRIGGER "Payment_tenant_guard" BEFORE INSERT OR UPDATE OF "restaurantId", "orderId", "deviceId", "shiftId" ON "Payment"
  FOR EACH ROW EXECUTE FUNCTION "tenant_guard"('orderId', 'Order', 'deviceId', 'Device', 'shiftId', 'CashShift');
DROP TRIGGER "Expense_tenant_guard" ON "Expense";
CREATE TRIGGER "Expense_tenant_guard" BEFORE INSERT OR UPDATE OF "restaurantId", "supplierId", "shiftId" ON "Expense"
  FOR EACH ROW EXECUTE FUNCTION "tenant_guard"('supplierId', 'Supplier', 'shiftId', 'CashShift');
