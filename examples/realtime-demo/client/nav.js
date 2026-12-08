// Shared navigation and session helpers for the demo pages.
export function navigate(to) {
  location.href = to;
}

export function renderNav(links) {
  const nav = document.getElementById('nav');
  nav.replaceChildren(...links.map(({ label, href, go }) => {
    const a = document.createElement('a');
    a.href = href;
    a.textContent = label;
    if (location.pathname === href) a.className = 'active';
    a.addEventListener('click', (e) => {
      e.preventDefault();
      go();
    });
    return a;
  }));
}

export async function getSession() {
  const res = await fetch('/api/session');
  if (!res.ok) return null;
  const body = await res.json();
  return body.signedIn ? body : null;
}

export const rt = () => window.__OPEN_VIEW_RT__ || null;
