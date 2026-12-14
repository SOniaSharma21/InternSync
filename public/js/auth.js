import { apiFetch, showFlash } from "./utils.js";

const flashStack = document.getElementById("flash-stack");
const tabBtns = document.querySelectorAll(".tab-btn");
const tabPanels = document.querySelectorAll(".tab-panel");

function activateTab(tabName) {
  tabBtns.forEach((b) => b.classList.toggle("active", b.dataset.tab === tabName));
  tabPanels.forEach((p) => p.classList.toggle("active", p.id === `panel-${tabName}`));
}

const initialTab = new URLSearchParams(window.location.search).get("tab");
if (initialTab && ["intern-login", "intern-register", "mentor-login", "mentor-register"].includes(initialTab)) {
  activateTab(initialTab);
}

tabBtns.forEach((btn) => {
  btn.addEventListener("click", () => activateTab(btn.dataset.tab));
});

const suggestBtn = document.getElementById("suggest-id-btn");
const codeInput = document.getElementById("reg-intern-code");
if (suggestBtn && codeInput) {
  suggestBtn.addEventListener("click", () => {
    const rand = Math.floor(100 + Math.random() * 900);
    codeInput.value = `INT-${rand}`;
    codeInput.focus();
  });
}

apiFetch("/api/config")
  .then((cfg) => {
    const el = document.getElementById("default-mentor-user");
    const input = document.getElementById("mentor-username-input");
    if (el && cfg.defaultMentorUser) el.textContent = cfg.defaultMentorUser;
    if (input && cfg.defaultMentorUser) input.placeholder = `e.g. ${cfg.defaultMentorUser}`;
    const inviteField = document.getElementById("invite-code-field");
    if (inviteField) {
      inviteField.hidden = !cfg.mentorInviteRequired;
      inviteField.querySelector("input").required = Boolean(cfg.mentorInviteRequired);
    }
  })
  .catch(() => {});

document.getElementById("intern-login-form")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = e.currentTarget;
  try {
    const res = await apiFetch("/api/intern/login", {
      method: "POST",
      body: JSON.stringify({
        internCode: form.internCode.value,
        password: form.password.value,
      }),
    });
    window.location.href = res.redirect || "/intern";
  } catch (err) {
    showFlash(flashStack, err.message, "error");
  }
});

document.getElementById("intern-register-form")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = e.currentTarget;
  try {
    const res = await apiFetch("/api/intern/register", {
      method: "POST",
      body: JSON.stringify({
        internCode: form.internCode.value,
        fullName: form.fullName.value,
        track: form.track.value,
        password: form.password.value,
      }),
    });
    window.location.href = res.redirect || "/intern";
  } catch (err) {
    showFlash(flashStack, err.message, "error");
  }
});

document.getElementById("mentor-login-form")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = e.currentTarget;
  try {
    const res = await apiFetch("/api/mentor/login", {
      method: "POST",
      body: JSON.stringify({
        username: form.username.value,
        password: form.password.value,
      }),
    });
    window.location.href = res.redirect || "/mentor";
  } catch (err) {
    showFlash(flashStack, err.message, "error");
  }
});

document.getElementById("mentor-register-form")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = e.currentTarget;
  try {
    const res = await apiFetch("/api/mentor/register", {
      method: "POST",
      body: JSON.stringify({
        username: form.username.value,
        fullName: form.fullName.value,
        password: form.password.value,
        inviteCode: form.inviteCode.value,
      }),
    });
    window.location.href = res.redirect || "/mentor";
  } catch (err) {
    showFlash(flashStack, err.message, "error");
  }
});
