chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true })

// Clean up stored tabId if a managed background AI tab is manually closed by the user.
chrome.tabs.onRemoved.addListener(async tabId => {
  try {
    const { moaTabs } = await chrome.storage.local.get('moaTabs')
    if (!moaTabs) return
    let changed = false
    for (const [name, id] of Object.entries(moaTabs)) {
      if (id === tabId) {
        delete moaTabs[name]
        changed = true
      }
    }
    if (changed) await chrome.storage.local.set({ moaTabs })
  } catch {
    // Ignore cleanup errors during service worker wakeup/shutdown.
  }
})
