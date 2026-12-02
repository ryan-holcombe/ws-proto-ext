// Isolated-world relay: page postMessage -> extension runtime (devtools panel listens).
window.addEventListener("message", (e) => {
  if (e.source !== window || !e.data || !e.data.__wsproto) return
  try {
    // sendMessage rejects asynchronously when the DevTools panel is closed.
    void Promise.resolve(chrome.runtime.sendMessage(e.data)).catch(() => {})
  } catch {
    // no listener (panel closed) — drop the frame
  }
})
