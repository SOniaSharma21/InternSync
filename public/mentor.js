import { apiFetch, escapeHtml, handleLogout, showFlash } from "./utils.js";

const flashStack = document.getElementById("flash-stack");
const internSearchInput = document.getElementById("intern-search-input");
const internListContainer = document.getElementById("intern-list-container");
const detailPanel = document.getElementById("detail-panel");

let selectedInternId = null;
let detailDateFilter = "";
let detailOnlyBlockers = false;

function renderInternList(interns, search) {
  document.getElementById("interns-heading").textContent = `Interns (${interns.length})`;

  if (!interns.length) {
    internListContainer.innerHTML = `
      <div class="empty-state compact">
        <p class="muted">No interns registered yet${
          search ? ` matching "${escapeHtml(search)}"` : ""
        }.</p>
      </div>
    `;
    return;
  }

  const items = interns
    .map((item) => {
      const activeClass = selectedInternId === item.id ? "active" : "";
      const lastUpdated = item.last_updated_at
        ? `Last updated: ${escapeHtml(item.last_updated_date_display)} ${escapeHtml(
            item.last_updated_time_display
          )}`
        : "No logs submitted yet";
      const blockerBadge =
        item.blocker_count > 0
          ? `<span class="mini-blocker-badge">${item.blocker_count} blocker${
              item.blocker_count === 1 ? "" : "s"
            }</span>`
          : "";

      return `
        <li>
          <button type="button" class="intern-item ${activeClass}" data-intern-id="${item.id}">
            <div class="intern-item-top">
              <span class="intern-name">${escapeHtml(item.full_name)}</span>
              <code class="id-chip">${escapeHtml(item.intern_code)}</code>
            </div>
            <div class="intern-item-meta">
              <span>${escapeHtml(item.track)}</span>
              <span>${item.total_logs} log${item.total_logs === 1 ? "" : "s"}</span>
            </div>
            <div class="intern-item-foot">
              <small>${lastUpdated}</small>
              ${blockerBadge}
            </div>
          </button>
        </li>
      `;
    })
    .join("");

  internListContainer.innerHTML = `<ul class="intern-list">${items}</ul>`;
  internListContainer.querySelectorAll(".intern-item").forEach((btn) => {
    btn.addEventListener("click", () => {
      selectedInternId = btn.dataset.internId;
      detailDateFilter = "";
      detailOnlyBlockers = false;
      loadInterns();
      loadInternDetail(selectedInternId);
    });
  });
}

function renderInternDetail(data) {
  const { intern, logs } = data;
  const hasFilter = Boolean(detailDateFilter || detailOnlyBlockers);

  const tableOrEmpty = logs.length
    ? `
      <div class="records-table-wrap">
        <table class="records-table">
          <thead>
            <tr>
              <th>Entered Date &amp; Time</th>
              <th>Last Updated</th>
              <th>Task Date</th>
              <th>Task of Today</th>
              <th>Work Done</th>
              <th>Blockage / Problems</th>
            </tr>
          </thead>
          <tbody>
            ${logs
              .map(
                (log) => `
                <tr class="${log.has_blocker ? "row-blocker" : ""}">
                  <td class="col-timestamp">
                    <strong>${escapeHtml(log.entered_date_display)}</strong>
                    <span>${escapeHtml(log.entered_time_display)}</span>
                  </td>
                  <td class="col-timestamp">
                    <strong>${escapeHtml(log.last_updated_date_display)}</strong>
                    <span>${escapeHtml(log.last_updated_time_display)}</span>
                    ${
                      log.was_edited
                        ? '<small class="updated-note">Edited</small>'
                        : '<small class="muted-italic">Initial entry</small>'
                    }
                  </td>
                  <td class="col-date">${escapeHtml(log.log_date_display)}</td>
                  <td class="col-text">${escapeHtml(log.today_task)}</td>
                  <td class="col-text">${escapeHtml(log.work_done)}</td>
                  <td class="col-text">
                    ${
                      log.has_blocker
                        ? `<span class="blocker-text">${escapeHtml(log.blockages)}</span>`
                        : '<span class="muted-italic">None</span>'
                    }
                  </td>
                </tr>
              `
              )
              .join("")}
          </tbody>
        </table>
      </div>
    `
    : `
      <div class="empty-state">
        <h3>No records found for ${escapeHtml(intern.full_name)}</h3>
        <p class="muted">${
          hasFilter
            ? "No logs match your current date/blocker filter."
            : "This intern has created their ID but has not submitted any daily updates yet."
        }</p>
      </div>
    `;

  detailPanel.innerHTML = `
    <div class="detail-header">
      <div>
        <div class="detail-title-row">
          <h2>${escapeHtml(intern.full_name)}</h2>
          <code class="id-chip">${escapeHtml(intern.intern_code)}</code>
          <span class="track-pill">${escapeHtml(intern.track)}</span>
        </div>
        ${intern.email ? `<p class="muted">${escapeHtml(intern.email)}</p>` : ""}
        <p class="muted">
          Joined ${escapeHtml(intern.joined_display)} &middot; Total Submissions: <strong>${intern.total_logs}</strong>${
            intern.last_updated_at
              ? ` &middot; Last Updated: <strong>${escapeHtml(
                  intern.last_updated_date_display
                )} at ${escapeHtml(intern.last_updated_time_display)}</strong>`
              : ""
          }
        </p>
      </div>
      <div class="detail-actions">
        <a href="/api/mentor/interns/${intern.id}/export" class="btn btn-secondary btn-sm">Export CSV</a>
      </div>
    </div>

    <form id="detail-filter-form" class="filter-bar">
      <input type="date" id="detail-date" value="${escapeHtml(detailDateFilter)}" aria-label="Filter by task date" />
      <label class="checkbox-pill">
        <input type="checkbox" id="detail-blockers" ${detailOnlyBlockers ? "checked" : ""} />
        <span>Blockages only</span>
      </label>
      <button type="submit" class="btn btn-secondary btn-sm">Apply</button>
      ${
        hasFilter
          ? '<button type="button" id="detail-clear" class="btn btn-ghost btn-sm">Clear</button>'
          : ""
      }
    </form>

    ${tableOrEmpty}
  `;

  document.getElementById("detail-filter-form")?.addEventListener("submit", (e) => {
    e.preventDefault();
    detailDateFilter = document.getElementById("detail-date").value;
    detailOnlyBlockers = document.getElementById("detail-blockers").checked;
    loadInternDetail(intern.id);
  });

  document.getElementById("detail-clear")?.addEventListener("click", () => {
    detailDateFilter = "";
    detailOnlyBlockers = false;
    loadInternDetail(intern.id);
  });
}

async function loadInternDetail(internId) {
  const params = new URLSearchParams();
  if (detailDateFilter) params.set("date", detailDateFilter);
  if (detailOnlyBlockers) params.set("onlyBlockers", "1");
  const query = params.toString();

  try {
    const data = await apiFetch(
      `/api/mentor/interns/${internId}/logs${query ? `?${query}` : ""}`
    );
    renderInternDetail(data);
  } catch (err) {
    showFlash(flashStack, err.message, "error");
  }
}

async function loadInterns() {
  const search = internSearchInput.value.trim();
  const params = new URLSearchParams();
  if (search) params.set("search", search);
  const query = params.toString();

  try {
    const data = await apiFetch(`/api/mentor/interns${query ? `?${query}` : ""}`);
    document.getElementById("nav-mentor-name").textContent = data.mentor.fullName;
    document.getElementById("nav-mentor-username").textContent = data.mentor.username;
    document.getElementById("stat-interns").textContent = data.summary.totalInterns;
    document.getElementById("stat-logs").textContent = data.summary.totalLogsAll;
    document.getElementById("stat-blockers").textContent = data.summary.totalBlockersAll;

    renderInternList(data.interns, search);
  } catch (err) {
    if (err.message.includes("Mentor login is required")) {
      window.location.href = "/?tab=mentor-login";
      return;
    }
    showFlash(flashStack, err.message, "error");
  }
}

const inviteListContainer = document.getElementById("invite-list-container");

function renderInvites(invites) {
  if (!invites.length) {
    inviteListContainer.innerHTML = '<p class="muted">No invite codes yet. Generate one above.</p>';
    return;
  }
  const rows = invites
    .map((inv) => {
      const joined = inv.interns.length
        ? inv.interns.map((i) => `${escapeHtml(i.full_name)} (${escapeHtml(i.intern_code)})`).join(", ")
        : "—";
      const statusLabel = { active: "Active", used: "Fully used", revoked: "Revoked" }[inv.status];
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
          <td>${escapeHtml(statusLabel)}</td>
          <td>${joined}</td>
          <td>${copy} ${actions}</td>
        </tr>`;
    })
    .join("");
  inviteListContainer.innerHTML = `
    <div class="records-table-wrap">
      <table class="records-table">
        <thead><tr><th>Code</th><th>Label</th><th>Uses</th><th>Status</th><th>Joined</th><th></th></tr></thead>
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
  inviteListContainer.querySelectorAll("[data-revoke]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      if (!window.confirm("Revoke this invite code? Interns who already joined are not affected.")) return;
      try {
        await apiFetch(`/api/mentor/invites/${btn.dataset.revoke}`, { method: "DELETE" });
        loadInvites();
      } catch (err) {
        showFlash(flashStack, err.message, "error");
      }
    });
  });
}

async function loadInvites() {
  try {
    const data = await apiFetch("/api/mentor/invites");
    renderInvites(data.invites);
  } catch (err) {
    showFlash(flashStack, err.message, "error");
  }
}

document.getElementById("invite-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    const data = await apiFetch("/api/mentor/invites", {
      method: "POST",
      body: JSON.stringify({
        label: document.getElementById("invite-label").value,
        maxUses: document.getElementById("invite-max-uses").value,
      }),
    });
    document.getElementById("invite-label").value = "";
    showFlash(flashStack, `New invite code: ${data.invite.code}`, "success");
    loadInvites();
  } catch (err) {
    showFlash(flashStack, err.message, "error");
  }
});

document.getElementById("intern-search-form").addEventListener("submit", (e) => {
  e.preventDefault();
  loadInterns();
});

document.getElementById("logout-btn").addEventListener("click", handleLogout);

loadInterns();
loadInvites();
