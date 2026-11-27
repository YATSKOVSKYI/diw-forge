import React from "react";
import ReactDOM from "react-dom/client";
import "./i18n/config";
import App from "./App";
import "./styles.css";
import { invoke } from "@tauri-apps/api/core";
import { useApp } from "./store";
import { sceneRef } from "./lib/sceneRef";

// Screenshot automation for the docs and README (docs/scripts/capture-screenshots.mjs):
// exposes the store so a shot can load a project. Only builds made with
// VITE_DOCS_AUTOMATION=1 contain it; release builds drop this branch.
if (import.meta.env.VITE_DOCS_AUTOMATION === "1") {
  (window as unknown as { __diwDocs?: { useApp: typeof useApp; sceneRef: typeof sceneRef } }).__diwDocs = { useApp, sceneRef };
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);

// Close the splash screen once the first frame is on screen (two animation
// frames: React has committed and the browser has painted). Outside Tauri,
// e.g. in a plain browser during development, there is no splash to close.
if ("__TAURI_INTERNALS__" in window) {
  requestAnimationFrame(() =>
    requestAnimationFrame(() => {
      invoke("splash_done").catch(() => {});
    }),
  );
}
