// Only in the iPhone test's build (e2e/phone.mjs inject): goes through the app's own screens and tells the test what it sees.
(async () => {
  const T = "http://127.0.0.1:8971", sleep = (ms) => new Promise((r) => setTimeout(r, ms)), say = (o) => fetch(T + "/report", { method: "POST", body: JSON.stringify(o) });
  if ((await (await fetch(T + "/go")).text()) !== "yes") return;
  if (!localStorage.getItem("vf.set")) { localStorage.setItem("vf.set", JSON.stringify({ rate: 0, lock: 30 })); return location.reload(); }
  const $ = (s) => document.querySelector(s), until = async (why, f, secs = 40) => { const t = Date.now(); while (!(await f())) { if (Date.now() - t > secs * 1000) throw new Error("waited for " + why + " | " + document.body.innerText.slice(0, 300)); await sleep(200); } };
  const button = (n) => [...document.querySelectorAll("button")].filter((b) => (b.getAttribute("aria-label") || b.textContent).trim() === n && !b.disabled).at(-1);
  const click = (n) => until("button " + n, () => { const b = button(n); b?.click(); return !!b; });
  const pin = () => { for (const d of "804215") [...document.querySelectorAll(".pad button")].find((b) => b.textContent === d).click(); };
  const file = (n) => [...document.querySelectorAll(".file")].find((f) => f.querySelector("b").textContent === n), card = (n) => file(n)?.querySelector("small").textContent ?? "";
  const add = (name, data) => { const d = new DataTransfer(); d.items.add(new File([data], name)); dispatchEvent(new DragEvent("drop", { dataTransfer: d, bubbles: true, cancelable: true })); };
  const logs = []; for (const k of ["warn", "error"]) { const was = console[k]; console[k] = (...a) => { logs.push(a.map((x) => x?.message ?? String(x)).join(" ")); was.apply(console, a); }; }
  addEventListener("securitypolicyviolation", (e) => logs.push("csp " + e.effectiveDirective + " " + e.blockedURI));
  try {
    const f = fetch; globalThis.fetch = (u, o) => f(String(u).replace("https://marobotic.dev", T), o);
    await until("signing in", () => $("input[type=email]")); $("input[type=email]").value = "made-up@x.dev"; $("input[type=password]").value = "correct horse";
    await click("Sign in"); await click("I saved it"); await until("the PIN", () => $(".pad")); pin(); await until("the PIN again", () => document.body.textContent.includes("Once more")); pin();
    await until("the files", () => $(".bar.main")); await sleep(1500); if ($(".m-modal")) { button("Cancel")?.click(); await sleep(500); }
    const b = new Uint8Array(6 * 1048576); for (let i = 0; i < b.length; i += 65536) crypto.getRandomValues(b.subarray(i, i + 65536));
    add("Plain.bin", b); await until("the file", () => card("Plain.bin")); await say({ added: true });
    await until("its upload", () => /On this device/.test(card("Plain.bin")), 70); await say({ uploaded: true, logs });
    add("Film.mp4", await (await fetch(T + "/film.mp4")).arrayBuffer()); await until("the film's upload", () => /On this device/.test(card("Film.mp4")), 80);
    file("Film.mp4").querySelector("[aria-label=More]").click(); await sleep(500); [...document.querySelectorAll("[role=menuitem]")].find((x) => x.textContent === "Remove from this device").click(); await until("only online", () => /Online only/.test(card("Film.mp4")));
    const had = Number(await (await fetch(T + "/served")).text()), t = Date.now();
    file("Film.mp4").focus(); file("Film.mp4").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    let asked = false; await until("the film", () => { const v = $(".player video"); if (v && v.readyState >= 3 && v.paused && Date.now() - t > 12000 && !asked) { asked = true; button("Play")?.click(); logs.push("needed a tap"); } return v?.currentTime > 0.5; }, 50);
    const v = $(".player video"); await say({ plays: (Date.now() - t) / 1000, src: v.src, served: Number(await (await fetch(T + "/served")).text()) - had, logs });
    const r = $(".seek"); r.value = 800; r.dispatchEvent(new Event("input")); await until("the later place", () => $(".player video").currentTime > 48.5, 30); await say({ moved: true });
  } catch (e) { await say({ error: e.message, logs, video: $(".player video")?.src }); }
})();
