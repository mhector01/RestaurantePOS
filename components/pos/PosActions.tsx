"use client";

import { createContext, useContext, useMemo, type ComponentProps, type ReactNode } from "react";
import NextLink from "next/link";
import { useRouter } from "next/navigation";
import {
  addProductToOrder,
  cancelTakeoutOrder,
  clearOrder,
  createTakeoutOrder,
  enableCounter,
  incrementOrderItem,
  loginWaiter,
  logoutWaiter,
  markOrderServed,
  markTableServed,
  processFullPayment,
  processProductPayment,
  removeProductFromOrder,
  setOrderName,
} from "@/app/actions";
import { addCashMovement, chooseRegister, closeShift, openShift, voidCashMovement } from "@/app/cash-actions";

/**
 * Lo que hacen los botones de las pantallas de servicio (mesas, pedido, cobro, para llevar, PIN).
 *
 * Con internet nadie pone un `PosActionsProvider`: los componentes usan las acciones del servidor
 * de siempre y el router de Next, exactamente como antes. La pantalla sin conexión (fase 2,
 * despliegue 3) pone un provider con versiones que guardan en el aparato y navegan dentro de la página.
 */
export interface PosActions {
  addProductToOrder: typeof addProductToOrder;
  incrementOrderItem: typeof incrementOrderItem;
  removeProductFromOrder: typeof removeProductFromOrder;
  clearOrder: typeof clearOrder;
  setOrderName: typeof setOrderName;
  createTakeoutOrder: typeof createTakeoutOrder;
  cancelTakeoutOrder: typeof cancelTakeoutOrder;
  markOrderServed: typeof markOrderServed;
  markTableServed: typeof markTableServed;
  processFullPayment: typeof processFullPayment;
  processProductPayment: typeof processProductPayment;
  enableCounter: typeof enableCounter;
  loginWaiter: typeof loginWaiter;
  logoutWaiter: typeof logoutWaiter;
  /** Turnos de caja (botón de la caja). Sin conexión se guardan en el aparato (lib/offline/local-cash.ts). */
  openShift: typeof openShift;
  addCashMovement: typeof addCashMovement;
  voidCashMovement: typeof voidCashMovement;
  closeShift: typeof closeShift;
  chooseRegister: typeof chooseRegister;
  /** Ir a otra pantalla de servicio ("/", "/mesa/3", "/llevar/12"…). */
  navigate: (href: string) => void;
  /** Volver a leer los datos de la pantalla actual. */
  refresh: () => void;
  /** Enlace a otra pantalla de servicio. Sin provider es el `Link` de Next. */
  Link?: (props: ComponentProps<typeof NextLink>) => ReactNode;
}

const SERVER_ACTIONS = {
  addProductToOrder,
  incrementOrderItem,
  removeProductFromOrder,
  clearOrder,
  setOrderName,
  createTakeoutOrder,
  cancelTakeoutOrder,
  markOrderServed,
  markTableServed,
  processFullPayment,
  processProductPayment,
  enableCounter,
  loginWaiter,
  logoutWaiter,
  openShift,
  addCashMovement,
  voidCashMovement,
  closeShift,
  chooseRegister,
} satisfies Omit<PosActions, "navigate" | "refresh" | "Link">;

const PosActionsContext = createContext<PosActions | null>(null);

export function PosActionsProvider({ value, children }: { value: PosActions; children: ReactNode }) {
  return <PosActionsContext.Provider value={value}>{children}</PosActionsContext.Provider>;
}

/** Las acciones de la pantalla: las del provider o, sin provider, las del servidor. */
export function usePosActions(): PosActions {
  const custom = useContext(PosActionsContext);
  const router = useRouter();
  return useMemo(
    () =>
      custom ?? {
        ...SERVER_ACTIONS,
        navigate: (href: string) => router.push(href),
        refresh: () => router.refresh(),
      },
    [custom, router],
  );
}

/** `Link` de las pantallas de servicio: el de Next, o el del provider si lo trae. */
export function PosLink(props: ComponentProps<typeof NextLink>) {
  const custom = useContext(PosActionsContext);
  const Custom = custom?.Link;
  return Custom ? <Custom {...props} /> : <NextLink {...props} />;
}
