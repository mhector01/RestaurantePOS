-- Anticipos de eventos en la caja del turno y comprobante de pago. SOLO AGREGA.
-- Un anticipo en efectivo entra al turno abierto como movimiento EVENT_DEPOSIT (y su devolución,
-- si el turno ya cerró, como EVENT_REFUND en el turno abierto de ese momento).

ALTER TABLE "EventPayment" ADD COLUMN "number" INTEGER;
ALTER TABLE "EventPayment" ADD COLUMN "shiftId" INTEGER;

-- Número de comprobante para los anticipos que ya existen (por restaurante, en orden)
UPDATE "EventPayment" p SET "number" = n.rn
FROM (SELECT id, ROW_NUMBER() OVER (PARTITION BY "restaurantId" ORDER BY id) AS rn FROM "EventPayment") n
WHERE p.id = n.id;

CREATE UNIQUE INDEX "EventPayment_restaurantId_number_key" ON "EventPayment"("restaurantId", "number");
CREATE INDEX "EventPayment_shiftId_idx" ON "EventPayment"("shiftId");
ALTER TABLE "EventPayment" ADD CONSTRAINT "EventPayment_shiftId_fkey" FOREIGN KEY ("shiftId") REFERENCES "CashShift"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "CashMovement" ADD COLUMN "eventPaymentId" INTEGER;
ALTER TABLE "CashMovement" ADD CONSTRAINT "CashMovement_eventPaymentId_fkey" FOREIGN KEY ("eventPaymentId") REFERENCES "EventPayment"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Candado multi-restaurante
DROP TRIGGER "EventPayment_tenant_guard" ON "EventPayment";
CREATE TRIGGER "EventPayment_tenant_guard" BEFORE INSERT OR UPDATE OF "restaurantId", "eventId", "shiftId" ON "EventPayment"
  FOR EACH ROW EXECUTE FUNCTION "tenant_guard"('eventId', 'Event', 'shiftId', 'CashShift');
DROP TRIGGER "CashMovement_tenant_guard" ON "CashMovement";
CREATE TRIGGER "CashMovement_tenant_guard" BEFORE INSERT OR UPDATE OF "restaurantId", "shiftId", "userId", "authorizedById", "expenseId", "eventPaymentId" ON "CashMovement"
  FOR EACH ROW EXECUTE FUNCTION "tenant_guard"('shiftId', 'CashShift', 'userId', 'User', 'authorizedById', 'User', 'expenseId', 'Expense', 'eventPaymentId', 'EventPayment');
