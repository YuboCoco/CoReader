// Injected only by the isolated release acceptance launcher.
(() => {
  let opened = false;
  const timer = setInterval(() => {
    const skip = [...document.querySelectorAll('.elr-welcome-backdrop button')]
      .find((button) => /^(跳过|Skip)$/i.test(button.textContent.trim()));
    if (skip) skip.click();
    if (document.getElementById('startup-screen')) return;
    if (!opened) {
      const button = document.querySelector('.pl-paper-title');
      if (!button) return;
      opened = true;
      button.click();
    }
    const page = document.querySelector('.pdfViewer .page[data-loaded] canvas');
    if (!page?.width || !page?.height || !window.__TAURI__?.core) return;
    clearInterval(timer);
    window.__TAURI__.core.invoke('reader_window_ready', { pdfRendered: true }).catch(console.error);
  }, 100);
  setTimeout(() => clearInterval(timer), 50_000);
})();
