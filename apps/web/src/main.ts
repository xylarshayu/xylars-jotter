import { mount } from "svelte"
import App from "./App.svelte"
import { app } from "./lib/app.svelte.ts"
import { watchUpdates } from "./lib/update.ts"
import "./app.css"

mount(App, { target: document.getElementById("app")! })
void app.start()

if ("serviceWorker" in navigator && import.meta.env.PROD) {
  // This module is the build's entry script, the one sw.js lists for each build.
  watchUpdates({ script: new URL(import.meta.url).pathname, canReload: () => app.reloadable })
  void navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch(() => {})
}
