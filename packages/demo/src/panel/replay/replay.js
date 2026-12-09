// Replay of a recorded run for the static build (no daemon, no Docker, no wallet). It turns the
// recorded timeline (run-2.json) into the same snapshots the live panel streams, and hands each one
// to app.js's render(). Nothing here talks to a node or a chain; links go to the explorer.
"use strict";

(function () {
  const $ = (id) => document.getElementById(id);
  const SPEEDS = [1, 4, 10];
  /** Seconds of the live session played as-is; after it, the replay skips to the node's late close. */
  const SESSION_END = 126;
  const TAIL = 8;
  const TZ = "Europe/Istanbul";
  let data = null;
  let render = null;
  let c = 0; // replay position on the compressed timeline
  let speed = 4;
  let playing = true;
  let last = 0;

  const clock = (sec) => new Date(sec * 1000).toLocaleTimeString("en-GB", { timeZone: TZ, hour12: false });

  // Compressed timeline: 0..SESSION_END is real time, then the idle gap is skipped to just before
  // the last event (the node closing Trudy's channel), which plays for TAIL seconds.
  function lastT() {
    return data.events[data.events.length - 1].t;
  }
  function realT(pos) {
    return pos <= SESSION_END ? pos : lastT() - TAIL / 2 + (pos - SESSION_END);
  }
  function end() {
    return SESSION_END + TAIL;
  }

  // ------------------------------------------------------------ the panel's own report rules
  // A copy of applyReport() in ../state.ts, without the clock: the replay must not depend on when it runs.
  function apply(row, e) {
    const terminal = row.status === "CUT OFF" || row.status === "settled";
    if (typeof e.receipts === "number") row.receipts = Math.max(row.receipts, e.receipts);
    switch (e.type) {
      case "opening":
        row.status = "opening";
        row.address = e.user;
        break;
      case "opened":
        row.status = "open";
        row.channelId = e.channelId ?? row.channelId;
        row.openTx = e.openTx ?? row.openTx;
        row.address = e.user ?? row.address;
        break;
      case "tunnel":
      case "ready":
        if (!terminal) row.status = "active";
        break;
      case "status":
        row.usedBytes = e.usedBytes ?? row.usedBytes;
        row.nodeBilledBytes = e.nodeBilledBytes ?? row.nodeBilledBytes;
        row.paid = e.paid ?? row.paid;
        if (row.status === "open") row.status = "active";
        break;
      case "refused":
        row.refused.push({ code: e.code ?? "?", attempt: e.attempt ?? "" });
        break;
      case "stop_requested":
        row.stopRequested = true;
        if (!terminal) row.status = "stopping";
        break;
      case "stopped_paying":
        if (!terminal) row.status = "stopped paying";
        row.paid = e.signed ?? row.paid;
        row.reportedSigned = e.signed ?? row.reportedSigned;
        if (e.usedBytes) row.usedBytes = e.usedBytes;
        break;
      case "cut_off":
        row.status = "CUT OFF";
        row.closeReason = "cut off";
        row.usedBytes = e.usedBytes ?? row.usedBytes;
        row.paid = e.paid ?? row.paid;
        row.reportedSigned = e.paid ?? row.reportedSigned;
        row.note = e.note;
        break;
      case "budget_used":
        row.status = "budget used";
        row.closeReason = "budget used";
        row.paid = e.signed ?? row.paid;
        row.note = "budget used: payguard sent SIGTERM to the agent";
        break;
      case "stopped":
        if (!terminal && row.status !== "budget used") row.status = "leaving";
        row.usedBytes = e.usedBytes ?? row.usedBytes;
        row.nodeBilledBytes = e.nodeBilledBytes ?? row.nodeBilledBytes;
        row.paid = e.signed ?? row.paid;
        row.reportedSigned = e.signed ?? row.reportedSigned;
        row.closeReason ??= row.stopRequested ? "stopped by owner" : row.status === "budget used" ? "budget used" : "goodbye";
        break;
      case "settled":
        row.status = row.status === "CUT OFF" ? "CUT OFF" : "settled";
        row.closeTx = e.closeTx ?? row.closeTx;
        break;
    }
  }

  // ------------------------------------------------------------ one snapshot at real time t

  function snapshotAt(t) {
    const rows = data.agents.map((a) => ({
      id: a.id, name: a.name, role: a.role, budget: a.budget, status: "waiting",
      usedBytes: "0", nodeBilledBytes: "0", paid: "0", receipts: 0, stopRequested: false,
      refused: [], alerts: [], chain: {}, updatedAt: 0,
    }));
    const byId = new Map(rows.map((r) => [r.id, r]));
    const facts = new Map(data.agents.map((a) => [a.id, a.chain]));
    for (const e of data.events) {
      if (e.t > t) break;
      const row = byId.get(e.id);
      apply(row, e);
      const f = facts.get(e.id);
      // What the panel's chain watcher would know at this moment: the open, then the close.
      if (e.type === "opened") row.chain = { deposit: f.deposit, openedAt: f.openedAt, openGas: f.openGas };
      if (e.type === "settled") row.chain = { ...f, state: "closed" };
    }
    // An agent's final close reason is the one recorded for the run (e.g. Trudy: "cut off").
    for (const a of data.agents) if (byId.get(a.id).chain.state === "closed" && a.closeReason) byId.get(a.id).closeReason = a.closeReason;
    const opened = rows.filter((r) => r.openTx);
    const closed = rows.filter((r) => r.chain.state === "closed");
    const gas = opened.reduce((n, r) => n + BigInt(r.chain.openGas || 0), 0n) + closed.reduce((n, r) => n + BigInt(r.chain.closeGas || 0), 0n);
    const earned = closed.reduce((n, r) => n + BigInt(r.chain.paidToProvider || 0), 0n);
    const series = data.series.filter((p) => p.t <= t);
    if (series.length && t > series[series.length - 1].t) series.push({ ...series[series.length - 1], t: Math.floor(t) });
    const honest = rows.filter((r) => r.role === "honest");
    const attackers = rows.filter((r) => r.role !== "honest");
    return {
      mode: "testnet",
      modeLabel: "Replay · QDay Aevum Testnet · real transactions",
      explorer: data.about.explorer,
      startedAt: data.startedAt,
      provider: { address: data.provider, earned: earned.toString(), openChannels: opened.length - closed.length, closedChannels: closed.length },
      node: data.node,
      totals: {
        receipts: rows.reduce((n, r) => n + r.receipts, 0),
        onChainTxs: opened.length + closed.length,
        gasUsed: gas.toString(),
        transferGas: data.transferGas,
        transferGasMeasured: true,
      },
      series,
      sessionDone: honest.every((a) => a.status === "settled") && attackers.every((a) => a.status === "CUT OFF" || a.status === "settled"),
      agents: rows,
    };
  }

  // ------------------------------------------------------------ controls

  function draw() {
    const t = realT(c);
    render(snapshotAt(t));
    $("rp-clock").textContent = clock(data.startedAt / 1000 + t) + " TR · +" + fmt(t);
    $("rp-play").textContent = playing ? "❚❚ Pause" : c >= end() ? "↺ Play again" : "▶ Play";
    $("rp-play").setAttribute("aria-pressed", String(playing));
    for (const b of document.querySelectorAll("[data-speed]")) b.setAttribute("aria-pressed", String(Number(b.dataset.speed) === speed));
    $("rp-seek").value = String(c);
    $("rp-skip").hidden = !(c > SESSION_END);
  }
  function fmt(t) {
    const s = Math.floor(t);
    return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
  }
  function tick(now) {
    if (playing) {
      const dt = last ? Math.min(0.5, (now - last) / 1000) : 0;
      c = Math.min(end(), c + dt * speed);
      if (c >= end()) playing = false;
    }
    last = now;
    draw();
    setTimeout(() => requestAnimationFrame(tick), 200);
  }

  function notice(text) {
    const n = $("rp-notice");
    n.textContent = text;
    n.hidden = false;
  }

  function init() {
    $("rp-seek").max = String(end());
    // ?at=<seconds>: open paused at that point of the replay (links to a moment, screenshots).
    const at = Number(new URLSearchParams(location.search).get("at"));
    if (at > 0) {
      c = Math.min(end(), at);
      playing = false;
    }
    $("rp-play").onclick = () => {
      if (c >= end()) c = 0;
      playing = !playing;
      draw();
    };
    $("rp-restart").onclick = () => {
      c = 0;
      playing = true;
      draw();
    };
    for (const b of document.querySelectorAll("[data-speed]")) b.onclick = () => ((speed = Number(b.dataset.speed)), draw());
    $("rp-seek").oninput = (e) => {
      c = Number(e.target.value);
      draw();
    };
    requestAnimationFrame(tick);
  }

  window.PG_REPLAY = {
    attach(fn) {
      render = fn;
      fetch("run-2.json")
        .then((r) => r.json())
        .then((d) => {
          data = d;
          init();
        })
        .catch(() => notice("Could not load the recorded run (run-2.json)."));
    },
    stopTooltip: "replay of a recorded run; STOP was pressed live for Claude at 15:19:06",
    notice,
    speeds: SPEEDS,
  };
})();
