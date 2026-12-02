"use client";

import { ErrorScreen } from "@/components/ErrorScreen";

// Error page for /admin: shown inside the app shell (the top bar stays), like app/(app)/error.tsx.

export default function AdminError({ retry }: { error: unknown; retry: () => void }) {
  return <ErrorScreen retry={retry} />;
}
