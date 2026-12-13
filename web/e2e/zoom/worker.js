// Only loaded in a temporary Playwright profile. No host or content permissions.
globalThis.doubleZoom = async () => {
  await chrome.tabs.setZoom(2);
  return chrome.tabs.getZoom();
};
