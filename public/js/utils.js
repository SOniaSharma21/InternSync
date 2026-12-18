export function escapeHtml(str) {
  return String(str ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export async function apiFetch(url, options = {}) {
  const res = await fetch(url, {
    headers: {
      "Content-Type": "application/json",
      ...(options.headers || {}),
    },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

export function showFlash(container, message, type = "success") {
  if (!container) return;
  container.innerHTML = `
    <div class="flash flash-${escapeHtml(type)}">
      <span>${escapeHtml(message)}</span>
      <button type="button" class="flash-close" aria-label="Dismiss">&times;</button>
    </div>
  `;
  const closeBtn = container.querySelector(".flash-close");
  if (closeBtn) {
    closeBtn.addEventListener("click", () => {
      container.innerHTML = "";
    });
  }
  if (type === "error" && typeof container.scrollIntoView === "function") {
    container.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }
}

export async function handleLogout() {
  await apiFetch("/api/logout", { method: "POST" });
  window.location.href = "/";
}
