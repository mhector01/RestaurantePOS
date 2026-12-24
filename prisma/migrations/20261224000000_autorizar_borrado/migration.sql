-- PIN de encargado para quitar productos de una cuenta, y registro de lo que se quitó. SOLO AGREGA.
-- Con "removalPin" apagado (por defecto) no cambia nada ni se registra nada.

ALTER TABLE "Restaurant" ADD COLUMN "removalPin" BOOLEAN NOT NULL DEFAULT false;

-- Todo va copiado como texto: la cuenta se borra al quedar vacía y el registro debe quedar.
CREATE TABLE "OrderRemoval" (
    "id" SERIAL NOT NULL,
    "restaurantId" INTEGER NOT NULL DEFAULT (current_setting('app.restaurant_id'::text, true))::integer,
    "kind" TEXT NOT NULL,
    "orderId" INTEGER NOT NULL,
    "place" TEXT NOT NULL,
    "product" TEXT NOT NULL,
    "detail" TEXT NOT NULL DEFAULT '',
    "quantity" INTEGER NOT NULL,
    "amount" DOUBLE PRECISION NOT NULL,
    "userName" TEXT NOT NULL,
    "authorizedByName" TEXT,
    "offline" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OrderRemoval_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "OrderRemoval_restaurantId_createdAt_idx" ON "OrderRemoval"("restaurantId", "createdAt");
ALTER TABLE "OrderRemoval" ADD CONSTRAINT "OrderRemoval_restaurantId_fkey" FOREIGN KEY ("restaurantId") REFERENCES "Restaurant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
