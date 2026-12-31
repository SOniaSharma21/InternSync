import { apiFetch, escapeHtml, handleLogout, showFlash } from "./utils.js";

const flashStack = document.getElementById("flash-stack");
const inviteListContainer = document.getElementById("invite-list-container");
const validitySelect = document.getElementById("invite-validity");
const customHoursInput = document.getElementById("invite-custom-hours");

validitySelect.addEventListener("change", () => {
  const isCustom = validitySelect.value === "custom";
  customHoursInput.hidden = !isCustom;
  customHoursInput.required = isCustom;
  if (isCustom && !customHoursInput.value) {
    customHoursInput.value = "12";
  }
});

function renderInvites(invites) {
  if (!invites.length) {
    inviteListContainer.innerHTML = '<p class="muted">No invite codes yet. Generate one above.</p>';
    return;
  }
  const rows = invites
    .map((inv) => {
      const joined = inv.interns.length
        ? inv.interns
          .map((i) => {
            const name = `${escapeHtml(i.full_name)} (${escapeHtml(i.intern_code)})`;
            const action = i.removed
              ? '<span class="muted">Removed</span>'
              : `<button type="button" class="btn btn-ghost btn-sm" data-invite="${escapeHtml(inv.id)}" data-remove="${escapeHtml(i.id)}">Remove</button>`;
            return `<div>${name} ${action}</div>`;
          })
          .join("")
        : "—";
      const statusLabel = {
        active: "Active",
        used: "Fully used",
        expired: "Expired",
        revoked: "Revoked",
      }[inv.status] || inv.status;
      const actions =
        inv.status === "revoked"
          ? ""
          : `<button type="button" class="btn btn-ghost btn-sm" data-revoke="${escapeHtml(inv.id)}">Revoke</button>`;
      const copy =
        inv.status === "active"
          ? `<button type="button" class="btn btn-secondary btn-sm" data-copy="${escapeHtml(inv.code)}">Copy</button>`
          : "";
      return `
        <tr>
          <td><code class="id-chip">${escapeHtml(inv.code)}</code></td>
          <td>${escapeHtml(inv.label) || "—"}</td>
          <td>${inv.uses} / ${inv.max_uses}</td>
          <td>${escapeHtml(inv.expires_display || "No expiry")}</td>
          <td>${escapeHtml(statusLabel)}</td>
          <td>${joined}</td>
          <td>${copy} ${actions}</td>
        </tr>`;
    })
    .join("");
  inviteListContainer.innerHTML = `
    <div class="records-table-wrap">
      <table class="records-table">
        <thead><tr><th>Code</th><th>Label</th><th>Uses</th><th>Valid Until</th><th>Status</th><th>Joined</th><th></th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;

  inviteListContainer.querySelectorAll("[data-copy]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(btn.dataset.copy);
        showFlash(flashStack, "Invite code copied.", "success");
      } catch {
        showFlash(flashStack, "Could not copy automatically; select the code and copy it.", "error");
      }
    });
  });
  inviteListContainer.querySelectorAll("[data-remove]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      if (!window.confirm("Remove this intern? They lose access and their place on this code opens for a new intern.")) return;
      try {
        await apiFetch(`/api/mentor/invites/${btn.dataset.invite}/interns/${btn.dataset.remove}`, { method: "DELETE" });
        loadInvites();
      } catch (err) {
        showFlash(flashStack, err.message, "error");
      }
    });
  });
  inviteListContainer.querySelectorAll("[data-revoke]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      if (!window.confirm("Revoke this invite code? Interns who already joined lose access.")) return;
      try {
        await apiFetch(`/api/mentor/invites/${btn.dataset.revoke}`, { method: "DELETE" });
        loadInvites();
      } catch (err) {
        showFlash(flashStack, err.message, "error");
      }
    });
  });
}

async function loadMentorHeader() {
  try {
    const data = await apiFetch("/api/mentor/interns");
    document.getElementById("nav-mentor-name").textContent = data.mentor.fullName;
  } catch (err) {
    if (err.message.includes("Mentor login is required")) {
      window.location.href = "/?tab=mentor-login";
    }
  }
}

async function loadInvites() {
  try {
    const data = await apiFetch("/api/mentor/invites");
    renderInvites(data.invites);
  } catch (err) {
    if (err.message.includes("Mentor login is required")) {
      window.location.href = "/?tab=mentor-login";
      return;
    }
    showFlash(flashStack, err.message, "error");
  }
}

document.getElementById("invite-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const rawValidity = validitySelect.value;
  const validHours =
    rawValidity === "custom"
      ? customHoursInput.value
      : rawValidity === ""
        ? null
        : rawValidity;

  try {
    const data = await apiFetch("/api/mentor/invites", {
      method: "POST",
      body: JSON.stringify({
        label: document.getElementById("invite-label").value,
        maxUses: document.getElementById("invite-max-uses").value,
        validHours,
      }),
    });
    document.getElementById("invite-label").value = "";
    showFlash(
      flashStack,
      `New invite code: ${data.invite.code} (${data.invite.expires_display})`,
      "success"
    );
    loadInvites();
  } catch (err) {
    showFlash(flashStack, err.message, "error");
  }
});

document.getElementById("logout-btn").addEventListener("click", handleLogout);

loadMentorHeader();
loadInvites();