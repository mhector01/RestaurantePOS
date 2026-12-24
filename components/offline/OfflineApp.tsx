"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ComponentProps } from "react";
import type NextLink from "next/link";
import { toast } from "sonner";
import { CloudOff, Loader2, RefreshCw, TriangleAlert, Wifi } from "lucide-react";
import { hashPinHex } from "@/lib/offline/pin";
import { DeviceGoneError, type StoredSnapshot } from "@/lib/offline/device";
import * as L from "@/lib/offline/local-ops";
import * as C from "@/lib/offline/local-cash";
import { chargeLocal, type ChargeRequest, type LocalPayment } from "@/lib/offline/local-charge";
import { commitLocal, loadLocalState, pushQueue, resetFromSnapshot, usedByBlock, type PushResult } from "@/lib/offline/queue";
import { refreshSnapshot } from "@/lib/offline/sync";
import { PinPad } from "@/components/PinPad";
import { PosActionsProvider, type PosActions } from "@/components/pos/PosActions";
import type { ComboSelection } from "@/lib/combo-select";
import { Button } from "@/components/ui/button";
import { OfflineFloor, OfflineOrder, OfflineTakeouts, type Waiter } from "./OfflineViews";

const WAITER_KEY = "ristemo-offline-mesero";
const CHECK_EVERY_MS = 10_000;

export type View = { name: "floor" } | { name: "takeouts" } | { name: "order"; tableId: number; orderId?: number };

/** "/mesa/3" → vista de la mesa 3, etc. null si no es una pantalla de servicio. */
export function viewFromPath(path: string): View | null {
  const clean = path.split(/[?#]/)[0].replace(/\/+$/, "") || "/";
  if (clean === "/") return { name: "floor" };
  if (clean === "/llevar") return { name: "takeouts" };
  const mesa = /^\/mesa\/(\d+)$/.exec(clean);
  if (mesa) return { name: "order", tableId: Number(mesa[1]) };
  const llevar = /^\/llevar\/(\d+)$/.exec(clean);
  if (llevar) return { name: "order", tableId: -1, orderId: Number(llevar[1]) };
  return null;
}

function readWaiter(snapshot: StoredSnapshot): Waiter | null {
  try {
    const saved = JSON.parse(sessionStorage.getItem(WAITER_KEY) ?? "null") as Waiter | null;
    return saved && snapshot.catalog.users.some((u) => u.id === saved.id) ? saved : null;
  } catch {
    return null;
  }
}

function backTarget() {
  const from = new URLSearchParams(window.location.search).get("desde") ?? "/";
  return from.startsWith("/") && !from.startsWith("//") && !from.startsWith("/sin-conexion") ? from : "/";
}

async function serverReachable() {
  try {
    const res = await fetch(`/api/sync/snapshot?ping=${Date.now()}`, { method: "HEAD", cache: "no-store" });
    return res.status < 500;
  } catch {
    return false;
  }
}

type Connection =
  | { kind: "offline" }
  | { kind: "syncing" }
  | { kind: "back"; problems: PushResult["problems"] }
  | { kind: "error"; message: string };

/**
 * Fase 2: la caja sigue atendiendo y cobrando sin internet. Arma las mismas pantallas de siempre
 * (FloorPlan, OrderWorkspace…) con los datos del aparato y les da, por PosActionsProvider, acciones
 * que guardan en el aparato (lib/offline/local-ops.ts) y encolan lo que hay que subir.
 */
export function OfflineApp({ snapshot: initialSnapshot, initialState, initialPending, initialPayments }: {
  snapshot: StoredSnapshot;
  initialState: L.LocalState;
  initialPending: number;
  /** Cobros hechos sin conexión (para reimprimir y no repetir números de factura). */
  initialPayments: LocalPayment[];
}) {
  const [snapshot, setSnapshot] = useState(initialSnapshot);
  const [local, setLocal] = useState(initialState);
  const [pending, setPending] = useState(initialPending);
  const [waiter, setWaiter] = useState<Waiter | null>(() => readWaiter(initialSnapshot));
  const [view, setView] = useState<View>(() => viewFromPath(backTarget()) ?? { name: "floor" });
  const [connection, setConnection] = useState<Connection>({ kind: "offline" });
  const [payments, setPayments] = useState(initialPayments);
  const paymentsRef = useRef(initialPayments);
  const snapshotRef = useRef(initialSnapshot);

  // Los cambios se aplican uno tras otro sobre el último estado (aunque se toque rápido).
  const stateRef = useRef(local);
  const chain = useRef<Promise<unknown>>(Promise.resolve());
  const waiterRef = useRef(waiter);
  useEffect(() => {
    waiterRef.current = waiter;
  }, [waiter]);

  const catalog = snapshot.catalog;

  const run = useCallback(
    <R extends object>(fn: (s: L.LocalState, ctx: L.OpCtx) => L.Outcome<R> | Promise<L.Outcome<R>>) => {
      const next = chain.current.then(async () => {
        const out = await fn(stateRef.current, { catalog, waiterId: waiterRef.current?.id ?? null, shiftId: snapshotRef.current.shiftId });
        if ("error" in out) return out;
        if (out.ops.length > 0) {
          const payment = "payment" in out ? (out.payment as LocalPayment) : undefined;
          await commitLocal(out.state, out.ops, payment);
          if (payment) {
            paymentsRef.current = [payment, ...paymentsRef.current];
            setPayments(paymentsRef.current);
          }
          stateRef.current = out.state;
          setLocal(out.state);
          setPending((p) => p + out.ops.length);
        }
        return out;
      });
      chain.current = next.catch(() => {});
      return next.catch((e: unknown) => {
        console.error(e);
        return { error: "No se pudo guardar en el aparato." } as const;
      });
    },
    [catalog]
  );

  const viewRef = useRef(view);
  const navigate = useCallback((href: string) => {
    const v = viewFromPath(href);
    if (v) {
      setView(v);
      viewRef.current = v;
      // La vista queda en la dirección: si la página se recarga (o al volver en línea) se abre la misma.
      window.history.replaceState(null, "", `/sin-conexion?desde=${encodeURIComponent(href)}`);
      window.scrollTo(0, 0);
    } else toast("No disponible sin conexión.");
  }, []);

  /** Cobro sin conexión: factura con el siguiente número del bloque de este aparato. */
  const charge = useCallback(
    async (req: ChargeRequest) => {
      const r = await run((s, c) =>
        chargeLocal(
          s,
          c,
          {
            canInvoice: snapshotRef.current.device.canInvoice,
            blocks: snapshotRef.current.invoiceBlocks,
            usedByBlock: usedByBlock(paymentsRef.current),
            hashPin: (pin) => hashPinHex(c.catalog.rules.pinKey, pin),
          },
          req
        )
      );
      return "error" in r ? { error: r.error } : (r as { payment: LocalPayment }).payment;
    },
    [run]
  );

  const actions = useMemo<PosActions>(() => {
    // Turnos de caja: quién es cada quien según el catálogo del aparato
    const cashPerson = (id: number | undefined | null): C.CashPerson | null => {
      const u = id ? catalog.users.find((x) => x.id === id) : undefined;
      return u ? { id: u.id, name: u.name, role: u.role, canHandleCash: !!u.canHandleCash } : null;
    };
    const cashPersonByPin = async (pin: string) => {
      if (!/^\d{4}$/.test(pin)) return null;
      const hash = await hashPinHex(catalog.rules.pinKey, pin);
      return cashPerson(catalog.users.find((u) => u.pinHash === hash)?.id);
    };
    // Quitar productos: igual que removalPermission de app/actions.ts, con los PIN del catálogo
    const removalPermission = async (pin?: string): Promise<{ error: string } | { auth?: L.RemovalAuth }> => {
      if (!catalog.rules.removalPin) return {};
      let manager = cashPerson(waiterRef.current?.id);
      if (manager?.role !== "ADMIN") {
        if (!pin) return { error: "Hace falta el PIN de un encargado" };
        manager = await cashPersonByPin(pin);
        if (!manager) return { error: "PIN incorrecto" };
        if (manager.role !== "ADMIN") return { error: `${manager.name} no es encargado` };
      }
      return { auth: { authorizedById: manager.id, authorizedByName: manager.name } };
    };
    const cashResult = (r: { error: string } | object) => ("error" in r ? { success: false, error: r.error as string } : { success: true });

    const ok = <T extends object>(r: { error: string } | T) => ("error" in r ? { success: false as const, error: r.error } : null);
    const value = {
      addProductToOrder: async (tableId: number, productId: number, orderId?: number, selection?: ComboSelection) => {
        const r = await run((s, c) => L.addItem(s, c, { tableId, productId, orderId, selection }));
        return "error" in r ? { error: r.error } : { success: true };
      },
      incrementOrderItem: async (lineId: number) => {
        await run((s, c) => L.incrementItem(s, c, lineId));
      },
      removeProductFromOrder: async (lineId: number, _mesaId: number, pin?: string) => {
        const p = await removalPermission(pin);
        if ("error" in p) return { success: false, error: p.error };
        return cashResult(await run((s, c) => L.removeOne(s, c, lineId, p.auth)));
      },
      clearOrder: async (orderId: number, _mesaId: number, pin?: string) => {
        const p = await removalPermission(pin);
        if ("error" in p) return { success: false, error: p.error };
        return cashResult(await run((s, c) => L.clearOrder(s, c, orderId, p.auth)));
      },
      setOrderName: async (tableId: number, orderId: number | null, name: string, phone?: string | null) => {
        const r = await run((s, c) => L.setName(s, c, { tableId, orderId, name, phone }));
        return ok(r) ?? { success: true, orderId: "orderId" in r ? r.orderId : null };
      },
      createTakeoutOrder: async (name: string, phone?: string | null) => {
        const r = await run((s, c) => L.createTakeout(s, c, { name, phone }));
        return ok(r) ?? { success: true, orderId: "orderId" in r ? r.orderId : undefined };
      },
      cancelTakeoutOrder: async (orderId: number, pin?: string) => {
        const p = await removalPermission(pin);
        if ("error" in p) return { success: false, error: p.error };
        const r = await run((s, c) => L.cancelTakeout(s, c, orderId, p.auth));
        return ok(r) ?? { success: true };
      },
      markOrderServed: async (orderId: number) => {
        await run((s, c) => L.markOrderServed(s, c, orderId));
      },
      markTableServed: async (tableId: number) => {
        await run((s, c) => L.markTableServed(s, c, tableId));
      },
      processFullPayment: async (
        orderId: number,
        _mesaId: number,
        method: string,
        customer?: ChargeRequest["customer"],
        discount?: ChargeRequest["discount"],
        tip?: ChargeRequest["tip"],
        extra?: ChargeRequest["extra"]
      ) => charge({ orderId, items: null, method, customer, discount, tip, extra }),
      processProductPayment: async (
        orderId: number,
        _mesaId: number,
        items: { id: number; quantity: number }[],
        method: string,
        customer?: ChargeRequest["customer"],
        discount?: ChargeRequest["discount"],
        tip?: ChargeRequest["tip"],
        extra?: ChargeRequest["extra"]
      ) => charge({ orderId, items, method, customer, discount, tip, extra }),
      enableCounter: async () => {
        toast("Habilita el mostrador para llevar cuando vuelva el internet.");
      },
      loginWaiter: async (pin: string) => {
        if (!/^\d{4}$/.test(pin)) return { error: "PIN incorrecto" };
        const hash = await hashPinHex(catalog.rules.pinKey, pin);
        const user = catalog.users.find((u) => u.pinHash === hash);
        if (!user) return { error: "PIN incorrecto" };
        const w = { id: user.id, name: user.name };
        try {
          sessionStorage.setItem(WAITER_KEY, JSON.stringify(w));
        } catch {
          /* sin sessionStorage: dura mientras la página esté abierta */
        }
        setWaiter(w);
        return { success: true, name: user.name };
      },
      logoutWaiter: async () => {
        try {
          sessionStorage.removeItem(WAITER_KEY);
        } catch {
          /* sin sessionStorage */
        }
        setWaiter(null);
      },
      // --- Turnos de caja sin conexión (lib/offline/local-cash.ts). Anular y cambiar de caja necesitan conexión.
      openShift: async ({ openingCash, pin }: { openingCash: number; pin?: string }) => {
        const by = pin ? await cashPersonByPin(pin) : cashPerson(waiterRef.current?.id);
        if (!by) return { success: false, error: pin ? "PIN incorrecto" : "Entra con tu PIN primero" };
        return cashResult(await run((s, c) => C.openShiftLocal(s, c, { openingCash, by })));
      },
      addCashMovement: async (input: { type: string; amount: number; reason: string; category?: string; pin?: string }) => {
        const by = cashPerson(waiterRef.current?.id);
        if (!by) return { success: false, error: "Entra con tu PIN primero" };
        const manager = input.pin ? await cashPersonByPin(input.pin) : null;
        if (input.pin && !manager) return { success: false, error: "PIN incorrecto" };
        return cashResult(await run((s, c) => C.addMovementLocal(s, c, { ...input, by, manager })));
      },
      voidCashMovement: async () => ({
        success: false,
        error: "Anular un movimiento necesita conexión. Si urge, anota una entrada por el mismo monto y explícalo en el motivo.",
      }),
      closeShift: async ({ countedCash, note, pin }: { countedCash: number; note?: string; pin?: string }) => {
        const by = pin ? await cashPersonByPin(pin) : cashPerson(waiterRef.current?.id);
        if (!by) return { success: false, error: pin ? "PIN incorrecto" : "Entra con tu PIN primero" };
        return cashResult(await run((s, c) => C.closeShiftLocal(s, c, { countedCash, note, by })));
      },
      chooseRegister: async () => ({ success: false, error: "Cambiar de caja necesita conexión." }),
      navigate,
      refresh: () => {},
      Link: offlineLink(navigate),
    };
    // Mismas firmas que las acciones del servidor; los tipos de retorno son compatibles en uso.
    return value as unknown as PosActions;
  }, [run, navigate, catalog, charge]);

  // --- Volver a conectar: subir la cola, bajar lo nuevo y ofrecer volver al sistema en línea
  const busy = useRef(false);
  const check = useCallback(async () => {
    if (busy.current) return;
    busy.current = true;
    try {
      if (!(await serverReachable())) {
        setConnection((c) => (c.kind === "offline" ? c : { kind: "offline" }));
        return;
      }
      setConnection({ kind: "syncing" });
      await chain.current; // que termine de guardarse lo último
      const pushed = await pushQueue();
      setPending(pushed.left);
      if (pushed.left > 0) {
        setConnection({ kind: "error", message: `Quedan ${pushed.left} cambios por subir. Se reintenta solo.` });
        return;
      }
      // Un para llevar abierto sin conexión tiene id local; en el servidor tiene otro (mismo uid).
      const current = viewRef.current;
      const openUid =
        current.name === "order" && current.orderId !== undefined
          ? stateRef.current.orders.find((o) => o.id === current.orderId)?.uid
          : undefined;
      const fresh = await refreshSnapshot();
      await resetFromSnapshot(fresh);
      const state = await loadLocalState();
      stateRef.current = state;
      snapshotRef.current = fresh;
      setSnapshot(fresh);
      setLocal(state);
      const moved = openUid ? state.orders.find((o) => o.uid === openUid) : undefined;
      if (moved) navigate(`/llevar/${moved.id}`);
      setConnection({ kind: "back", problems: pushed.problems });
    } catch (e) {
      if (e instanceof DeviceGoneError) setConnection({ kind: "error", message: e.message });
      else if (e instanceof TypeError) setConnection({ kind: "offline" });
      else setConnection({ kind: "error", message: e instanceof Error ? e.message : String(e) });
    } finally {
      busy.current = false;
    }
  }, [navigate]);

  useEffect(() => {
    const timer = setInterval(check, CHECK_EVERY_MS);
    window.addEventListener("online", check);
    return () => {
      clearInterval(timer);
      window.removeEventListener("online", check);
    };
  }, [check]);

  return (
    <PosActionsProvider value={actions}>
      <StatusBar connection={connection} pending={pending} onRetry={check} />
      {!waiter ? (
        <PinPad lockScreen title="¿Quién atiende?" subtitle="Sin conexión · ingresa tu PIN" />
      ) : view.name === "floor" ? (
        <OfflineFloor catalog={catalog} state={local} waiter={waiter} payments={payments} />
      ) : view.name === "takeouts" ? (
        <OfflineTakeouts state={local} waiter={waiter} />
      ) : (
        <OfflineOrder snapshot={snapshot} state={local} waiter={waiter} tableId={view.tableId} orderId={view.orderId} />
      )}
    </PosActionsProvider>
  );
}

/** Enlaces de las pantallas de servicio: cambian de vista sin ir al servidor. */
function offlineLink(navigate: (href: string) => void) {
  return function OfflineLink({ href, onClick, prefetch: _prefetch, replace: _replace, scroll: _scroll, ...rest }: ComponentProps<typeof NextLink>) {
    void _prefetch;
    void _replace;
    void _scroll;
    const target = typeof href === "string" ? href : (href.pathname ?? "/");
    return (
      <a
        {...rest}
        href={target}
        onClick={(e) => {
          onClick?.(e);
          if (e.defaultPrevented) return;
          e.preventDefault();
          navigate(target);
        }}
      />
    );
  };
}

function StatusBar({ connection, pending, onRetry }: { connection: Connection; pending: number; onRetry: () => void }) {
  const changes = pending === 1 ? "1 cambio por subir" : `${pending} cambios por subir`;
  if (connection.kind === "back") {
    return (
      <div className="bg-emerald-600 text-white text-sm px-4 py-2 flex flex-wrap items-center gap-x-3 gap-y-1 print:hidden">
        <Wifi className="size-4 shrink-0" />
        <span className="flex-1 min-w-0">
          Volvió el internet y ya se subió todo.
          {connection.problems.length > 0 &&
            ` ${connection.problems.length} cambio${connection.problems.length === 1 ? "" : "s"} quedó para revisar en Ajustes → Sin conexión.`}
        </span>
        <Button size="sm" variant="secondary" className="h-8 rounded-lg" onClick={() => window.location.replace(backTarget())}>
          Volver al sistema en línea
        </Button>
      </div>
    );
  }
  return (
    <div
      className="bg-amber-500 text-ink-950 text-sm px-4 py-2 flex flex-wrap items-center gap-x-3 gap-y-1 print:hidden"
      role="status"
    >
      {connection.kind === "syncing" ? (
        <Loader2 className="size-4 animate-spin shrink-0" />
      ) : connection.kind === "error" ? (
        <TriangleAlert className="size-4 shrink-0" />
      ) : (
        <CloudOff className="size-4 shrink-0" />
      )}
      <span className="flex-1 min-w-0 font-medium">
        {connection.kind === "syncing" ? "Subiendo cambios…" : "Sin conexión"}
        {pending > 0 && ` · ${changes}`}
        {connection.kind === "error" && <span className="font-normal"> · {connection.message}</span>}
      </span>
      {connection.kind !== "syncing" && (
        <button type="button" onClick={onRetry} className="inline-flex items-center gap-1 font-medium underline underline-offset-2">
          <RefreshCw className="size-3.5" /> Reintentar
        </button>
      )}
    </div>
  );
}
