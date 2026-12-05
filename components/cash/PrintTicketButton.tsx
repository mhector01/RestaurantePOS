"use client";

import { useEffect } from "react";
import { Printer } from "lucide-react";
import { Button } from "@/components/ui/button";

/** Imprime el ticket (.print-area). Con `auto`, lo imprime solo al abrir la página (después del cierre). */
export function PrintTicketButton({ auto = false }: { auto?: boolean }) {
  useEffect(() => {
    if (!auto) return;
    const t = setTimeout(() => window.print(), 400);
    return () => clearTimeout(t);
  }, [auto]);
  return (
    <Button variant="outline" className="h-11 rounded-xl" onClick={() => window.print()}>
      <Printer /> Imprimir
    </Button>
  );
}
