async function check(base, body = {}) {
  const response = await fetch(base + "/registration", {
    method: "POST", credentials: "same-origin", cache: "no-store", referrerPolicy: "no-referrer",
    headers: { "Content-Type": "application/json", "X-Skyra-Booking": "1" },
    body: JSON.stringify(body), signal: AbortSignal.timeout(15000),
  });
  const result = await response.json();
  if (!response.ok || typeof result.complete !== "boolean") {
    const error = new Error(result.error || "Unable to check your account. Try again.");
    error.code = result.code;
    throw error;
  }
  return result;
}

export function completeRegistration(base = "/apps/skyra-booking") {
  if (!window.skyraRegistrationPending) {
    window.skyraRegistrationPending = check(base).then((status) => {
      if (status.complete) return;
      if (!status.email) throw new Error("Sign in with your email address to continue.");
      return new Promise((resolve, reject) => {
        const dialog = document.createElement("dialog");
        dialog.setAttribute("aria-label", "Complete your Skyra registration");
        dialog.style.cssText = "margin:auto;padding:0;border:0;border-radius:18px;width:min(420px,92vw);max-height:90dvh;background:white;color:#231e22";
        dialog.innerHTML = `<form style="display:grid;gap:16px;padding:28px;font:16px/1.5 system-ui;text-align:left">
          <strong style="font-size:22px">Complete your registration</strong>
          <label>Email (signed in)<input name="email" type="email" readonly required></label>
          <label>Phone (required)<input name="phone" type="tel" autocomplete="tel" maxlength="40" placeholder="+61 412 345 678" required autofocus>
          <small>Include the country code, such as +61 for Australia.</small></label>
          <div role="alert" style="color:#ab2638" hidden></div>
          <button type="submit" style="border:0;border-radius:40px;padding:14px;background:#251c23;color:white;cursor:pointer">Save and continue</button>
          <button type="button" style="border:0;background:none;color:inherit;cursor:pointer">Cancel</button>
        </form>`;
        const form = dialog.querySelector("form");
        const message = form.querySelector('[role="alert"]');
        const [save, cancel] = form.querySelectorAll("button");
        for (const input of form.querySelectorAll("input"))
          input.style.cssText = "display:block;box-sizing:border-box;width:100%;margin-top:5px;padding:12px;font:inherit;border:1px solid #aba3a8;border-radius:8px;background:white;color:inherit";
        form.elements.email.value = status.email;
        cancel.onclick = () => dialog.close();
        dialog.oncancel = event => { if (save.disabled) event.preventDefault(); };
        dialog.onclose = () => {
          dialog.remove();
          if (dialog.returnValue === "saved") resolve();
          else reject(new Error("Registration cancelled. Enter your phone to continue."));
        };
        form.onsubmit = async event => {
          event.preventDefault();
          if (save.disabled) return;
          save.disabled = cancel.disabled = true;
          save.textContent = "Saving…";
          try {
            const result = await check(base, {email: status.email, phone: form.elements.phone.value.trim()});
            if (!result.complete) throw new Error("Check your number and try again.");
            dialog.close("saved");
          } catch (error) {
            message.hidden = false;
            message.textContent = error.message;
            save.disabled = cancel.disabled = false;
            save.textContent = "Save and continue";
          }
        };
        document.body.append(dialog);
        dialog.showModal();
      });
    }).finally(() => { delete window.skyraRegistrationPending; });
  }
  return window.skyraRegistrationPending;
}
