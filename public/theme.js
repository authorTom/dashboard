/**
 * Loaded as a blocking script in <head>, ahead of first paint, so a saved theme
 * never flashes the wrong colours. (The CSP rules out doing this inline.)
 */
(() => {
  const KEY = 'dashboard:theme';
  const root = document.documentElement;
  const system = matchMedia('(prefers-color-scheme: dark)');

  function apply(theme) {
    if (theme === 'light' || theme === 'dark') root.dataset.theme = theme;
    else delete root.dataset.theme;

    // Tints the browser chrome on phones to match the header.
    const dark = (root.dataset.theme ?? (system.matches ? 'dark' : 'light')) === 'dark';
    document.querySelector('meta[name="theme-color"]').content = dark ? '#151817' : '#fdfefd';
  }

  apply(localStorage.getItem(KEY));
  system.addEventListener('change', () => apply(localStorage.getItem(KEY)));

  window.toggleTheme = () => {
    const os = system.matches ? 'dark' : 'light';
    const next = (root.dataset.theme ?? os) === 'dark' ? 'light' : 'dark';
    // Back in step with the OS: drop the override so it keeps following it.
    if (next === os) localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, next);
    apply(localStorage.getItem(KEY));
  };
})();
