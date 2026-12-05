"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { CalendarDays, CreditCard, KeyRound, Store, UserRoundCog, Wallet, WifiOff } from "lucide-react";
import { cn } from "@/lib/utils";

const TABS = [
  { href: "/admin/ajustes", label: "Negocio", Icon: Store },
  { href: "/admin/ajustes/caja", label: "Caja", Icon: Wallet },
  { href: "/admin/ajustes/eventos", label: "Eventos", Icon: CalendarDays },
  { href: "/admin/ajustes/cuentas", label: "Acceso al panel", Icon: KeyRound },
  { href: "/admin/ajustes/suscripcion", label: "Suscripción", Icon: CreditCard },
  { href: "/admin/ajustes/sin-conexion", label: "Sin conexión", Icon: WifiOff },
  { href: "/admin/ajustes/mi-cuenta", label: "Mi cuenta", Icon: UserRoundCog },
];

export function SettingsTabs({ locked, offline, pendingReview = 0 }: { locked?: boolean; offline?: boolean; pendingReview?: number }) {
  const pathname = usePathname();
  const active = (href: string) => (href === "/admin/ajustes" ? pathname === href : pathname.startsWith(href));
  // Con contraseña temporal solo se puede estar en "Mi cuenta"
  // "Sin conexión" solo aparece si la plataforma encendió el modo para este restaurante
  const visible = TABS.filter((t) => t.href !== "/admin/ajustes/sin-conexion" || offline);
  const tabs = locked ? visible.filter((t) => t.href === "/admin/ajustes/mi-cuenta") : visible;
  return (
    <nav className="-mx-4 sm:mx-0 mb-6 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
      <div className="flex gap-1.5 px-4 sm:px-0 min-w-max">
        {tabs.map(({ href, label, Icon }) => (
          <Link
            key={href}
            href={href}
            className={cn(
              "h-10 px-3.5 rounded-xl text-sm font-medium inline-flex items-center gap-2 border transition-colors",
              active(href) ? "bg-primary/15 border-primary/40 text-primary" : "bg-card text-muted-foreground hover:text-foreground"
            )}
          >
            <Icon className="size-4" /> {label}
            {href === "/admin/ajustes/sin-conexion" && pendingReview > 0 && (
              <span className="text-[11px] font-semibold rounded-full bg-amber-500/20 text-amber-300 px-1.5 tabular">{pendingReview}</span>
            )}
          </Link>
        ))}
      </div>
    </nav>
  );
}
