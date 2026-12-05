-- Turnos de caja sin conexión: cuándo llegó el cierre al servidor (puede ser después de closedAt)
ALTER TABLE "CashShift" ADD COLUMN "closeRecordedAt" TIMESTAMP(3);
