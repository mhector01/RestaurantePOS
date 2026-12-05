-- Condiciones que salen al pie de la cotización en PDF (eventos y encargos). Solo agrega.
ALTER TABLE "Restaurant" ADD COLUMN "quoteTerms" TEXT NOT NULL DEFAULT '';
