"use client";

import type { DiscountRules } from "@/lib/discounts";
import type { TipRules } from "@/lib/tips";
import { printWhenReady } from "@/lib/print";
import { PreBillPrint } from "./PreBillPrint";
import { useMemo, useOptimistic, useState, useTransition } from "react";
import { toast } from "sonner";
import {
  BellRing,
  ChefHat,
  ChevronUp,
  Minus,
  Plus,
  Printer,
  ReceiptText,
  Search,
  ShoppingBag,
  Split,
  Trash2,
  X,
} from "lucide-react";
import { usePosActions } from "./PosActions";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { ConfirmAction } from "./ConfirmAction";
import { CheckoutDialog } from "./CheckoutDialog";
import { RemovalPinDialog, type RemovalRequest } from "./RemovalPinDialog";
import { ComboPicker, type ComboSlotView } from "./ComboPicker";
import type { ComboSelection } from "@/lib/combo-select";
import { formatMoney } from "@/lib/config";
import { cn } from "@/lib/utils";

export interface MenuProduct {
  id: number;
  name: string;
  price: number;
  categoryId: number;
  /** Partes del combo; si alguna tiene varias opciones, se abre el selector al tocarlo. */
  combo?: ComboSlotView[] | null;
  image?: string | null; // foto del producto (/media/…)
}
export interface MenuCategory {
  id: number;
  name: string;
}
export interface OrderLine {
  id: number; // id de OrderItem (negativo = optimista, aún no guardado)
  productId: number;
  name: string;
  price: number;
  quantity: number;
  /** Combos: lo que se eligió ("Coca-Cola · Papas"). */
  detail?: string | null;
}
/** Estado en cocina por producto de esta cuenta. */
export type KitchenStatus = Record<number, { pending: number; ready: number }>;

interface Props {
  mesaId: number;
  label: string; // "Mesa 4" o "Para llevar"
  orderId: number | null;
  products: MenuProduct[];
  categories: MenuCategory[];
  items: OrderLine[];
  paid: number;
  kitchen?: KitchenStatus;
  /** Pedido para llevar: los productos van a este pedido y "Vaciar" pasa a ser "Cancelar pedido". */
  takeout?: boolean;
  /** Si el pedido ya se cerró, se muestra esto en lugar del menú (el diálogo de cobro sigue montado). */
  closed?: React.ReactNode;
  /** Productos con algún insumo agotado según el inventario (se avisa, pero se pueden vender). */
  soldOut?: number[];
  /** Facturación con CAI activa. */
  invoicing?: boolean;
  /** Quitar productos pide el PIN de un encargado (ajuste encendido y quien atiende no es encargado). */
  removalPin?: boolean;
  /** Límite de descuento sin autorización y % de tercera edad. */
  discountRules?: DiscountRules;
  /** Propina sugerida del restaurante (pre-cuenta y cobro). */
  tipRules?: TipRules;
  /** Mesero que atiende la cuenta (sale en la pre-cuenta). */
  waiterName?: string | null;
}

type OptimisticAction =
  | { type: "add"; product: MenuProduct; price: number; detail?: string }
  | { type: "inc"; id: number }
  | { type: "dec"; id: number };

// Paleta para distinguir categorías de un vistazo (sin naranja: ese color es el de "en la cuenta")
const CAT_STYLES = [
  { bar: "bg-sky-500", soft: "bg-sky-500/15 text-sky-300", ring: "ring-sky-500/40" },
  { bar: "bg-emerald-500", soft: "bg-emerald-500/15 text-emerald-300", ring: "ring-emerald-500/40" },
  { bar: "bg-violet-500", soft: "bg-violet-500/15 text-violet-300", ring: "ring-violet-500/40" },
  { bar: "bg-rose-500", soft: "bg-rose-500/15 text-rose-300", ring: "ring-rose-500/40" },
  { bar: "bg-amber-400", soft: "bg-amber-400/15 text-amber-200", ring: "ring-amber-400/40" },
  { bar: "bg-teal-400", soft: "bg-teal-400/15 text-teal-200", ring: "ring-teal-400/40" },
  { bar: "bg-fuchsia-500", soft: "bg-fuchsia-500/15 text-fuchsia-300", ring: "ring-fuchsia-500/40" },
  { bar: "bg-lime-400", soft: "bg-lime-400/15 text-lime-200", ring: "ring-lime-400/40" },
];
type CatStyle = (typeof CAT_STYLES)[number];
const NEUTRAL: CatStyle = { bar: "bg-ink-500", soft: "bg-ink-500/15 text-ink-300", ring: "ring-ink-500/40" };

function initials(name: string) {
  return name
    .split(/\s+/)
    .filter((w) => w.length > 2 || /^[A-ZÁÉÍÓÚÑ]/.test(w))
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase())
    .join("") || name.slice(0, 2).toUpperCase();
}

export function OrderWorkspace({
  mesaId,
  label,
  orderId,
  products,
  categories,
  items,
  paid,
  kitchen = {},
  takeout = false,
  closed,
  soldOut = [],
  invoicing = false,
  removalPin = false,
  discountRules = { limit: 10, seniorPercent: 25 },
  tipRules = { enabled: true, percent: 10 },
  waiterName = null,
}: Props) {
  const soldOutSet = useMemo(() => new Set(soldOut), [soldOut]);
  const { addProductToOrder, cancelTakeoutOrder, clearOrder, incrementOrderItem, removeProductFromOrder, navigate } =
    usePosActions();
  const [, startTransition] = useTransition();
  const [optimisticItems, applyOptimistic] = useOptimistic(items, (state: OrderLine[], action: OptimisticAction) => {
    switch (action.type) {
      case "add": {
        const found = state.find(
          (i) => i.productId === action.product.id && i.price === action.price && (i.detail ?? "") === (action.detail ?? "")
        );
        if (found) return state.map((i) => (i === found ? { ...i, quantity: i.quantity + 1 } : i));
        return [
          ...state,
          {
            id: -action.product.id, // temporal y único: una línea por producto
            productId: action.product.id,
            name: action.product.name,
            price: action.price,
            quantity: 1,
            detail: action.detail ?? null,
          },
        ];
      }
      case "inc":
        return state.map((i) => (i.id === action.id ? { ...i, quantity: i.quantity + 1 } : i));
      case "dec":
        return state
          .map((i) => (i.id === action.id ? { ...i, quantity: i.quantity - 1 } : i))
          .filter((i) => i.quantity > 0);
    }
  });

  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<number | "all">("all");
  const [sheetOpen, setSheetOpen] = useState(false);
  // Pre-cuenta: se monta solo para imprimir y se quita después
  const [printingPreBill, setPrintingPreBill] = useState(false);
  const printPreBill = async () => {
    setPrintingPreBill(true);
    await printWhenReady();
    setPrintingPreBill(false);
  };
  const [checkout, setCheckout] = useState<{ open: boolean; mode: "full" | "split" }>({
    open: false,
    mode: "full",
  });

  // Conserva la orden aunque el servidor la cierre, para que el diálogo
  // de cobro pueda mostrar el resultado del pago.
  const [checkoutOrderId, setCheckoutOrderId] = useState(orderId);
  if (orderId && orderId !== checkoutOrderId) setCheckoutOrderId(orderId);

  const catStyle = useMemo(() => {
    const m = new Map<number, CatStyle>();
    categories.forEach((c, i) => m.set(c.id, CAT_STYLES[i % CAT_STYLES.length]));
    return m;
  }, [categories]);
  const styleOf = (categoryId: number) => catStyle.get(categoryId) ?? NEUTRAL;
  const categoryOfProduct = useMemo(() => new Map(products.map((p) => [p.id, p.categoryId])), [products]);

  const qtyByProduct = useMemo(() => {
    const m = new Map<number, number>();
    optimisticItems.forEach((i) => m.set(i.productId, (m.get(i.productId) ?? 0) + i.quantity));
    return m;
  }, [optimisticItems]);

  const countByCategory = useMemo(() => {
    const m = new Map<number, number>();
    products.forEach((p) => m.set(p.categoryId, (m.get(p.categoryId) ?? 0) + 1));
    return m;
  }, [products]);

  const q = query.trim().toLowerCase();
  const filtered = products.filter((p) => {
    const inCat = q ? true : category === "all" || p.categoryId === category;
    return inCat && (!q || p.name.toLowerCase().includes(q));
  });

  const withPhotos = useMemo(() => products.some((p) => p.image), [products]);

  // En "Todo" el menú va agrupado por categoría; al filtrar o buscar, una sola lista
  const groups = useMemo(() => {
    if (q || category !== "all") return [{ id: -1, name: "", items: filtered }];
    const known = new Set(categories.map((c) => c.id));
    return [
      ...categories.map((c) => ({ id: c.id, name: c.name, items: filtered.filter((p) => p.categoryId === c.id) })),
      { id: -2, name: "Otros", items: filtered.filter((p) => !known.has(p.categoryId)) },
    ].filter((g) => g.items.length > 0);
  }, [q, category, categories, filtered]);

  const total = optimisticItems.reduce((s, i) => s + i.price * i.quantity, 0);
  const count = optimisticItems.reduce((s, i) => s + i.quantity, 0);
  const isEmpty = optimisticItems.length === 0;
  const syncing = optimisticItems.some((i) => i.id < 0);

  const [comboOpen, setComboOpen] = useState<MenuProduct | null>(null);

  const addNow = (p: MenuProduct, selection?: ComboSelection, price = p.price, detail?: string) =>
    startTransition(async () => {
      if (soldOutSet.has(p.id)) toast.warning(`Ojo: el inventario indica que ${p.name} no tiene insumos. Confirma con cocina.`);
      applyOptimistic({ type: "add", product: p, price, detail });
      const res = await addProductToOrder(mesaId, p.id, takeout && orderId ? orderId : undefined, selection);
      if (res?.error) toast.error(res.error);
    });

  const add = (p: MenuProduct) => {
    // Combo con algo a elegir: primero el selector
    if (p.combo?.some((s) => s.options.length > 1)) return setComboOpen(p);
    const detail = p.combo
      ?.map((s) => (s.quantity > 1 ? `${s.quantity}× ${s.options[0]?.name}` : s.options[0]?.name))
      .join(" · ");
    addNow(p, undefined, p.price, detail);
  };

  const inc = (line: OrderLine) =>
    startTransition(async () => {
      if (line.id < 0) return;
      applyOptimistic({ type: "inc", id: line.id });
      await incrementOrderItem(line.id, mesaId);
    });

  // Quitar algo que necesita el PIN de un encargado: se abre el teclado y se hace al autorizar
  const [removal, setRemoval] = useState<RemovalRequest | null>(null);

  const dec = (line: OrderLine) => {
    if (line.id < 0) return;
    if (removalPin) {
      return setRemoval({
        title: `Quitar 1 × ${line.name}`,
        success: `Se quitó 1 × ${line.name}`,
        run: (pin) => removeProductFromOrder(line.id, mesaId, pin),
      });
    }
    startTransition(async () => {
      applyOptimistic({ type: "dec", id: line.id });
      const res = await removeProductFromOrder(line.id, mesaId);
      if (res && !res.success) toast.error(res.error);
    });
  };

  const cancelOrder = async (id: number, pin?: string) => {
    const res = await cancelTakeoutOrder(id, pin);
    if (res.success) {
      setSheetOpen(false);
      navigate("/llevar");
    }
    return res;
  };
  const emptyOrder = async (id: number, pin?: string) => {
    const res = await clearOrder(id, mesaId, pin);
    if (res.success) setSheetOpen(false);
    return res;
  };

  const decProduct = (productId: number) => {
    const line = optimisticItems.find((i) => i.productId === productId && i.id > 0);
    if (line) dec(line);
  };

  const openCheckout = (mode: "full" | "split") => {
    setSheetOpen(false);
    setCheckout({ open: true, mode });
  };

  // ------------------------------------------------------------------
  // Panel de la cuenta (se reutiliza en escritorio y en la hoja móvil)
  // ------------------------------------------------------------------
  const orderPanel = (
    <div className="flex flex-col h-full min-h-0 w-full">
      <div className="flex items-center gap-3 px-5 pt-5 pb-4 border-b">
        <span className="size-11 rounded-xl bg-primary/15 text-primary grid place-items-center shrink-0">
          {label === "Para llevar" ? <ShoppingBag className="size-5" /> : <ReceiptText className="size-5" />}
        </span>
        <div className="flex-1 min-w-0">
          <h2 className="text-lg font-semibold leading-tight truncate">
            {takeout ? `Pedido · ${label}` : `Cuenta · ${label}`}
          </h2>
          <p className="text-sm text-muted-foreground">
            {count === 0 ? "Sin productos" : `${count} producto${count === 1 ? "" : "s"}`}
          </p>
        </div>
        {removalPin && orderId && (takeout ? paid === 0 : !isEmpty) ? (
          <Button
            variant="ghost"
            size="sm"
            className="text-muted-foreground hover:text-destructive h-9"
            onClick={() =>
              setRemoval(
                takeout
                  ? { title: "Cancelar este pedido", success: "Pedido cancelado", run: (pin) => cancelOrder(orderId, pin) }
                  : { title: "Vaciar la cuenta", success: "Cuenta vaciada", run: (pin) => emptyOrder(orderId, pin) }
              )
            }
          >
            <Trash2 /> {takeout ? "Cancelar" : "Vaciar"}
          </Button>
        ) : takeout && orderId && paid === 0 ? (
          <ConfirmAction
            title="¿Cancelar este pedido?"
            description="Se eliminará el pedido, incluido lo que esté pendiente en cocina."
            confirmLabel="Cancelar pedido"
            successMessage="Pedido cancelado"
            action={() => cancelOrder(orderId)}
          >
            <Button variant="ghost" size="sm" className="text-muted-foreground hover:text-destructive h-9">
              <Trash2 /> Cancelar
            </Button>
          </ConfirmAction>
        ) : !takeout && !isEmpty && orderId && (
          <ConfirmAction
            title="¿Vaciar la cuenta?"
            description="Se quitarán todos los productos que aún no se han cobrado y la mesa quedará libre."
            confirmLabel="Vaciar cuenta"
            successMessage="Cuenta vaciada"
            action={() => emptyOrder(orderId)}
          >
            <Button variant="ghost" size="sm" className="text-muted-foreground hover:text-destructive h-9">
              <Trash2 /> Vaciar
            </Button>
          </ConfirmAction>
        )}
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto px-3 py-2">
        {isEmpty ? (
          <div className="h-full min-h-48 flex flex-col items-center justify-center text-center px-6 text-muted-foreground">
            <span className="size-16 rounded-2xl bg-muted grid place-items-center mb-4">
              <ReceiptText className="size-8 opacity-60" />
            </span>
            <p className="font-medium text-foreground">La cuenta está vacía</p>
            <p className="text-sm mt-1">Toca un producto del menú para agregarlo.</p>
          </div>
        ) : (
          <ul className="divide-y divide-border/60">
            {optimisticItems.map((line) => {
              const st = styleOf(categoryOfProduct.get(line.productId) ?? -1);
              const k = kitchen[line.productId];
              return (
                <li key={line.id} className="flex gap-3 px-2 py-3">
                  <span className={cn("w-1 rounded-full shrink-0", st.bar)} />
                  <div className="flex-1 min-w-0">
                    <div className="flex items-start gap-2">
                      <p className="flex-1 font-medium leading-snug">
                        {line.name}
                        {line.detail && (
                          <span className="block text-xs font-normal text-muted-foreground mt-0.5">{line.detail}</span>
                        )}
                      </p>
                      <span className="font-semibold tabular">{formatMoney(line.price * line.quantity)}</span>
                    </div>
                    <div className="mt-2 flex items-center gap-2">
                      <span className="text-xs text-muted-foreground tabular">{formatMoney(line.price)} c/u</span>
                      {k && k.ready > 0 && (
                        <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 text-emerald-300 text-[11px] font-medium px-2 py-0.5">
                          <BellRing className="size-3" /> {k.ready} listo{k.ready === 1 ? "" : "s"}
                        </span>
                      )}
                      {k && k.pending > 0 && (
                        <span className="inline-flex items-center gap-1 rounded-full bg-amber-400/15 text-amber-200 text-[11px] font-medium px-2 py-0.5">
                          <ChefHat className="size-3" /> {k.pending} en cocina
                        </span>
                      )}
                      <div className="ml-auto flex items-center rounded-xl bg-muted">
                        <button
                          type="button"
                          aria-label={`Quitar una unidad de ${line.name}`}
                          onClick={() => dec(line)}
                          className="size-9 grid place-items-center text-muted-foreground hover:text-destructive"
                        >
                          {line.quantity === 1 ? <Trash2 className="size-4" /> : <Minus className="size-4" />}
                        </button>
                        <span className="w-7 text-center font-semibold tabular">{line.quantity}</span>
                        <button
                          type="button"
                          aria-label={`Agregar una unidad de ${line.name}`}
                          onClick={() => inc(line)}
                          className="size-9 grid place-items-center text-muted-foreground hover:text-primary"
                        >
                          <Plus className="size-4" />
                        </button>
                      </div>
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <div className="border-t p-4 space-y-3 bg-ink-950/40">
        <div className="space-y-1 text-sm">
          <div className="flex justify-between text-muted-foreground">
            <span>Productos</span>
            <span className="tabular">{count}</span>
          </div>
          {paid > 0 && (
            <div className="flex justify-between">
              <span className="text-muted-foreground">Ya abonado</span>
              <span className="text-success font-medium tabular">{formatMoney(paid)}</span>
            </div>
          )}
        </div>
        <div className="flex justify-between items-baseline">
          <span className="text-muted-foreground">{paid > 0 ? "Pendiente" : "Total"}</span>
          <span className="text-3xl font-bold tabular tracking-tight">{formatMoney(total)}</span>
        </div>
        <div className="grid grid-cols-[auto_auto_1fr] gap-2">
          <Button
            variant="outline"
            className="h-14 rounded-xl px-3.5"
            disabled={isEmpty || syncing || !orderId}
            onClick={printPreBill}
            title="Imprimir pre-cuenta"
            aria-label="Imprimir pre-cuenta"
          >
            <Printer />
          </Button>
          <Button
            variant="outline"
            className="h-14 rounded-xl px-4"
            disabled={isEmpty || syncing || !orderId}
            onClick={() => openCheckout("split")}
            title="Dividir cuenta"
          >
            <Split /> Dividir
          </Button>
          <Button
            className="h-14 rounded-xl text-base font-semibold shadow-lg shadow-primary/25"
            disabled={isEmpty || syncing || !orderId}
            onClick={() => openCheckout("full")}
          >
            Cobrar {formatMoney(total)}
          </Button>
        </div>
      </div>
    </div>
  );

  const comboPicker = (
    <ComboPicker
      combo={comboOpen ? { id: comboOpen.id, name: comboOpen.name, price: comboOpen.price, slots: comboOpen.combo ?? [] } : null}
      soldOut={soldOutSet}
      onClose={() => setComboOpen(null)}
      onConfirm={(selection, price, detail) => {
        const p = comboOpen;
        setComboOpen(null);
        if (p) addNow(p, selection, price, detail);
      }}
    />
  );

  const preBill = printingPreBill && (
    <PreBillPrint label={label} waiterName={waiterName} items={optimisticItems} paid={paid} tipRules={tipRules} />
  );

  const checkoutDialog = checkoutOrderId && (
    <CheckoutDialog
      discountRules={discountRules}
      tipRules={tipRules}
      invoicing={invoicing}
      open={checkout.open}
      onOpenChange={(v) => setCheckout((c) => ({ ...c, open: v }))}
      initialMode={checkout.mode}
      orderId={checkoutOrderId}
      mesaId={mesaId}
      items={optimisticItems}
      takeout={takeout}
    />
  );

  // El diálogo de cobro va siempre en la misma posición del árbol para no perder
  // el resultado del pago cuando el pedido pasa a cerrado.
  return (
    <div className="flex-1 min-h-0 flex">
      {closed ? closed : (
      <>
      {/* ---------------------------- MENÚ ---------------------------- */}
      <section className="flex-1 min-w-0 flex flex-col lg:overflow-y-auto">
        <div className="sticky top-16 lg:top-0 z-10 bg-background/90 backdrop-blur px-4 sm:px-6 pt-4 pb-3 space-y-3 border-b">
          <div className="relative">
            <Search className="absolute left-3.5 top-1/2 -translate-y-1/2 size-5 text-muted-foreground" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Buscar en el menú…"
              className="w-full h-12 rounded-xl border bg-card pl-11 pr-10 outline-none placeholder:text-muted-foreground focus:border-primary focus:ring-3 focus:ring-primary/20"
            />
            {query && (
              <button
                type="button"
                aria-label="Limpiar búsqueda"
                onClick={() => setQuery("")}
                className="absolute right-2 top-1/2 -translate-y-1/2 size-8 grid place-items-center rounded-lg text-muted-foreground hover:bg-muted"
              >
                <X className="size-4" />
              </button>
            )}
          </div>
          <div className="flex gap-2 overflow-x-auto no-scrollbar -mx-4 px-4 sm:mx-0 sm:px-0">
            <CategoryChip active={!q && category === "all"} onClick={() => setCategory("all")} count={products.length}>
              Todo
            </CategoryChip>
            {categories.map((c) => (
              <CategoryChip
                key={c.id}
                active={!q && category === c.id}
                onClick={() => {
                  setCategory(c.id);
                  setQuery("");
                }}
                count={countByCategory.get(c.id) ?? 0}
              >
                <span className={cn("size-2.5 rounded-full", styleOf(c.id).bar)} />
                {c.name}
              </CategoryChip>
            ))}
          </div>
        </div>

        <div className="px-4 sm:px-6 pt-4 pb-28 lg:pb-8">
          {q && (
            <p className="text-sm text-muted-foreground mb-3">
              {filtered.length} resultado{filtered.length === 1 ? "" : "s"} para “{query.trim()}”
            </p>
          )}
          {filtered.length === 0 ? (
            <div className="rounded-2xl border border-dashed p-10 text-center text-muted-foreground">
              {products.length === 0
                ? "Aún no hay productos. Agrégalos desde el panel de administración."
                : "No se encontraron productos."}
            </div>
          ) : (
            <div className="space-y-6">
              {groups.map((g) => (
                <section key={g.id} aria-label={g.name || undefined}>
                  {g.name && (
                    <h3 className="mb-2.5 flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                      <span className={cn("size-2 rounded-full", styleOf(g.id).bar)} />
                      {g.name}
                      <span className="font-normal normal-case tracking-normal">· {g.items.length}</span>
                    </h3>
                  )}
                  <div className="grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-5 gap-2.5 sm:gap-3">
                    {g.items.map((p) => (
                      <ProductTile
                        key={p.id}
                        product={p}
                        qty={qtyByProduct.get(p.id) ?? 0}
                        style={styleOf(p.categoryId)}
                        soldOut={soldOutSet.has(p.id)}
                        withPhotos={withPhotos}
                        onAdd={() => add(p)}
                        onRemove={() => decProduct(p.id)}
                      />
                    ))}
                  </div>
                </section>
              ))}
            </div>
          )}
        </div>
      </section>

      {/* ------------------- CUENTA (TABLET / ESCRITORIO) ------------------- */}
      <aside className="hidden lg:flex w-[380px] xl:w-[420px] shrink-0 border-l bg-card min-h-0">
        {orderPanel}
      </aside>

      {/* -------------------------- BARRA MÓVIL -------------------------- */}
      <div className="lg:hidden fixed bottom-0 inset-x-0 z-30 p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] bg-gradient-to-t from-background via-background to-background/0">
        <button
          type="button"
          onClick={() => setSheetOpen(true)}
          className="w-full h-16 rounded-2xl bg-primary text-primary-foreground flex items-center gap-3 px-4 shadow-xl shadow-primary/25 active:scale-[0.99] transition-transform"
        >
          <span className="min-w-9 h-9 px-2 rounded-xl bg-black/20 grid place-items-center font-bold tabular">{count}</span>
          <span className="flex-1 text-left font-semibold">Ver cuenta</span>
          <span className="text-lg font-bold tabular">{formatMoney(total)}</span>
          <ChevronUp className="size-5 opacity-80" />
        </button>
      </div>

      <Dialog open={sheetOpen} onOpenChange={setSheetOpen}>
        <DialogContent
          showCloseButton={false}
          className="lg:hidden flex flex-col p-0 gap-0 top-auto bottom-0 left-0 translate-x-0 translate-y-0 max-w-none sm:max-w-none w-full rounded-t-3xl rounded-b-none h-[85dvh] border-x-0 border-b-0 data-[state=open]:slide-in-from-bottom data-[state=closed]:slide-out-to-bottom data-[state=open]:zoom-in-100 data-[state=closed]:zoom-out-100"
        >
          <DialogTitle className="sr-only">Cuenta de la mesa</DialogTitle>
          <div className="mx-auto mt-2 h-1.5 w-12 rounded-full bg-muted-foreground/25" />
          {orderPanel}
        </DialogContent>
      </Dialog>

      </>
      )}
      {checkoutDialog}
      {preBill}
      {comboPicker}
      <RemovalPinDialog request={removal} onClose={() => setRemoval(null)} />
    </div>
  );
}

/** Producto del menú: tocarlo lo agrega; si ya está en la cuenta, muestra − cantidad +. */
function ProductTile({
  product: p,
  qty,
  style: st,
  soldOut,
  withPhotos,
  onAdd,
  onRemove,
}: {
  product: MenuProduct;
  qty: number;
  style: CatStyle;
  soldOut: boolean;
  /** Algún producto del menú tiene foto. */
  withPhotos: boolean;
  onAdd: () => void;
  onRemove: () => void;
}) {
  const inOrder = qty > 0;
  return (
    <div
      className={cn(
        "relative rounded-2xl border bg-card overflow-hidden transition-colors",
        inOrder ? "border-primary/70 ring-2 ring-primary/20 bg-primary/[0.06]" : "hover:border-primary/40 hover:bg-muted/40",
        soldOut && !inOrder && "opacity-60"
      )}
    >
      <button
        type="button"
        onClick={onAdd}
        aria-label={`Agregar ${p.name}`}
        className="w-full h-full text-left flex flex-col active:scale-[0.98] transition-transform"
      >
        {p.image ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={p.image} alt="" loading="lazy" className="w-full aspect-[16/10] object-cover bg-muted" />
        ) : (
          // Si el menú tiene fotos, los productos sin foto llevan un recuadro del mismo tamaño
          withPhotos && (
            <span className={cn("w-full aspect-[16/10] grid place-items-center text-3xl font-bold", st.soft)}>
              {initials(p.name)}
            </span>
          )
        )}
        <span className="flex-1 flex flex-col gap-2 p-3">
          <span className="flex items-start gap-2.5 min-h-10">
            {!p.image && !withPhotos && (
              <span className={cn("size-10 rounded-xl grid place-items-center text-sm font-bold shrink-0", st.soft)}>
                {initials(p.name)}
              </span>
            )}
            <span className="min-w-0 flex-1 font-medium leading-snug line-clamp-2 pt-0.5">{p.name}</span>
          </span>
          <span className={cn("mt-auto flex flex-wrap items-center gap-x-2 gap-y-1 min-h-8", inOrder ? "pr-[5.25rem]" : "pr-9")}>
            <span className="font-semibold tabular whitespace-nowrap">{formatMoney(p.price)}</span>
            {soldOut && (
              <span className="text-[11px] font-semibold rounded-full px-2 py-0.5 bg-red-500/15 text-red-300 whitespace-nowrap">
                Sin stock
              </span>
            )}
          </span>
        </span>
      </button>

      {/* Control de cantidad (fuera del botón principal: no se pueden anidar botones) */}
      <div className="absolute bottom-2.5 right-2.5">
        {inOrder ? (
          <div className="flex items-center h-8 rounded-full bg-primary text-primary-foreground shadow-md shadow-primary/30">
            <button
              type="button"
              aria-label={`Quitar una unidad de ${p.name}`}
              onClick={onRemove}
              className="size-8 grid place-items-center rounded-full hover:bg-black/15"
            >
              {qty === 1 ? <Trash2 className="size-4" /> : <Minus className="size-4" />}
            </button>
            <span className="min-w-5 text-center text-sm font-bold tabular" aria-label={`${qty} en la cuenta`}>
              {qty}
            </span>
            <button
              type="button"
              aria-label={`Agregar otra unidad de ${p.name}`}
              onClick={onAdd}
              className="size-8 grid place-items-center rounded-full hover:bg-black/15"
            >
              <Plus className="size-4" />
            </button>
          </div>
        ) : (
          <span className="pointer-events-none size-8 rounded-full bg-muted text-foreground/80 grid place-items-center">
            <Plus className="size-4" />
          </span>
        )}
      </div>
    </div>
  );
}

function CategoryChip({
  active,
  onClick,
  count,
  children,
}: {
  active: boolean;
  onClick: () => void;
  count: number;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "h-10 pl-4 pr-3 rounded-full text-sm font-medium whitespace-nowrap inline-flex items-center gap-2 border transition-colors shrink-0",
        active ? "bg-primary text-primary-foreground border-primary" : "bg-card hover:bg-muted"
      )}
    >
      {children}
      <span
        className={cn(
          "min-w-5 h-5 px-1 rounded-full text-[11px] grid place-items-center tabular",
          active ? "bg-black/20" : "bg-muted text-muted-foreground"
        )}
      >
        {count}
      </span>
    </button>
  );
}
