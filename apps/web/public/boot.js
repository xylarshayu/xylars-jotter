// Runs before the first paint, so the page outline in index.html already has the chosen theme.
// A file, not inline: the CSP allows only script-src 'self'. Mirrors applyTheme (settings.ts).
try {
  const theme = JSON.parse(localStorage.getItem("jot.settings") || "{}").theme
  if (theme === "light" || theme === "dark") document.documentElement.dataset.theme = theme
} catch {
  /* no storage: the system theme */
}
