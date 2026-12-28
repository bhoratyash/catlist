"use strict";

(function () {
  const toast = document.getElementById("toast");
  const buttons = Array.from(document.querySelectorAll("[data-copy]"));
  let toastTimer = null;

  function showToast(message) {
    if (!toast) return;
    toast.textContent = message;
    toast.classList.add("is-visible");
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(function () {
      toast.classList.remove("is-visible");
    }, 2200);
  }

  async function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch (error) {
        // Fall through to the legacy copy path.
      }
    }

    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.top = "0";
    area.style.left = "-9999px";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();

    let copied = false;
    try {
      copied = document.execCommand("copy");
    } catch (error) {
      copied = false;
    }
    document.body.removeChild(area);
    return copied;
  }

  buttons.forEach(function (button) {
    const label = button.querySelector(".copy-label");
    const originalLabel = label ? label.textContent : "Copy";

    button.addEventListener("click", async function () {
      const value = button.getAttribute("data-copy");
      if (!value) return;

      const copied = await copyText(value);
      const name = button.getAttribute("data-name") || "Link";

      if (!copied) {
        showToast("Copy blocked — select the link and copy it manually.");
        return;
      }

      button.classList.add("is-copied");
      if (label) label.textContent = "Copied!";
      showToast(name + " copied to clipboard");

      window.setTimeout(function () {
        button.classList.remove("is-copied");
        if (label) label.textContent = originalLabel;
      }, 1900);
    });
  });
})();
