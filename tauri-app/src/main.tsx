import React from "react";
import ReactDOM from "react-dom/client";
import "./i18n/config";
import App from "./App";
import "./styles.css";
import { invoke } from "@tauri-apps/api/core";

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
