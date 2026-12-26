import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./app";
import { i18nReady } from "./i18n";
import { TooltipProvider } from "./components/ui/tooltip";
import { trackHoverStyles } from "./lib/use-can-hover";
import "./styles.css";

window.kitelineAppearance.syncThemeColor();
trackHoverStyles();

void i18nReady.then(() => {
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <TooltipProvider delay={400}>
        <App />
      </TooltipProvider>
    </StrictMode>,
  );
});
