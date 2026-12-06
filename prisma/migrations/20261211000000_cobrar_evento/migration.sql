-- Cobrar un evento: una venta por el total con una sola factura. SOLO AGREGA.
-- Payment.prepaid es la parte del total que ya se pagó con anticipos (entró a la caja cuando se recibió),
-- así la venta cuenta completa pero el efectivo del turno solo suma el saldo cobrado al final.

ALTER TABLE "Payment" ADD COLUMN "prepaid" DOUBLE PRECISION NOT NULL DEFAULT 0;

ALTER TABLE "Event" ADD COLUMN "paymentId" INTEGER;
CREATE UNIQUE INDEX "Event_paymentId_key" ON "Event"("paymentId");
ALTER TABLE "Event" ADD CONSTRAINT "Event_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "Payment"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Candado multi-restaurante
CREATE TRIGGER "Event_tenant_guard" BEFORE INSERT OR UPDATE OF "restaurantId", "paymentId" ON "Event"
  FOR EACH ROW EXECUTE FUNCTION "tenant_guard"('paymentId', 'Payment');
