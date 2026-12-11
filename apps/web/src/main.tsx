import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { router } from "./router.tsx";
import { readThemePreference, resolveTheme } from "./ui/theme.ts";

const theme = (() => {
  try {
    return readThemePreference(window.localStorage);
  } catch {
    return "system";
  }
})();
document.documentElement.dataset.theme = theme;
document.documentElement.style.colorScheme = resolveTheme(
  theme,
  window.matchMedia("(prefers-color-scheme: dark)").matches,
);
const queryClient = new QueryClient({
  defaultOptions: { queries: { staleTime: 30_000, refetchOnWindowFocus: true, retry: 1 } },
});

const root = document.getElementById("root");
if (root)
  createRoot(root).render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </StrictMode>,
  );
