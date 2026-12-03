"use client";

import { useTransition } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Check, CircleAlert, Loader2, OctagonX } from "lucide-react";
import { markSyncReviewed } from "@/app/offline-actions";
import { callAction } from "@/lib/client-action";
import { formatMoney } from "@/lib/config";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export const OP_LABEL: Record<string, string> = {
  "order.open": "Abrir cuenta",
  "order.addItem": "Agregar producto",
  "order.removeItem": "Quitar producto",
  "order.setName": "Nombre de la cuenta",
  "order.clear": "Vaciar cuenta",
  "order.cancelTakeout": "Cancelar pedido para llevar",
  "kitchen.orderReady": "Cocina: pedido listo",
  "kitchen.orderServed": "Pedido entregado",
  "payment.charge": "Cobro",
};

export interface ReviewRow {
  id: number;
  type: string;
  status: "CONFLICT" | "REJECTED";
  device: string;
  clientAt: string;
  syncedAt: string;
  /** Motivo del conflicto o del rechazo. */
  reason: string;
  /** "Mesa 4 · Familia López", "Para llevar · Juan"… */
  where: string | null;
  invoiceNumber: string | null;
  amount: number | null;
  reviewedBy: string | null;
  reviewedAt: string | null;
}

const when = (iso: string) => new Date(iso).toLocaleString("es-HN", { dateStyle: "medium", timeStyle: "short" });

/** Ajustes → Sin conexión: lo que llegó de los aparatos y necesita que alguien lo mire. */
export function SyncReview({ pending, reviewed }: { pending: ReviewRow[]; reviewed: ReviewRow[] }) {
  return (
    <section className="max-w-3xl mt-6 rounded-2xl border bg-card p-5 space-y-4">
      <div>
        <h2 className="font-semibold flex items-center gap-2">
          <CircleAlert className="size-4 text-primary" /> Por revisar
          {pending.length > 0 && (
            <span className="text-xs font-semibold rounded-full bg-amber-500/15 text-amber-300 px-2.5 py-1">{pending.length}</span>
          )}
        </h2>
        <p className="text-sm text-muted-foreground">
          Lo que hicieron los aparatos sin internet y no cuadró con el sistema al sincronizar. Los cobros con factura se guardan
          siempre (el cliente ya pagó): si hubo un cobro doble, anula la factura que sobra en Facturación.
        </p>
      </div>

      {pending.length === 0 ? (
        <p className="text-sm text-muted-foreground rounded-xl border border-dashed p-4">Todo en orden: no hay nada por revisar.</p>
      ) : (
        <ul className="divide-y rounded-xl border">
          {pending.map((r) => (
            <Row key={r.id} row={r} />
          ))}
        </ul>
      )}

      {reviewed.length > 0 && (
        <details className="text-sm">
          <summary className="cursor-pointer text-muted-foreground">Revisados recientemente ({reviewed.length})</summary>
          <ul className="divide-y rounded-xl border mt-2">
            {reviewed.map((r) => (
              <Row key={r.id} row={r} />
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

function Row({ row: r }: { row: ReviewRow }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const rejected = r.status === "REJECTED";
  return (
    <li className={cn("flex items-start gap-3 px-4 py-3", r.reviewedAt && "opacity-70")}>
      {rejected ? (
        <OctagonX className="size-5 text-red-400 shrink-0 mt-0.5" aria-label="Rechazada" />
      ) : (
        <CircleAlert className="size-5 text-amber-400 shrink-0 mt-0.5" aria-label="Conflicto" />
      )}
      <div className="flex-1 min-w-0 space-y-0.5">
        <p className="text-sm font-medium">
          {OP_LABEL[r.type] ?? r.type}
          {r.where ? ` · ${r.where}` : ""}
          <span className={cn("ml-2 text-xs font-semibold", rejected ? "text-red-400" : "text-amber-400")}>
            {rejected ? "No se aplicó" : "Se aplicó, revisar"}
          </span>
        </p>
        <p className="text-sm">{r.reason}</p>
        {(r.invoiceNumber || r.amount != null) && (
          <p className="text-xs text-muted-foreground tabular">
            {r.invoiceNumber ? `Factura ${r.invoiceNumber}` : ""}
            {r.invoiceNumber && r.amount != null ? " · " : ""}
            {r.amount != null ? formatMoney(r.amount) : ""}
          </p>
        )}
        <p className="text-xs text-muted-foreground">
          {r.device} · hecho {when(r.clientAt)} · llegó {when(r.syncedAt)}
        </p>
        {r.reviewedAt && (
          <p className="text-xs text-muted-foreground">
            Revisado por {r.reviewedBy ?? "—"} el {when(r.reviewedAt)}
          </p>
        )}
      </div>
      {!r.reviewedAt && (
        <Button
          variant="outline"
          className="h-9 rounded-xl shrink-0"
          disabled={pending}
          onClick={() =>
            start(async () => {
              const res = await callAction(() => markSyncReviewed(r.id));
              if (!res.success) return void toast.error(res.error);
              toast.success("Marcado como revisado");
              router.refresh();
            })
          }
        >
          {pending ? <Loader2 className="animate-spin" /> : <Check />} Revisado
        </Button>
      )}
    </li>
  );
}
