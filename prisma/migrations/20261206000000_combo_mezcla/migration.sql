-- Partes de combo que se pueden mezclar (ej. cubeta de cervezas: el mesero reparte las unidades entre marcas)
ALTER TABLE "ComboSlot" ADD COLUMN "mixed" BOOLEAN NOT NULL DEFAULT false;
