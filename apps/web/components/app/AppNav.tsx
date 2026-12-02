"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { cn } from "@/components/ui";

// "My videos", "Settings" and, for staff only (managers and admins, F34), "Admin" in the app top bar (Stitch "My videos",
// "Settings", "Admin"). The active item gets the amber underline. A client component because layouts
// don't re-render on navigation, so only usePathname knows the current page. Settings is a real link
// since F33.

/** Pages that belong to "My videos": the list itself and everything inside a project. */
export function isMyVideosPath(pathname: string): boolean {
  return pathname === "/dashboard" || pathname === "/projects" || pathname.startsWith("/projects/");
}

export function AppNav({ className, compact = false, isAdmin = false }: { className?: string; compact?: boolean; isAdmin?: boolean }) {
  const pathname = usePathname();
  const height = compact ? "h-11" : "h-16";
  const item = (active: boolean) =>
    cn(height, "-mb-px flex items-center border-b-2 text-[15px] transition-colors", active ? "border-amber font-bold text-amber" : "border-transparent text-muted hover:text-text");

  return (
    <nav aria-label="Main" className={cn("items-center gap-6", className)}>
      <Link href="/dashboard" aria-current={pathname === "/dashboard" ? "page" : undefined} className={item(isMyVideosPath(pathname))}>
        My videos
      </Link>
      <Link href="/settings" aria-current={pathname === "/settings" ? "page" : undefined} className={item(pathname === "/settings")}>
        Settings
      </Link>
      {isAdmin && (
        <Link href="/admin" aria-current={pathname === "/admin" ? "page" : undefined} className={item(pathname === "/admin")}>
          Admin
        </Link>
      )}
    </nav>
  );
}
