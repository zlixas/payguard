// The live panel: one snapshot per second over SSE, redrawn from scratch.
"use strict";

(function () {
  const $ = (id) => document.getElementById(id);
  const R = window.PGReceipt;
  const mb = (b) => (Number(b) / 1e6).toFixed(2) + " MB";
  const t8 = (base) => (Number(base) / 1e6).toFixed(4);
  const short = (h) => (h ? h.slice(0, 6) + "…" + h.slice(-4) : "");
  let snap = null;
  let openReceipt = null; // { id } or { id: "session" }
  const wanted = new URLSearchParams(location.search).get("receipt");
  /** Set only by the static replay build (replay/replay.js); the live panel never defines it. */
  const REPLAY = window.PG_REPLAY;

  function el(tag, props, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (k === "class") e.className = v;
      else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
      else e.setAttribute(k, v);
    }
    for (const k of kids) if (k != null) e.append(k instanceof Node ? k : document.createTextNode(String(k)));
    return e;
  }

  // Status: icon + words, never colour alone.
  const STATUS = {
    waiting: ["…", "Waiting", "c-idle"],
    opening: ["⏳", "Opening channel", "c-info"],
    open: ["⏳", "Connecting", "c-info"],
    active: ["▶", "Browsing", "c-info"],
    stopping: ["⏹", "Stopping", "c-warn"],
    "budget used": ["⏸", "Budget used", "c-warn"],
    leaving: ["↩", "Closing channel", "c-warn"],
    settled: ["✓", "Settled on chain", "c-ok"],
    "stopped paying": ["⚠", "Not paying", "c-bad"],
    "CUT OFF": ["⛔", "Cut off", "c-bad"],
    error: ["⚠", "Error", "c-bad"],
  };
  function chip(status) {
    const [icon, text, cls] = STATUS[status] || ["•", status, "c-idle"];
    return el("span", { class: "chip " + cls }, el("span", { "aria-hidden": "true" }, icon), text);
  }

  function txLinks(a) {
    const box = el("div", { class: "links" });
    const add = (label, hash) => {
      if (!hash) return;
      const text = label + " " + short(hash);
      box.append(snap.explorer ? el("a", { href: snap.explorer + "/tx/" + hash, target: "_blank", rel: "noopener", title: hash }, text + " ↗") : el("span", { title: hash }, text));
    };
    if (a.channelId) {
      // The channel's ChannelOpened event is in its open transaction's logs.
      box.append(snap.explorer && a.openTx ? el("a", { href: snap.explorer + "/tx/" + a.openTx + "?tab=logs", target: "_blank", rel: "noopener", title: "channel #" + a.channelId + ": ChannelOpened event" }, "#" + a.channelId) : el("span", {}, "#" + a.channelId));
    }
    add("open", a.openTx);
    add("close", a.closeTx);
    return box;
  }

  function metrics(a) {
    return el(
      "div",
      { class: "metrics" },
      el("div", {}, el("span", {}, "Used"), el("b", {}, mb(a.usedBytes))),
      el("div", {}, el("span", {}, "Node billed"), el("b", {}, mb(a.nodeBilledBytes))),
      el("div", {}, el("span", {}, "Receipts"), el("b", {}, a.receipts.toLocaleString())),
    );
  }

  function progress(a) {
    const paid = Number(a.chain.paidToProvider ?? a.paid);
    const budget = Number(a.budget) * 1e6;
    return el(
      "div",
      {},
      el("div", { class: "note" }, "Paid " + t8(paid) + " of " + a.budget + " tUSD8"),
      el("div", { class: "bar", role: "progressbar", "aria-valuemin": "0", "aria-valuemax": String(budget), "aria-valuenow": String(paid) }, el("i", { style: "width:" + Math.min(100, (paid / budget) * 100) + "%" })),
    );
  }

  function honestCard(a) {
    const card = el("article", { class: "card" });
    card.append(el("div", { class: "head" }, el("div", { class: "who" }, el("b", {}, a.name), el("small", {}, a.id + " · honest researcher")), chip(a.status)));
    card.append(progress(a), metrics(a), txLinks(a));
    if (a.note && a.status !== "settled") card.append(el("div", { class: "note" }, a.note));
    for (const m of a.alerts) card.append(el("div", {}, el("span", { class: "alert" }, m)));
    const actions = el("div", { class: "actions" });
    const live = ["active", "open", "opening"].includes(a.status) && !a.stopRequested;
    if (live && REPLAY) {
      actions.append(el("button", { class: "danger", "aria-disabled": "true", style: "opacity:.5;cursor:not-allowed", title: REPLAY.stopTooltip, onclick: () => REPLAY.notice(REPLAY.stopTooltip) }, "⏹ STOP"));
    } else if (live) {
      actions.append(el("button", { class: "danger", onclick: () => stop(a.id), title: "Say goodbye now: the node closes the channel and refunds the rest" }, "⏹ STOP"));
    } else if (a.stopRequested && a.status !== "settled") {
      actions.append(el("span", { class: "note" }, "Stop requested: closing and refunding…"));
    }
    if (a.chain.paidToProvider !== undefined) actions.append(el("button", { onclick: () => show(a.id) }, "🧾 Receipt"));
    card.append(actions);
    return card;
  }

  function attackerCard(a) {
    const card = el("article", { class: "card attacker" });
    const role = { forged: "attacker · forged receipts", nopay: "attacker · stops paying", twokeys: "attacker · second device key" }[a.role];
    card.append(el("div", { class: "head" }, el("div", { class: "who" }, el("b", {}, a.name), el("small", {}, a.id + " · " + role)), chip(a.status)));
    card.append(metrics(a));
    const counts = new Map();
    for (const r of a.refused) counts.set(r.code, (counts.get(r.code) || 0) + 1);
    if (counts.size) {
      card.append(el("ul", { class: "refusals" }, ...[...counts].map(([code, n]) => el("li", {}, "✗ " + (R.PLAIN[code] || code) + (n > 1 ? " ×" + n : "") + " ", el("code", {}, code)))));
    } else {
      card.append(el("div", { class: "desc" }, "Waiting for the attack…"));
    }
    if (a.status === "CUT OFF") card.append(el("div", { class: "desc" }, "Cut off by the node: it stopped carrying traffic it was not paid for."));
    for (const m of a.alerts) card.append(el("div", {}, el("span", { class: "alert" }, m)));
    card.append(txLinks(a));
    const done = a.status === "CUT OFF" || a.status === "settled";
    if (done) card.append(el("div", { class: "actions" }, el("button", { class: "danger", onclick: () => show(a.id) }, "🧾 Rejected receipt")));
    return card;
  }

  async function stop(id) {
    const res = await fetch("/api/stop/" + id, { method: "POST", headers: { "x-payguard": "stop" } });
    if (!res.ok) alert("Could not stop " + id);
  }

  // ---------------------------------------------------------------- chart (plain SVG)

  function chart(series) {
    const svg = $("chart");
    // Drawn at the element's real width, so text is never stretched.
    const W = Math.max(320, Math.round(svg.getBoundingClientRect().width) || 800), H = 170, pl = 64, pr = 64, pt = 12, pb = 22;
    svg.setAttribute("viewBox", "0 0 " + W + " " + H);
    svg.replaceChildren();
    const ns = svg.namespaceURI;
    const add = (tag, attrs, text) => {
      const n = document.createElementNS(ns, tag);
      for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
      if (text) n.textContent = text;
      svg.append(n);
      return n;
    };
    if (series.length < 2) {
      add("text", { x: W / 2, y: H / 2, "text-anchor": "middle", fill: "currentColor", opacity: ".5", "font-size": "14" }, "waiting for traffic…");
      return;
    }
    const tMax = series[series.length - 1].t || 1;
    const mbMax = Math.max(1, ...series.map((p) => p.mb));
    const pMax = Math.max(0.001, ...series.map((p) => p.paid));
    const x = (t) => pl + (t / tMax) * (W - pl - pr);
    const yMb = (v) => H - pb - (v / mbMax) * (H - pt - pb);
    const yP = (v) => H - pb - (v / pMax) * (H - pt - pb);
    for (let i = 0; i <= 4; i++) add("line", { x1: pl, x2: W - pr, y1: pt + (i * (H - pt - pb)) / 4, y2: pt + (i * (H - pt - pb)) / 4, stroke: "currentColor", opacity: ".08" });
    const area = "M" + x(0) + "," + yMb(0) + series.map((p) => "L" + x(p.t) + "," + yMb(p.mb)).join("") + "L" + x(tMax) + "," + yMb(0) + "Z";
    add("path", { d: area, fill: "var(--accent)", opacity: ".15" });
    add("polyline", { points: series.map((p) => x(p.t) + "," + yMb(p.mb)).join(" "), fill: "none", stroke: "var(--accent)", "stroke-width": "2.5", "vector-effect": "non-scaling-stroke" });
    add("polyline", { points: series.map((p) => x(p.t) + "," + yP(p.paid)).join(" "), fill: "none", stroke: "var(--ok)", "stroke-width": "2.5", "stroke-dasharray": "6 4", "vector-effect": "non-scaling-stroke" });
    const label = (xx, yy, text, anchor) => add("text", { x: xx, y: yy, "text-anchor": anchor, fill: "currentColor", opacity: ".6", "font-size": "12" }, text);
    label(pl - 6, pt + 10, mbMax.toFixed(1) + " MB", "end");
    label(pl - 6, H - pb, "0", "end");
    label(W - pr + 6, pt + 10, pMax.toFixed(3), "start");
    label(W - pr + 6, pt + 24, "tUSD8", "start");
    label(pl, H - 4, "0 s", "start");
    label(W - pr, H - 4, tMax + " s", "end");
  }

  // ---------------------------------------------------------------- receipts

  function modelFor(id) {
    if (id === "session") return R.session(snap);
    const a = snap.agents.find((x) => x.id === id);
    if (!a) return null;
    return a.role === "honest" ? R.honest(a, snap) : R.attacker(a, snap);
  }

  function show(id) {
    const model = modelFor(id);
    if (!model) return;
    openReceipt = id;
    const host = $("receipt-host");
    host.replaceChildren(R.toHtml(model));
    $("overlay").hidden = false;
    $("r-png").onclick = () => R.download(modelFor(id), "payguard-receipt-" + id);
    $("r-close").focus();
  }
  function hide() {
    $("overlay").hidden = true;
    openReceipt = null;
  }
  $("r-close").onclick = hide;
  $("r-print").onclick = () => window.print();
  $("overlay").addEventListener("click", (e) => e.target === $("overlay") && hide());
  document.addEventListener("keydown", (e) => e.key === "Escape" && hide());
  $("session-btn").onclick = () => show("session");

  // ---------------------------------------------------------------- render

  function render(s) {
    snap = s;
    $("mode").textContent = s.modeLabel ? s.modeLabel : s.mode === "testnet" ? "QDay Aevum Testnet · real transactions" : s.mode === "offline" ? "offline · anvil + mock tUSD8" : "starting…";
    $("h-receipts").textContent = s.totals.receipts.toLocaleString();
    $("h-txs").textContent = s.totals.onChainTxs.toLocaleString();
    const saving = $("h-saving");
    saving.replaceChildren();
    if (s.totals.onChainTxs > 0) {
      const ratio = (s.totals.receipts + s.totals.onChainTxs) / s.totals.onChainTxs;
      saving.append(el("span", { class: "badge" }, ratio.toFixed(1) + "× fewer transactions"));
      const naive = Number(s.totals.transferGas) * s.totals.receipts;
      const gas = Number(s.totals.gasUsed);
      // Shown once there is a saving: right after the opens, the channels' gas is not yet paid back.
      const less = naive > 0 && gas > 0 ? Math.round(100 - (gas / naive) * 100) : 0;
      if (less > 0) saving.append(el("span", { class: "badge" }, less + "% less gas than one transfer per payment" + (s.totals.transferGasMeasured ? "" : " (est.)")));
    }
    $("s-earned").textContent = t8(s.provider.earned) + " tUSD8";
    $("s-data").textContent = mb(s.agents.reduce((n, a) => n + Number(a.usedBytes), 0));
    $("s-channels").textContent = s.provider.openChannels + " / " + s.provider.closedChannels;
    const attackers = s.agents.filter((a) => a.role !== "honest");
    $("s-blocked").textContent = attackers.filter((a) => a.alerts.length === 0 && (a.refused.length || a.status === "CUT OFF")).length + " / " + attackers.length;
    $("session-btn").hidden = !s.sessionDone;
    $("honest").replaceChildren(...s.agents.filter((a) => a.role === "honest").map(honestCard));
    $("attackers").replaceChildren(...attackers.map(attackerCard));
    chart(s.series);
    // ?png=<id>: show the canvas the "Download PNG" button saves, to check it looks like the card.
    const png = new URLSearchParams(location.search).get("png");
    if (png && !openReceipt && modelFor(png) && (png !== "session" || s.sessionDone)) {
      openReceipt = png;
      const img = R.toPng(modelFor(png));
      img.style.width = "460px";
      $("receipt-host").replaceChildren(img);
      $("overlay").hidden = false;
    }
    if (wanted && !openReceipt) {
      const ready = wanted === "session" ? s.sessionDone : s.agents.some((a) => a.id === wanted && (a.chain.paidToProvider !== undefined || a.status === "CUT OFF"));
      if (ready) show(wanted);
    }
  }

  if (REPLAY) {
    REPLAY.attach(render);
  } else if (new URLSearchParams(location.search).has("static")) {
    // ?static=1: one snapshot and no live stream (printing, screenshots).
    fetch("/api/snapshot").then((r) => r.json()).then(render);
  } else {
    const es = new EventSource("/events");
    es.onmessage = (m) => render(JSON.parse(m.data));
    es.onerror = () => ($("mode").textContent = "panel connection lost; retrying…");
  }
})();
