import { apiFetch, escapeHtml, handleLogout, showFlash } from "./utils.js";

const flashStack = document.getElementById("flash-stack");
const logDateInput = document.getElementById("log-date-input");
const filterQ = document.getElementById("filter-q");
const filterDate = document.getElementById("filter-date");
const filterBlockers = document.getElementById("filter-blockers");
const filterReset = document.getElementById("filter-reset");
const historyContainer = document.getElementById("history-container");
const importCsvBtn = document.getElementById("import-csv-btn");
const importCsvInput = document.getElementById("import-csv-input");

let editingLogId = null;
let searchDebounceTimer = null;

function setTodayDate() {
  const now = new Date();
  const iso = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(
    now.getDate()
  ).padStart(2, "0")}`;
  if (logDateInput) {
    logDateInput.value = iso;
    logDateInput.min = iso;
    logDateInput.max = iso;
  }
}

function formatRemainingTime(ms) {
  if (!ms || ms <= 0) return "0m";
  const totalMinutes = Math.floor(ms / 60000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours > 0) return `${hours}h ${minutes}m left`;
  return `${Math.max(1, minutes)}m left`;
}

function renderLogCard(log) {
  const isEditing = editingLogId === log.id && log.can_edit;
  const updatedHtml = log.updated_at
    ? `<span class="timestamp-text">Updated: ${escapeHtml(log.updated_date_display)} at ${escapeHtml(
      log.updated_time_display
    )}</span>`
    : "";

  const editControlHtml = log.can_edit && log.updated_at
    ? `<span class="locked-badge">Already updated once</span>`
    : log.can_edit
      ? `<span class="edit-window-badge">${escapeHtml(
        formatRemainingTime(log.remaining_edit_ms)
      )} (until 12:00 AM)</span>
       ${isEditing
        ? ""
        : `<button type="button" class="btn btn-secondary btn-sm edit-log-btn" data-log-id="${log.id}">Edit</button>`
      }`
      : `<span class="locked-badge">Locked (past 12:00 AM)</span>`;

  const bodyHtml = isEditing
    ? `
      <form class="inline-edit-form stack-form" data-log-id="${log.id}">
        <label class="field">
          <span>Task of Today</span>
          <textarea name="todayTask" rows="3" required>${escapeHtml(log.today_task)}</textarea>
        </label>
        <label class="field">
          <span>Work Done</span>
          <textarea name="workDone" rows="3" required>${escapeHtml(log.work_done)}</textarea>
        </label>
        <label class="field">
          <span>Problems &amp; Blockages</span>
          <textarea name="blockages" rows="2" placeholder="Leave blank if none">${escapeHtml(
      log.blockages
    )}</textarea>
        </label>
        <div class="inline-edit-actions">
          <button type="submit" class="btn btn-primary btn-sm">Save Update</button>
          <button type="button" class="btn btn-ghost btn-sm cancel-edit-btn">Cancel</button>
        </div>
      </form>
    `
    : `
      <div class="log-sections">
        <div class="log-block">
          <h4>Task of Today</h4>
          <p>${escapeHtml(log.today_task)}</p>
        </div>
        <div class="log-block">
          <h4>Work Done</h4>
          <p>${escapeHtml(log.work_done)}</p>
        </div>
        <div class="log-block ${log.has_blocker ? "blocker-box" : ""}">
          <h4>Problems &amp; Blockages</h4>
          ${log.has_blocker
      ? `<p>${escapeHtml(log.blockages)}</p>`
      : '<p class="muted-italic">No problems or blockages reported.</p>'
    }
        </div>
      </div>
    `;

  return `
    <article class="log-card ${log.has_blocker ? "log-has-blocker" : ""}">
      <div class="log-meta">
        <div class="log-date-group">
          <span class="date-badge">Task Date: ${escapeHtml(log.log_date_display)}</span>
          <span class="timestamp-text">
            Entered: ${escapeHtml(log.entered_date_display)} at ${escapeHtml(log.entered_time_display)}
          </span>
          ${updatedHtml}
        </div>
        <div class="log-meta-actions">
          ${editControlHtml}
          ${log.has_blocker
      ? '<span class="status-badge status-blocker">Blocker Reported</span>'
      : '<span class="status-badge status-clear">No Blockers</span>'
    }
        </div>
      </div>
      ${bodyHtml}
    </article>
  `;
}

function renderLogs(logs, hasActiveFilter) {
  document.getElementById("shown-count").textContent = `${logs.length} shown`;

  if (!logs.length) {
    historyContainer.innerHTML = `
      <div class="empty-state">
        <h3>No daily logs yet</h3>
        <p class="muted">${hasActiveFilter
        ? "No entries match your current filter. Try resetting filters."
        : "Submit your first daily task, work done, and blockage update using the form on the left."
      }</p>
      </div>
    `;
    return;
  }

  historyContainer.innerHTML = `<div class="log-list">${logs.map(renderLogCard).join("")}</div>`;

  historyContainer.querySelectorAll(".edit-log-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      editingLogId = btn.dataset.logId;
      renderLogs(logs, hasActiveFilter);
    });
  });

  historyContainer.querySelectorAll(".cancel-edit-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      editingLogId = null;
      renderLogs(logs, hasActiveFilter);
    });
  });

  historyContainer.querySelectorAll(".inline-edit-form").forEach((form) => {
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const logId = form.dataset.logId;
      try {
        const res = await apiFetch(`/api/intern/logs/${logId}`, {
          method: "PUT",
          body: JSON.stringify({
            todayTask: form.todayTask.value,
            workDone: form.workDone.value,
            blockages: form.blockages.value,
          }),
        });
        editingLogId = null;
        showFlash(flashStack, res.message, "success");
        await loadInternData();
      } catch (err) {
        showFlash(flashStack, err.message, "error");
        await loadInternData();
      }
    });
  });
}

async function loadInternData() {
  const params = new URLSearchParams();
  const q = filterQ.value.trim();
  const dateVal = filterDate.value.trim();
  const onlyBlockers = filterBlockers.checked;

  if (q) params.set("q", q);
  if (dateVal) params.set("date", dateVal);
  if (onlyBlockers) params.set("onlyBlockers", "1");

  const hasActiveFilter = Boolean(q || dateVal || onlyBlockers);
  filterReset.hidden = !hasActiveFilter;

  try {
    const query = params.toString();
    const data = await apiFetch(`/api/intern/logs${query ? `?${query}` : ""}`);
    const { intern, stats, logs } = data;

    document.getElementById("nav-intern-name").textContent = intern.full_name;
    document.getElementById("welcome-heading").textContent = `Welcome, ${intern.full_name}`;
    document.getElementById("intern-subtitle").innerHTML = intern.mentor_name
      ? `Mentor: <strong>${escapeHtml(intern.mentor_name)}</strong>`
      : "Mentor: <strong>Unassigned</strong>";

    document.getElementById("stat-total").textContent = stats.totalUpdates;
    document.getElementById("stat-days").textContent = stats.uniqueDays;
    document.getElementById("stat-blockers").textContent = stats.blockerUpdates;

    renderLogs(logs, hasActiveFilter);
  } catch (err) {
    if (err.message.includes("login required")) {
      window.location.href = "/?tab=intern-login";
      return;
    }
    showFlash(flashStack, err.message, "error");
  }
}

document.getElementById("daily-log-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = e.currentTarget;
  try {
    const res = await apiFetch("/api/intern/logs", {
      method: "POST",
      body: JSON.stringify({
        logDate: form.logDate.value,
        todayTask: form.todayTask.value,
        workDone: form.workDone.value,
        blockages: form.blockages.value,
      }),
    });
    form.todayTask.value = "";
    form.workDone.value = "";
    form.blockages.value = "";
    showFlash(flashStack, res.message, "success");
    await loadInternData();
  } catch (err) {
    showFlash(flashStack, err.message, "error");
  }
});

document.getElementById("history-filter-form").addEventListener("submit", (e) => {
  e.preventDefault();
  clearTimeout(searchDebounceTimer);
  loadInternData();
});

filterQ.addEventListener("input", () => {
  clearTimeout(searchDebounceTimer);
  searchDebounceTimer = setTimeout(() => {
    loadInternData();
  }, 150);
});

filterDate.addEventListener("change", loadInternData);
filterBlockers.addEventListener("change", loadInternData);

filterReset.addEventListener("click", () => {
  filterQ.value = "";
  filterDate.value = "";
  filterBlockers.checked = false;
  loadInternData();
});

importCsvBtn.addEventListener("click", () => {
  importCsvInput.value = "";
  importCsvInput.click();
});

importCsvInput.addEventListener("change", async () => {
  const file = importCsvInput.files?.[0];
  if (!file) return;
  try {
    const csvText = await file.text();
    const res = await apiFetch("/api/intern/logs/import", {
      method: "POST",
      body: JSON.stringify({ csvText }),
    });
    showFlash(flashStack, res.message, "success");
    await loadInternData();
  } catch (err) {
    showFlash(flashStack, err.message, "error");
  }
});

document.getElementById("logout-btn").addEventListener("click", handleLogout);

setTodayDate();
loadInternData();
