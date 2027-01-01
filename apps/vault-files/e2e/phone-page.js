// Only in the iPhone test's build (e2e/phone.mjs inject): goes through the app's own screens and tells the test what it sees.
(async () => {
  const T = "http://127.0.0.1:8971", sleep = (ms) => new Promise((r) => setTimeout(r, ms)), say = (o) => fetch(T + "/report", { method: "POST", body: JSON.stringify(o) });
  const go = await (await fetch(T + "/go")).text(); if (go === "no") return;
  if (!localStorage.getItem("vf.set")) { localStorage.setItem("vf.set", JSON.stringify({ rate: 0, lock: 30, paused: go === "yes" })); return location.reload(); }
  const starts = Number(localStorage.getItem("test.starts") ?? 0) + 1; localStorage.setItem("test.starts", String(starts)); const steps = [];
  const $ = (s) => document.querySelector(s), until = async (why, f, secs = 90) => { const t = Date.now(); while (!(await f())) { if (Date.now() - t > secs * 1000) throw new Error("waited for " + why + " | " + document.body.innerText.slice(0, 300)); await sleep(200); } };
  const button = (n) => [...document.querySelectorAll("button")].filter((b) => (b.getAttribute("aria-label") || b.textContent).trim() === n && !b.disabled).at(-1);
  const click = (n) => until("button " + n, () => { const b = button(n); if (b) steps.push(n + " " + Math.round(performance.now())); b?.click(); return !!b; });
  const pin = () => { for (const d of "804215") [...document.querySelectorAll(".pad button")].find((b) => b.textContent === d).click(); };
  const file = (n) => [...document.querySelectorAll(".file")].find((f) => f.querySelector("b").textContent === n), card = (n) => file(n)?.querySelector("small").textContent ?? "";
  const add = (name, data) => { const d = new DataTransfer(); d.items.add(new File([data], name)); dispatchEvent(new DragEvent("drop", { dataTransfer: d, bubbles: true, cancelable: true })); };
  const logs = []; for (const k of ["warn", "error"]) { const was = console[k]; console[k] = (...a) => { logs.push(a.map((x) => x?.message ?? String(x)).join(" ")); was.apply(console, a); }; }
  addEventListener("securitypolicyviolation", (e) => logs.push("csp " + e.effectiveDirective + " " + e.blockedURI));
  try {
    const f = fetch; globalThis.fetch = (u, o) => f(String(u).replace("https://marobotic.dev", T), o);
    if (localStorage.getItem("test.face")) {   // closed and opened again: Face ID by itself, and a button for it
      await until("the lock", () => $(".lock")); await say({ locked: true, button: !!button("Use Face ID") }); await until("Face ID opens it", () => $(".bar.main"), 120); await say({ faced: true, toasts: [...document.querySelectorAll(".m-toast")].map((t) => t.textContent) });
    } else {
    await until("signing in", () => $("input[type=email]")); $("input[type=email]").value = "made-up@x.dev"; $("input[type=password]").value = "correct horse";
    await click("Sign in"); await click("I saved it"); await until("the PIN", () => $(".pad")); pin(); await until("the PIN again", () => document.body.textContent.includes("Once more")); pin();
    await until("the files", () => $(".bar.main")); await sleep(1500);
    if (go === "photo") { await click("Turn on"); await until("it is on", () => !$(".m-modal") && JSON.parse(localStorage.getItem("vf.me")).bio, 20); localStorage.setItem("test.face", "1"); await sleep(2000); return await say({ faceOn: true }); }
    if ($(".m-modal")) { button("Cancel")?.click(); await sleep(500); }
    }
    if (go === "photo") {   // a photo, open; where it is on the screen is told as it changes, the fingers come from outside
      const touches = []; const c = document.createElement("canvas"), x = c.getContext("2d"); c.width = 1600; c.height = 1200;
      for (let i = 0; i < 16; i++) for (let j = 0; j < 12; j++) { x.fillStyle = `hsl(${i * 22} 60% ${30 + j * 4}%)`; x.fillRect(i * 100, j * 100, 100, 100); x.fillStyle = "#fff"; x.font = "30px sans-serif"; x.fillText(`${i},${j}`, i * 100 + 20, j * 100 + 60); }
      const png = await new Promise((r) => c.toBlob(r, "image/png")); for (const n of ["Grid.png", "Other.png"]) { add(n, png); await until("the photo", () => card(n)); } await sleep(1000); file("Grid.png").focus(); file("Grid.png").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      await until("the photo open", () => $(".stage img.pswp__img")?.naturalWidth && $(".stage img.pswp__img").getBoundingClientRect().width > 100); await sleep(500); await say({ open: true, logs, screen: [innerWidth, innerHeight, screen.width, screen.height, visualViewport.scale, Math.round(visualViewport.offsetTop), Math.round(scrollY)], stage: $(".stage").getBoundingClientRect() });
      for (const n of ["pointerdown", "pointermove", "pointerup", "pointercancel"]) addEventListener(n, (e) => { touches.push([n.slice(7), e.pointerId % 1000, Math.round(e.clientX), Math.round(e.clientY), Math.round(e.timeStamp) % 100000, e.target.className?.baseVal ?? e.target.className]); }, true);
      for (let was = ""; ; await sleep(60)) { const i = $(".stage img.pswp__img"); if (!i || !$(".stage .side")) continue; const r = i.getBoundingClientRect(), k = Math.min(r.width / 1600, r.height / 1200), w = { x: r.x + (r.width - 1600 * k) / 2, y: r.y + (r.height - 1200 * k) / 2, w: 1600 * k, h: 1200 * k, arrow: (({ x, y, width: w, height: h }) => ({ x, y, w, h }))($(".stage .side").getBoundingClientRect()) }, now = JSON.stringify(w); w.touches = touches; w.name = $(".page.media h1")?.textContent; w.bare = !!$(".page.media.bare"); if (now + w.bare + w.name !== was) { was = now + w.bare + w.name; await fetch(T + "/where", { method: "POST", body: JSON.stringify(w) }); } }
    }
    const b = new Uint8Array(6 * 1048576); for (let i = 0; i < b.length; i += 65536) crypto.getRandomValues(b.subarray(i, i + 65536));
    const nine = new Uint8Array(9 * 1048576); for (let i = 0; i < nine.length; i += 65536) crypto.getRandomValues(nine.subarray(i, i + 65536));
    add("Held.bin", nine); await until("it waits", () => /Waiting/.test(card("Held.bin"))); await click("Transfers"); await click("Pause Held.bin"); await click("Resume all"); await sleep(800); history.back(); await sleep(800);
    add("Plain.bin", b); await until("the file", () => card("Plain.bin")); await say({ added: true });
    await until("its upload", () => /On this device/.test(card("Plain.bin")), 70); await say({ uploaded: true, logs });
    await click("Transfers"); await say({ held: true }); await until("the go", async () => (await (await fetch(T + "/release")).text()) === "yes"); await click("Resume Held.bin"); await until("all up", () => document.body.textContent.includes("Everything is uploaded")); history.back(); await sleep(800); await say({ resumed: true });
    add("Film.mp4", await (await fetch(T + "/film.mp4")).arrayBuffer()); await until("the film's upload", () => /On this device/.test(card("Film.mp4")), 80);
    file("Film.mp4").querySelector("[aria-label=More]").click(); await sleep(500); [...document.querySelectorAll("[role=menuitem]")].find((x) => x.textContent === "Remove from this device").click(); await until("only online", () => /Online only/.test(card("Film.mp4")));
    const had = Number(await (await fetch(T + "/served")).text()), t = Date.now();
    file("Film.mp4").focus(); file("Film.mp4").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    let asked = false; await until("the film", () => { const v = $(".player video"); if (v && v.paused && Date.now() - t > 8000 && !asked) { asked = true; button("Play")?.click(); logs.push("needed a tap"); } return v?.currentTime > 0.5; }, 50);
    const v = $(".player video"); await say({ plays: (Date.now() - t) / 1000, src: v.src, served: Number(await (await fetch(T + "/served")).text()) - had, logs });
    const r = $(".seek"); r.value = 800; r.dispatchEvent(new Event("input")); await until("the later place", () => $(".player video").currentTime > 48.5, 30); await say({ moved: true });
  } catch (e) { await say({ error: e.message, logs, starts, steps, asked: performance.getEntriesByType("resource").filter((r) => /api\/key|login|account/.test(r.name)).map((r) => `${r.name.split("/").slice(-2).join("/")} ${r.responseStatus} ${Math.round(r.startTime)}`), video: $(".player video")?.src }); }
})();
