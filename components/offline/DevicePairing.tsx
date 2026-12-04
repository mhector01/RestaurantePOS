"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { ArrowLeft, CloudOff, Loader2, MonitorSmartphone, RefreshCw, ShieldCheck, TriangleAlert, Unplug } from "lucide-react";
import { toast } from "sonner";
import {
  forgetThisBrowser,
  getStoredDevice,
  getStoredSnapshot,
  isPairedHint,
  pairThisBrowser,
  pendingOperations,
  type StoredDevice,
  type StoredSnapshot,
} from "@/lib/offline/device";
import { DeviceGoneError, invoiceNumbersLeft, needsInvoices, prepareServiceWorker, syncCycle } from "@/lib/offline/sync";
import { KIND_LABEL } from "@/components/settings/DevicesManager";
import { BrandLogo } from "@/components/Brand";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ConfirmAction } from "@/components/pos/ConfirmAction";
import { InstallApp } from "./InstallApp";

interface Local {
  device: StoredDevice;
  snapshot?: StoredSnapshot;
  pending: number;
  blockError?: string;
  syncError?: string;
}

/** /aparato: emparejar este navegador y ver qué tiene guardado para trabajar sin internet. */
export function DevicePairing({ business, enabled }: { business: string; enabled: boolean }) {
  const [local, setLocal] = useState<Local | null | undefined>(undefined); // undefined = cargando
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    if (!isPairedHint()) return setLocal(null);
    const device = await getStoredDevice();
    if (!device) return setLocal(null);
    setLocal({ device, snapshot: await getStoredSnapshot(), pending: await pendingOperations() });
  }, []);

  const sync = useCallback(async () => {
    setBusy(true);
    try {
      const ready = await syncCycle();
      await prepareServiceWorker().catch(() => false);
      const device = await getStoredDevice();
      if (device) setLocal({ device, snapshot: ready.snapshot, pending: ready.pending, blockError: ready.blockError });
    } catch (e) {
      if (e instanceof DeviceGoneError) {
        await forgetThisBrowser();
        toast.error(`El servidor ya no acepta este aparato: ${e.message}`);
        setLocal(null);
      } else {
        const message = e instanceof TypeError ? "No hay conexión con el servidor." : e instanceof Error ? e.message : String(e);
        setLocal((prev) => (prev ? { ...prev, syncError: message } : prev));
      }
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div className="min-h-dvh bg-ink-950 flex flex-col p-4">
      <Link href="/" className="inline-flex items-center gap-2 text-ink-400 hover:text-white text-sm font-medium h-11 px-2 self-start">
        <ArrowLeft className="size-5" /> Volver al punto de venta
      </Link>
      <div className="flex-1 flex items-center justify-center pb-10">
        <div className="bg-card border w-full max-w-md rounded-3xl p-8 shadow-2xl shadow-black/40">
          <BrandLogo className="h-16 mb-6 -ml-1" priority />
          <h1 className="text-2xl font-semibold flex items-center gap-2">
            <MonitorSmartphone className="size-5 text-primary" /> Aparato sin conexión
          </h1>
          {!enabled ? (
            <p className="text-muted-foreground mt-2">
              <span className="text-foreground font-medium">{business}</span> no tiene activado el modo sin conexión. Pídelo a
              soporte de Ristemo.
            </p>
          ) : local === undefined ? (
            <Loader2 className="size-6 animate-spin text-muted-foreground mt-6" />
          ) : local === null ? (
            <PairForm business={business} onPaired={sync} />
          ) : (
            <Status local={local} busy={busy} onSync={sync} onForget={() => setLocal(null)} />
          )}
        </div>
      </div>
    </div>
  );
}

function PairForm({ business, onPaired }: { business: string; onPaired: () => Promise<void> }) {
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setError("");
    const res = await pairThisBrowser(code);
    if ("error" in res) {
      setError(res.error);
      setLoading(false);
      return;
    }
    toast.success(`Emparejado como ${res.device.name}`);
    await onPaired();
    setLoading(false);
  };

  return (
    <>
      <p className="text-muted-foreground mt-1">
        Empareja este navegador con <span className="text-foreground font-medium">{business}</span> para que siga trabajando si se
        va el internet. El código se crea en Ajustes → Sin conexión.
      </p>
      <form onSubmit={submit} className="mt-6 space-y-4">
        <label className="block space-y-1.5">
          <span className="text-sm font-medium">Código</span>
          <Input
            value={code}
            onChange={(e) => setCode(e.target.value.toUpperCase())}
            placeholder="ABCD-2345"
            autoFocus
            autoComplete="off"
            autoCapitalize="characters"
            spellCheck={false}
            maxLength={12}
            className="h-14 rounded-xl text-center font-mono text-2xl tracking-[0.2em]"
          />
        </label>
        {error && <p className="text-sm text-red-400">{error}</p>}
        <Button type="submit" className="h-12 w-full rounded-xl" disabled={loading || code.replace(/[^A-Z0-9]/g, "").length < 8}>
          {loading && <Loader2 className="animate-spin" />} Emparejar
        </Button>
      </form>
    </>
  );
}

function Status({ local, busy, onSync, onForget }: { local: Local; busy: boolean; onSync: () => void; onForget: () => void }) {
  const { device, snapshot: s } = local;
  const left = s ? invoiceNumbersLeft(s.invoiceBlocks) : 0;
  const invoices = s ? needsInvoices(s) : false;
  const ok = !!s && (!invoices || left > 0);

  const forget = async () => {
    const res = await forgetThisBrowser();
    if (res.keptPending > 0) {
      return {
        success: false,
        error: `Quedan ${res.keptPending} cambios sin subir: conéctate a internet antes de olvidar este aparato.`,
      };
    }
    onForget();
    return { success: true };
  };

  return (
    <div className="mt-4 space-y-4">
      <div className="rounded-xl border p-4 space-y-1">
        <p className="font-medium">{device.device.name}</p>
        <p className="text-sm text-muted-foreground">
          {KIND_LABEL[device.device.kind] ?? device.device.kind}
          {device.device.canInvoice ? " · cobra y factura" : " · no factura"}
        </p>
      </div>

      <div className={ok ? "text-emerald-300" : "text-amber-300"}>
        <p className="flex items-center gap-2 font-medium">
          {ok ? <ShieldCheck className="size-4" /> : <TriangleAlert className="size-4" />}
          {ok ? "Listo para trabajar sin conexión" : s ? "Faltan números de factura" : "Todavía no tiene copia de los datos"}
        </p>
      </div>

      {s && (
        <ul className="text-sm space-y-1 text-muted-foreground">
          <li>
            Copia del {new Date(s.fetchedAt).toLocaleString("es-HN", { dateStyle: "medium", timeStyle: "short" })}
          </li>
          <li>
            {s.catalog.products.length} productos · {s.catalog.tables.filter((t) => t.number > 0).length} mesas ·{" "}
            {s.openOrders.length} cuentas abiertas
          </li>
          {invoices && <li>{left} números de factura apartados</li>}
          {local.pending > 0 && <li className="text-amber-300">{local.pending} cambios por subir</li>}
        </ul>
      )}
      {local.blockError && <p className="text-sm text-amber-300">No se pudieron apartar facturas: {local.blockError}</p>}
      {local.syncError && (
        <p className="text-sm text-amber-300 flex items-center gap-2">
          <CloudOff className="size-4 shrink-0" /> {local.syncError}
        </p>
      )}

      <p className="text-xs text-muted-foreground">
        Mientras tenga internet, este aparato actualiza su copia cada minuto. Si se va el internet, pasa solo a la pantalla sin
        conexión: en una caja se siguen tomando pedidos, y al volver la conexión se suben solos.
      </p>

      <InstallApp />

      <div className="flex flex-col sm:flex-row gap-2">
        <Button className="h-11 rounded-xl flex-1" onClick={onSync} disabled={busy}>
          {busy ? <Loader2 className="animate-spin" /> : <RefreshCw />} Actualizar ahora
        </Button>
        <ConfirmAction
          title="¿Olvidar este aparato?"
          description="Se borra la copia guardada en este navegador. En el panel, el aparato sigue registrado hasta que el dueño lo dé de baja."
          confirmLabel="Olvidar"
          successMessage="Este navegador ya no es un aparato sin conexión"
          action={forget}
        >
          <Button variant="outline" className="h-11 rounded-xl">
            <Unplug /> Olvidar
          </Button>
        </ConfirmAction>
      </div>
    </div>
  );
}
