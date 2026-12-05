-- Eventos y encargos: cotizaciones con líneas de precio editable, anticipos y saldo.
-- SOLO AGREGA: con "eventsEnabled" apagado (por defecto) no cambia nada.

ALTER TABLE "Restaurant" ADD COLUMN "eventsEnabled" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Restaurant" ADD COLUMN "eventTypes" TEXT[] DEFAULT ARRAY['Cena navideña', 'Graduación', 'Bautizo', 'Cumpleaños', 'Boda', 'Encargo']::TEXT[];

-- ---------------------------------------------------------------------------
-- Eventos
-- ---------------------------------------------------------------------------
CREATE TABLE "Event" (
    "id" SERIAL NOT NULL,
    "restaurantId" INTEGER NOT NULL DEFAULT (current_setting('app.restaurant_id'::text, true))::integer,
    "number" INTEGER NOT NULL,
    "type" TEXT NOT NULL,
    "title" TEXT NOT NULL DEFAULT '',
    "customerName" TEXT NOT NULL,
    "customerPhone" TEXT NOT NULL DEFAULT '',
    "date" TIMESTAMP(3) NOT NULL,
    "guests" INTEGER,
    "place" TEXT NOT NULL DEFAULT '',
    "notes" TEXT NOT NULL DEFAULT '',
    "status" TEXT NOT NULL DEFAULT 'QUOTE',
    "total" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "paid" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "cancelReason" TEXT,
    "createdBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Event_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "Event_restaurantId_number_key" ON "Event"("restaurantId", "number");
CREATE INDEX "Event_restaurantId_date_idx" ON "Event"("restaurantId", "date");
ALTER TABLE "Event" ADD CONSTRAINT "Event_restaurantId_fkey" FOREIGN KEY ("restaurantId") REFERENCES "Restaurant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------
-- Líneas de la cotización
-- ---------------------------------------------------------------------------
CREATE TABLE "EventItem" (
    "id" SERIAL NOT NULL,
    "restaurantId" INTEGER NOT NULL DEFAULT (current_setting('app.restaurant_id'::text, true))::integer,
    "eventId" INTEGER NOT NULL,
    "productId" INTEGER,
    "name" TEXT NOT NULL,
    "quantity" DOUBLE PRECISION NOT NULL,
    "unitPrice" DOUBLE PRECISION NOT NULL,
    "position" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "EventItem_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "EventItem_eventId_idx" ON "EventItem"("eventId");
ALTER TABLE "EventItem" ADD CONSTRAINT "EventItem_restaurantId_fkey" FOREIGN KEY ("restaurantId") REFERENCES "Restaurant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "EventItem" ADD CONSTRAINT "EventItem_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "Event"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "EventItem" ADD CONSTRAINT "EventItem_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------
-- Anticipos
-- ---------------------------------------------------------------------------
CREATE TABLE "EventPayment" (
    "id" SERIAL NOT NULL,
    "restaurantId" INTEGER NOT NULL DEFAULT (current_setting('app.restaurant_id'::text, true))::integer,
    "eventId" INTEGER NOT NULL,
    "amount" DOUBLE PRECISION NOT NULL,
    "method" TEXT NOT NULL,
    "reference" TEXT NOT NULL DEFAULT '',
    "receivedBy" TEXT NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "voidReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EventPayment_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "EventPayment_eventId_idx" ON "EventPayment"("eventId");
CREATE INDEX "EventPayment_restaurantId_receivedAt_idx" ON "EventPayment"("restaurantId", "receivedAt");
ALTER TABLE "EventPayment" ADD CONSTRAINT "EventPayment_restaurantId_fkey" FOREIGN KEY ("restaurantId") REFERENCES "Restaurant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "EventPayment" ADD CONSTRAINT "EventPayment_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "Event"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------
-- Candado multi-restaurante (ver migración multi_restaurante)
-- ---------------------------------------------------------------------------
CREATE TRIGGER "EventItem_tenant_guard" BEFORE INSERT OR UPDATE OF "restaurantId", "eventId", "productId" ON "EventItem"
  FOR EACH ROW EXECUTE FUNCTION "tenant_guard"('eventId', 'Event', 'productId', 'Product');
CREATE TRIGGER "EventPayment_tenant_guard" BEFORE INSERT OR UPDATE OF "restaurantId", "eventId" ON "EventPayment"
  FOR EACH ROW EXECUTE FUNCTION "tenant_guard"('eventId', 'Event');
