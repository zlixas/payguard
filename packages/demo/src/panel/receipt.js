// Receipts: one model per receipt, drawn twice from the same lines (HTML card and PNG canvas), so the
// picture you download always says what the card says. Money comes from the chain (ChannelClosed);
// the agent's own report is only used to check it.
"use strict";

(function () {
  const MB = 1e6;
  const t8 = (base) => (Number(base) / 1e6).toFixed(6) + " tUSD8";
  const mb = (bytes) => (Number(bytes) / MB).toFixed(2) + " MB";
  const short = (h) => (h ? h.slice(0, 8) + "…" + h.slice(-6) : "–");
  const time = (s) => (s ? new Date(s * 1000).toLocaleTimeString([], { hour12: false }) : "–");
  const day = (s) => (s ? new Date(s * 1000).toLocaleDateString() : "");
  const dur = (a, b) => {
    if (!a || !b) return "–";
    const d = Math.max(0, b - a);
    return Math.floor(d / 60) + "m " + String(d % 60).padStart(2, "0") + "s";
  };
  const txUrl = (snap, h) => (snap.explorer && h ? snap.explorer + "/tx/" + h : null);
  const PLAIN = {
    bad_signature: "Forged payment rejected",
    debt_unpaid: "Reconnect refused: unpaid debt",
    channel_bound_to_other_key: "Second device key rejected",
    key_bound_elsewhere: "Device key already in use",
    wrong_channel: "Payment for another channel rejected",
    receipt_not_monotonic: "Old payment replayed: rejected",
    receipt_exceeds_deposit: "Payment above the deposit rejected",
    unknown_channel: "Channel is closed",
    stale_session: "Old handshake replayed: rejected",
  };
  const ATTACK = {
    forged: "Paid with forged receipts: a stranger's key, an amount changed after signing, a high-s copy of a real signature.",
    nopay: "Paid for 1.5 MB, then kept downloading without paying, then tried to reconnect without paying the debt.",
    twokeys: "Used its channel's session key to bind a second WireGuard key, as a thief with a copied key would.",
  };

  function verify(a) {
    const c = a.chain;
    if (c.paidToProvider === undefined) return { ok: false, problems: ["not closed on chain yet"] };
    const problems = [];
    const budget = BigInt(Math.round(Number(a.budget) * 1e6));
    if (c.deposit !== undefined && BigInt(c.deposit) !== budget) problems.push("deposit on chain differs from the agent's budget");
    if (a.reportedSigned !== undefined && BigInt(a.reportedSigned) !== BigInt(c.paidToProvider)) problems.push("agent reported " + t8(a.reportedSigned) + ", chain paid " + t8(c.paidToProvider));
    if (c.deposit !== undefined && c.refundedToUser !== undefined && BigInt(c.paidToProvider) + BigInt(c.refundedToUser) !== BigInt(c.deposit)) problems.push("paid + refunded ≠ deposit");
    return { ok: problems.length === 0, problems };
  }

  function refusalLines(a) {
    const counts = new Map();
    for (const r of a.refused) counts.set(r.code, (counts.get(r.code) || 0) + 1);
    return [...counts].map(([code, n]) => (PLAIN[code] || code) + (n > 1 ? " ×" + n : "") + " (" + code + ")");
  }

  // ---------------------------------------------------------------- models

  function honest(a, snap) {
    const c = a.chain;
    const v = verify(a);
    const price = Number(snap.node.pricePerMB) || 10000;
    const paid = c.paidToProvider ?? a.paid;
    const reason = a.closeReason || (a.stopRequested ? "stopped by owner" : "goodbye");
    const lines = [
      { t: "row", k: "Receipt no.", v: "#" + String(a.channelId || "?").padStart(4, "0") },
      { t: "row", k: "Agent", v: a.name + " (" + a.id + ")" },
      { t: "row", k: "Node", v: short(snap.provider.address) },
      { t: "row", k: "Date", v: day(c.openedAt) },
      { t: "row", k: "Opened", v: time(c.openedAt) },
      { t: "row", k: "Closed", v: time(c.closedAt) },
      { t: "row", k: "Duration", v: dur(c.openedAt, c.closedAt) },
      { t: "rule" },
      { t: "row", k: "Data used (client)", v: mb(a.usedBytes) },
      { t: "row", k: "Data billed (node)", v: mb(a.nodeBilledBytes) },
      { t: "row", k: "Data paid for (incl. prepaid)", v: ((Number(paid) / price)).toFixed(2) + " MB" },
      { t: "row", k: "Price", v: (price / 1e6).toFixed(4) + " tUSD8/MB" },
      { t: "row", k: "Signed receipts", v: a.receipts + " (off-chain)" },
      { t: "rule" },
      { t: "row", k: "Deposit", v: c.deposit ? t8(c.deposit) : "–" },
      { t: "row", k: "Paid to node", v: t8(paid) },
      { t: "row", k: "Refunded", v: c.refundedToUser ? t8(c.refundedToUser) : "–" },
      { t: "rule" },
      { t: "row", k: "Open tx", v: short(a.openTx), href: txUrl(snap, a.openTx) },
      { t: "row", k: "Close tx", v: short(a.closeTx), href: txUrl(snap, a.closeTx) },
      { t: "row", k: "Gas on chain", v: c.openGas && c.closeGas ? (Number(c.openGas) + Number(c.closeGas)).toLocaleString() : "–" },
      { t: "strong", v: a.receipts.toLocaleString() + " payments → 2 transactions" },
      { t: "row", k: "Closed because", v: reason },
    ];
    for (const p of v.ok ? [] : v.problems) lines.push({ t: "warn", v: "⚠ " + p });
    return {
      variant: "paid",
      title: "PAYGUARD",
      subtitle: "Bandwidth receipt",
      lines,
      stamp: v.ok ? { text: "✓ VERIFIED ON-CHAIN", kind: "ok" } : { text: "⚠ NOT VERIFIED", kind: "warn" },
      qr: qrPayload(snap, a.closeTx, "PayGuard channel #" + a.channelId + " close tx " + a.closeTx),
      qrLabel: snap.explorer ? "close tx on the explorer" : "close tx (local chain)",
    };
  }

  function attacker(a, snap) {
    const c = a.chain;
    const price = Number(snap.node.pricePerMB) || 10000;
    const paid = BigInt(c.paidToProvider ?? a.paid ?? "0");
    const paidBytes = (paid * BigInt(MB)) / BigInt(price);
    const used = BigInt(a.usedBytes || "0");
    const unpaid = used > paidBytes ? used - paidBytes : 0n;
    const bound = BigInt(snap.node.creditBytes || "1000000") + BigInt(snap.node.peerRateBytesPerSec || "1250000") * BigInt(2 * (snap.node.meterIntervalSec || 1));
    const outcome = a.status === "CUT OFF" ? "Cut off after " + mb(used) : "Refused; then used the channel honestly";
    const lines = [
      { t: "row", k: "Agent", v: a.name + " (" + a.id + ")" },
      { t: "row", k: "Channel", v: a.channelId ? "#" + a.channelId : "–" },
      { t: "row", k: "Node", v: short(snap.provider.address) },
      { t: "rule" },
      { t: "text", v: "Attempted: " + (ATTACK[a.role] || a.role) },
      { t: "rule" },
      ...refusalLines(a).map((v) => ({ t: "text", v: "✗ " + v })),
      { t: "row", k: "Outcome", v: outcome },
      { t: "rule" },
      { t: "row", k: "Data used", v: mb(used) },
      { t: "row", k: "Paid (valid receipts)", v: t8(paid) },
      { t: "row", k: "Provider's loss", v: mb(unpaid) + " = " + t8((unpaid * BigInt(price) + 999999n) / 1000000n) },
      { t: "text", v: "Loss is bounded: at most " + mb(bound) + " (1 MB credit + 2 s at the peer rate)." },
      { t: "rule" },
      { t: "row", k: "Open tx", v: short(a.openTx), href: txUrl(snap, a.openTx) },
      a.closeTx
        ? { t: "row", k: "Close tx", v: short(a.closeTx), href: txUrl(snap, a.closeTx) }
        : { t: "text", v: paid === 0n ? "No valid receipt: the node collects nothing; the deposit is refundable to the attacker after expiry." : "The node will close with the last valid receipt before expiry." },
    ];
    for (const m of a.alerts) lines.push({ t: "warn", v: "⚠ " + m });
    const blocked = a.alerts.length === 0 && (a.refused.length > 0 || a.status === "CUT OFF") && unpaid <= bound;
    return {
      variant: "rejected",
      title: "PAYGUARD",
      subtitle: "Rejected: attack report",
      lines,
      stamp: blocked ? { text: "⛔ ATTACK BLOCKED", kind: "bad" } : { text: "⚠ CHECK", kind: "warn" },
      qr: qrPayload(snap, a.closeTx || a.openTx, "PayGuard channel #" + a.channelId + " tx " + (a.closeTx || a.openTx)),
      qrLabel: a.closeTx ? "close tx" : "open tx",
    };
  }

  function session(snap) {
    const agents = snap.agents;
    const honestOnes = agents.filter((a) => a.role === "honest");
    const attackers = agents.filter((a) => a.role !== "honest");
    const sum = (f) => agents.reduce((s, a) => s + BigInt(f(a) || 0), 0n);
    const paid = sum((a) => a.chain.paidToProvider);
    const refunded = sum((a) => a.chain.refundedToUser);
    const data = sum((a) => a.usedBytes);
    const receipts = snap.totals.receipts;
    const gas = BigInt(snap.totals.gasUsed || 0);
    const perTransfer = BigInt(snap.totals.transferGas || 0);
    const naive = perTransfer * BigInt(receipts);
    const blocked = attackers.filter((a) => a.alerts.length === 0 && (a.refused.length > 0 || a.status === "CUT OFF")).length;
    const verified = honestOnes.filter((a) => verify(a).ok).length;
    const started = Math.round(snap.startedAt / 1000);
    const lines = [
      { t: "row", k: "Session", v: day(started) + " " + time(started) },
      { t: "row", k: "Mode", v: snap.mode === "testnet" ? "QDay Aevum Testnet" : "offline (anvil)" },
      { t: "row", k: "Agents", v: agents.length + " (" + honestOnes.length + " honest, " + attackers.length + " attackers)" },
      { t: "rule" },
      { t: "row", k: "Data carried", v: mb(data) },
      { t: "row", k: "Off-chain payments", v: receipts.toLocaleString() },
      { t: "row", k: "On-chain transactions", v: String(snap.totals.onChainTxs) },
      { t: "row", k: "Paid to node", v: t8(paid) },
      { t: "row", k: "Refunded to agents", v: t8(refunded) },
      { t: "rule" },
      { t: "row", k: "Gas used", v: Number(gas).toLocaleString() },
      { t: "row", k: "Gas if each payment were a transfer", v: Number(naive).toLocaleString() + (snap.totals.transferGasMeasured ? "" : " (est.)") },
      { t: "strong", v: naive > 0n ? "≈" + Math.round(Number(naive) / Math.max(1, Number(gas))) + "× less gas" : "" },
      { t: "rule" },
      { t: "row", k: "Honest receipts verified", v: verified + " / " + honestOnes.length },
      { t: "row", k: "Attacks blocked", v: blocked + " / " + attackers.length },
    ];
    return {
      variant: "paid",
      title: "PAYGUARD",
      subtitle: "Session receipt",
      lines,
      stamp: verified === honestOnes.length && blocked === attackers.length ? { text: "✓ VERIFIED ON-CHAIN", kind: "ok" } : { text: "⚠ INCOMPLETE", kind: "warn" },
      qr: snap.explorer ? snap.explorer + "/address/" + snap.provider.address : "PayGuard session: node " + snap.provider.address,
      qrLabel: snap.explorer ? "the node on the explorer" : "node address",
    };
  }

  function qrPayload(snap, hash, fallback) {
    return hash ? txUrl(snap, hash) || fallback : null;
  }

  function qrMatrix(text) {
    if (!text || typeof qrcode !== "function") return null;
    const q = qrcode(0, "M");
    q.addData(text);
    q.make();
    const n = q.getModuleCount();
    const m = [];
    for (let r = 0; r < n; r++) {
      const row = [];
      for (let c = 0; c < n; c++) row.push(q.isDark(r, c));
      m.push(row);
    }
    return m;
  }

  // ---------------------------------------------------------------- HTML

  function el(tag, props, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (k === "class") e.className = v;
      else e.setAttribute(k, v);
    }
    for (const k of kids) if (k != null) e.append(k instanceof Node ? k : document.createTextNode(String(k)));
    return e;
  }

  function toHtml(model) {
    const card = el("article", { class: "receipt" + (model.variant === "rejected" ? " rejected" : "") });
    card.append(el("h3", {}, model.title), el("p", { class: "sub" }, model.subtitle));
    for (const l of model.lines) {
      if (l.t === "rule") card.append(el("div", { class: "rule" }));
      else if (l.t === "row") {
        const value = l.href ? el("a", { href: l.href, target: "_blank", rel: "noopener" }, l.v + " ↗") : el("span", {}, l.v);
        card.append(el("div", { class: "row" }, el("span", {}, l.k), value));
      } else if (l.t === "strong") card.append(el("div", { class: "strong" }, l.v));
      else if (l.t === "warn") card.append(el("div", { class: "warn" }, l.v));
      else card.append(el("div", { class: "text" }, l.v));
    }
    card.append(el("span", { class: "stamp " + model.stamp.kind }, model.stamp.text));
    const m = qrMatrix(model.qr);
    if (m) {
      const n = m.length;
      const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      svg.setAttribute("viewBox", "-2 -2 " + (n + 4) + " " + (n + 4));
      svg.setAttribute("shape-rendering", "crispEdges");
      const bg = document.createElementNS(svg.namespaceURI, "rect");
      for (const [k, v] of Object.entries({ x: -2, y: -2, width: n + 4, height: n + 4, fill: "#fff" })) bg.setAttribute(k, v);
      svg.append(bg);
      let d = "";
      m.forEach((row, r) => row.forEach((dark, c) => { if (dark) d += "M" + c + " " + r + "h1v1h-1z"; }));
      const path = document.createElementNS(svg.namespaceURI, "path");
      path.setAttribute("d", d);
      path.setAttribute("fill", "#000");
      svg.append(path);
      card.append(el("div", { class: "qr" }, svg, model.qrLabel));
    }
    return card;
  }

  // ---------------------------------------------------------------- PNG (canvas, same lines)

  function toPng(model) {
    const W = 460, pad = 24, lh = 20, scale = 2;
    const items = model.lines;
    const qr = qrMatrix(model.qr);
    const height = 90 + items.reduce((h, l) => h + (l.t === "rule" ? 14 : l.t === "text" || l.t === "warn" ? lh * Math.ceil(l.v.length / 46) : lh), 0) + 70 + (qr ? 170 : 0) + 30;
    const cv = document.createElement("canvas");
    cv.width = W * scale;
    cv.height = height * scale;
    const g = cv.getContext("2d");
    g.scale(scale, scale);
    const paper = model.variant === "rejected" ? "#fff1ef" : "#fffdf6";
    g.fillStyle = "#ffffff";
    g.fillRect(0, 0, W, height);
    // paper with torn edges
    g.fillStyle = paper;
    g.beginPath();
    g.moveTo(0, 8);
    for (let x = 0; x <= W; x += 9) g.lineTo(x, x % 18 === 0 ? 0 : 8);
    g.lineTo(W, height - 8);
    for (let x = W; x >= 0; x -= 9) g.lineTo(x, x % 18 === 0 ? height : height - 8);
    g.closePath();
    g.fill();
    g.fillStyle = "#2a2721";
    g.textBaseline = "top";
    let y = 26;
    g.textAlign = "center";
    g.font = "bold 20px Menlo, Consolas, monospace";
    g.fillText(model.title, W / 2, y);
    y += 28;
    g.font = "11px Menlo, Consolas, monospace";
    g.fillText(model.subtitle.toUpperCase(), W / 2, y);
    y += 26;
    g.font = "13px Menlo, Consolas, monospace";
    const wrap = (text, x, width) => {
      const words = text.split(" ");
      let line = "";
      for (const w of words) {
        if (g.measureText(line + w).width > width && line) {
          g.fillText(line.trim(), x, y);
          y += lh;
          line = "";
        }
        line += w + " ";
      }
      g.fillText(line.trim(), x, y);
      y += lh;
    };
    for (const l of items) {
      if (l.t === "rule") {
        g.strokeStyle = "#b9b2a3";
        g.setLineDash([4, 3]);
        g.beginPath();
        g.moveTo(pad, y + 6);
        g.lineTo(W - pad, y + 6);
        g.stroke();
        g.setLineDash([]);
        y += 14;
      } else if (l.t === "row") {
        g.textAlign = "left";
        g.fillStyle = "#6b655a";
        g.fillText(l.k, pad, y);
        g.textAlign = "right";
        g.fillStyle = "#2a2721";
        g.fillText(l.v, W - pad, y);
        y += lh;
      } else if (l.t === "strong") {
        g.textAlign = "center";
        g.font = "bold 13px Menlo, Consolas, monospace";
        g.fillText(l.v, W / 2, y);
        g.font = "13px Menlo, Consolas, monospace";
        y += lh;
      } else {
        g.textAlign = "left";
        g.fillStyle = l.t === "warn" ? "#b42318" : "#2a2721";
        wrap(l.v, pad, W - 2 * pad);
        g.fillStyle = "#2a2721";
      }
    }
    // stamp
    y += 16;
    const color = { ok: "#18794e", bad: "#b42318", warn: "#8a5a00" }[model.stamp.kind];
    g.save();
    g.translate(W / 2, y + 16);
    g.rotate(-0.1);
    g.font = "bold 15px Menlo, Consolas, monospace";
    const sw = g.measureText(model.stamp.text).width + 28;
    g.strokeStyle = color;
    g.lineWidth = 3;
    g.strokeRect(-sw / 2, -16, sw, 32);
    g.lineWidth = 1;
    g.strokeRect(-sw / 2 + 4, -12, sw - 8, 24);
    g.fillStyle = color;
    g.textAlign = "center";
    g.textBaseline = "middle";
    g.fillText(model.stamp.text, 0, 1);
    g.restore();
    g.textBaseline = "top";
    y += 50;
    if (qr) {
      const n = qr.length, cell = Math.floor(140 / (n + 4)), size = cell * (n + 4), x0 = (W - size) / 2;
      g.fillStyle = "#fff";
      g.fillRect(x0, y, size, size);
      g.fillStyle = "#000";
      qr.forEach((row, r) => row.forEach((dark, c) => { if (dark) g.fillRect(x0 + (c + 2) * cell, y + (r + 2) * cell, cell, cell); }));
      y += size + 6;
      g.fillStyle = "#6b655a";
      g.textAlign = "center";
      g.font = "11px Menlo, Consolas, monospace";
      g.fillText(model.qrLabel, W / 2, y);
    }
    return cv;
  }

  function download(model, name) {
    toPng(model).toBlob((blob) => {
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = name + ".png";
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    }, "image/png");
  }

  window.PGReceipt = { honest, attacker, session, toHtml, toPng, download, verify, PLAIN };
})();
