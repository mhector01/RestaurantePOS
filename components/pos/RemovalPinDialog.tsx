"use client";

import { useCallback } from "react";
import { toast } from "sonner";
import { PinPad } from "@/components/PinPad";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { callAction } from "@/lib/client-action";

export interface RemovalRequest {
  title: string;
  /** Aviso cuando se autorizó. */
  success: string;
  run: (pin: string) => Promise<{ success: boolean; error?: string }>;
}

/** Teclado para que un encargado autorice quitar productos, vaciar la cuenta o cancelar el pedido. */
export function RemovalPinDialog({ request, onClose }: { request: RemovalRequest | null; onClose: () => void }) {
  const authorize = useCallback(
    async (pin: string) => {
      if (!request) return null;
      const res = await callAction(() => request.run(pin));
      if (!res.success) return res.error ?? "No se pudo autorizar";
      toast.success(request.success);
      return null;
    },
    [request]
  );
  return (
    <Dialog open={!!request} onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="sm:max-w-sm rounded-2xl" showCloseButton={false}>
        <DialogTitle className="sr-only">{request?.title}</DialogTitle>
        <DialogDescription className="sr-only">Hace falta el PIN de un encargado</DialogDescription>
        {request && <PinPad variant="inline" title={request.title} subtitle="PIN de un encargado para autorizar" onPin={authorize} onSuccess={onClose} />}
        <Button variant="outline" className="h-11 rounded-xl" onClick={onClose}>
          No quitar
        </Button>
      </DialogContent>
    </Dialog>
  );
}
