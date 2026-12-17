// The city screen's page. The rules are the ones in state.js (the build's own copy), the layout is skyline.js. Text goes in with textContent
// only. The scene is built once per set of bugs and size; after that only attributes and classes change, so nothing piles up in a long night.
import { durationWords, initialCityState, reduce, replayNow, view } from "/state.js";
import { dawnLevel, farLayer, floorPath, layoutBugs, moonPosition, nightProgress, starField, viewSize } from "/skyline.js";

const BANNER_MS = 12_000;
const RELIGHT_MS = 1800;
const SETTLE_MS = 1500;
const GLYPHS = { dark: "·", red: "▲", green: "✓", amber: "!", grey: "–", black: "" };

let state = initialCityState;
let replay = null;
let arrivedAt = Date.now();
let liveness = { pid: null, alive: null };
const openedAt = Date.now();

let scene = null;
let previousStatus = "idle";
let lastBlackoutMs = 0;
let resumedAtBlackout = null;
let bannerText = "";
let bannerUntil = 0;
let relightTimer = 0;
let seenPrs = new Set();
let prsShown = "";

const $ = (id) => document.getElementById(id);

// The namespace is the one the page's own <svg> element has: no address is written here.
const NS = document.getElementById("sky").namespaceURI;

function make(name, attrs, className) {
  const node = document.createElementNS(NS, name);
  for (const [key, value] of Object.entries(attrs ?? {})) {
    node.setAttribute(key, String(value));
  }
  if (className !== undefined) {
    node.setAttribute("class", className);
  }
  return node;
}

function setText(node, text) {
  if (node.textContent !== text) {
    node.textContent = text;
  }
}

function nowMs() {
  if (replay !== null && state.lastEventMs !== undefined) {
    return replayNow(state.lastEventMs, arrivedAt, Date.now(), replay);
  }
  return Date.now();
}

function pidAlive() {
  if (replay !== null || liveness.alive === null || liveness.pid !== state.lastPid) {
    return undefined;
  }
  return liveness.alive;
}

function gradient(id, stops) {
  const g = make("linearGradient", { id, x1: 0, y1: 0, x2: 0, y2: 1 });
  for (const [offset, className] of stops) {
    g.append(make("stop", { offset }, className));
  }
  return g;
}

function rectsPath(items) {
  return items.map((b) => `M${b.x} ${b.top}h${b.w}v${b.h}h${-b.w}z`).join("");
}

function windowsPath(items) {
  return items.map((w) => `M${w.x} ${w.y}h3v4h-3z`).join("");
}

function buildBuilding(b, order, count) {
  const g = make("g", { tabindex: 0, role: "img" }, "b dark");
  g.dataset.key = b.key;
  g.style.setProperty("--o", `${((order / Math.max(1, count - 1)) * 0.9).toFixed(2)}s`);
  g.style.setProperty("--cycle", `${(b.floors * 0.3 + 1.4).toFixed(1)}s`);
  const cx = b.x + b.w / 2;
  g.append(make("rect", { x: b.x, y: b.top, width: b.w, height: b.h }, "body"));
  for (let f = 0; f < b.floors; f += 1) {
    const floor = make("path", { d: floorPath(b, f) }, "floor");
    floor.style.setProperty("--d", `${(f * 0.3).toFixed(1)}s`);
    g.append(floor);
  }
  g.append(make("line", { x1: cx, y1: b.top, x2: cx, y2: b.top - 12 }, "mast"));
  if (b.roof === "crane") {
    g.append(make("line", { x1: cx - b.w * 0.15, y1: b.top - 12, x2: cx + b.w * 0.3, y2: b.top - 12 }, "mast"));
    g.append(make("circle", { cx: cx + b.w * 0.3, cy: b.top - 9, r: 2 }, "lamp"));
  } else {
    g.append(make("circle", { cx, cy: b.top - 13, r: 2 }, "lamp"));
  }
  const mark = make("text", { x: cx, y: b.markY, "font-size": b.markSize, "text-anchor": "middle" }, "mark");
  const sign = make("text", { x: cx, y: b.signY, "font-size": b.signSize, "text-anchor": "middle" }, b.showSign ? "sign" : "sign off");
  g.append(mark, sign);
  return { g, mark, sign, b, look: "" };
}

function buildScene(keys, width, height) {
  const root = $("sky");
  root.replaceChildren();
  root.setAttribute("viewBox", `0 0 ${width} ${height}`);
  const defs = make("defs");
  defs.append(gradient("skyGrad", [[0, "s0"], [0.6, "s1"], [1, "s2"]]), gradient("dawnGrad", [[0, "d0"], [1, "d1"]]), gradient("fogGrad", [[0, "f0"], [0.5, "f1"], [1, "f0"]]));
  const shutter = make("pattern", { id: "shutter", width: 4, height: 4, patternUnits: "userSpaceOnUse" });
  shutter.append(make("rect", { width: 4, height: 4 }, "shutter-bg"), make("rect", { width: 4, height: 1.2 }, "shutter-line"));
  defs.append(shutter);
  root.append(defs);

  const layout = layoutBugs(keys, width, height);
  const dawn = make("rect", { x: 0, y: height * 0.3, width, height: layout.ground - height * 0.3 + 40, fill: "url(#dawnGrad)", opacity: 0 }, "dawn");
  const stars = make("g", {}, "stars");
  for (const s of starField(width, height)) {
    stars.append(make("circle", { cx: s.x, cy: s.y, r: s.r }, `star tw${s.phase}`));
  }
  const moon = make("g", {}, "moon");
  moon.append(make("circle", { r: 54 }, "moon-glow"), make("circle", { r: 24 }, "moon-disc"), make("circle", { cx: -8, cy: -6, r: 5 }, "crater"), make("circle", { cx: 9, cy: 8, r: 3.5 }, "crater"));
  const far = make("g", {}, "far");
  for (let layer = 0; layer < 2; layer += 1) {
    const f = farLayer(layer, width, height);
    far.append(make("path", { d: rectsPath(f.buildings.map((b) => ({ ...b, h: f.ground - b.top + 40 }))) }, `far far${layer}`), make("path", { d: windowsPath(f.windows) }, `farwin farwin${layer}`));
  }
  const fog = make("g", {}, "fog");
  fog.append(make("rect", { x: -width * 0.5, y: height * 0.55, width: width * 1.5, height: height * 0.3, fill: "url(#fogGrad)" }, "fog-a"), make("rect", { x: 0, y: height * 0.65, width: width * 1.5, height: height * 0.3, fill: "url(#fogGrad)" }, "fog-b"));

  const front = make("g", {}, "front");
  const byX = [...layout.buildings].sort((a, b) => a.x - b.x);
  const order = new Map(byX.map((b, i) => [b.key, i]));
  const made = new Map();
  for (const row of [...new Set(layout.buildings.map((b) => b.row))].sort((a, b) => b - a)) {
    const group = make("g", {}, `row row${row}`);
    for (const b of layout.buildings.filter((x) => x.row === row)) {
      const built = buildBuilding(b, order.get(b.key) ?? 0, layout.buildings.length);
      made.set(b.key, built);
      group.append(built.g);
    }
    front.append(group);
  }
  const street = make("rect", { x: 0, y: layout.ground, width, height: height - layout.ground }, "street");
  const plane = make("g", {}, "plane-at");
  const fly = make("g", {}, "plane");
  fly.append(make("circle", { r: 9 }, "plane-glow"), make("path", { d: "M-7 2L8 -5L2 7L0 3Z" }, "plane-body"));
  plane.append(fly);
  fly.addEventListener("animationend", () => fly.setAttribute("class", "plane"));
  root.append(make("rect", { width, height }, "void"), make("rect", { width, height, fill: "url(#skyGrad)" }, "sky"), dawn, stars, moon, far, fog, front, street, plane);
  scene = { signature: `${keys.join("|")}@${width}`, width, height, made, dawn, moon, fly, plane, moonAt: "", dawnAt: "" };
}

function sceneFor(v) {
  const size = viewSize(window.innerWidth, window.innerHeight);
  const keys = v.windows.map((w) => w.key);
  const signature = `${keys.join("|")}@${size.width}`;
  if (scene === null || scene.signature !== signature) {
    buildScene(keys, size.width, size.height);
  }
}

function updateScene(v) {
  for (const w of v.windows) {
    const built = scene.made.get(w.key);
    if (built === undefined) {
      continue;
    }
    const look = `${w.colour}${w.working ? " working" : ""}|${w.marker}|${w.stateText}`;
    if (built.look === look) {
      continue;
    }
    built.look = look;
    built.g.setAttribute("class", `b ${w.colour}${w.working ? " working" : ""}`);
    const glyph = GLYPHS[w.colour] ?? "";
    built.g.setAttribute("aria-label", `${w.key}${w.title === "" ? "" : `, ${w.title}`}: ${w.stateText}`);
    built.g.dataset.tip = `${w.key}${w.title === "" ? "" : `: ${w.title}`} (${w.stateText})`;
    setText(built.sign, `${glyph} ${built.b.label}`);
    setText(built.mark, w.working ? "…" : w.marker.length <= 3 ? w.marker : glyph);
  }
  const p = nightProgress(v.clockMs, v.startedMs, v.deadlineMs);
  const moon = moonPosition(p, scene.width, scene.height);
  const moonAt = `translate(${Math.round(moon.x)} ${Math.round(moon.y)})`;
  if (scene.moonAt !== moonAt) {
    scene.moonAt = moonAt;
    scene.moon.setAttribute("transform", moonAt);
  }
  const dawn = dawnLevel(v.clockMs, v.deadlineMs, v.status === "over" && v.over === "finished").toFixed(2);
  if (scene.dawnAt !== dawn) {
    scene.dawnAt = dawn;
    scene.dawn.setAttribute("opacity", dawn);
  }
}

function launchPlane(bugKey) {
  const built = bugKey === undefined || scene === null ? undefined : scene.made.get(bugKey);
  if (built === undefined) {
    return;
  }
  scene.plane.setAttribute("transform", `translate(${built.b.x + built.b.w / 2} ${built.b.top - 20})`);
  scene.fly.setAttribute("class", "plane");
  scene.fly.getBoundingClientRect();
  scene.fly.setAttribute("class", "plane fly");
}

function clockText(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const two = (n) => String(n).padStart(2, "0");
  return `${two(Math.floor(total / 3600))}:${two(Math.floor((total % 3600) / 60))}:${two(total % 60)}`;
}

function renderPrs(v) {
  const signature = v.prs.map((pr) => `${pr.number}|${pr.url}`).join(",");
  if (signature === prsShown) {
    return;
  }
  prsShown = signature;
  $("prs").replaceChildren(
    ...v.prs.map((pr) => {
      const li = document.createElement("li");
      if (pr.url === "") {
        li.textContent = `PR #${pr.number}`;
      } else {
        const a = document.createElement("a");
        a.href = pr.url;
        a.rel = "noopener noreferrer";
        a.textContent = `PR #${pr.number}`;
        li.append(a);
      }
      return li;
    }),
  );
}

function render() {
  const v = view(state, nowMs(), pidAlive());
  sceneFor(v);
  updateScene(v);

  if (previousStatus === "blackout" && v.status !== "blackout") {
    const gap = state.resumed !== undefined && state.resumed !== resumedAtBlackout ? state.resumed.gapMs : lastBlackoutMs;
    bannerText = `Back after ${durationWords(gap)} in the dark. Nothing finished was done twice.`;
    bannerUntil = Date.now() + BANNER_MS;
    $("city").classList.add("relighting");
    clearTimeout(relightTimer);
    relightTimer = setTimeout(() => $("city").classList.remove("relighting"), RELIGHT_MS);
  }
  if (v.status === "blackout") {
    if (previousStatus !== "blackout") {
      resumedAtBlackout = state.resumed;
    }
    lastBlackoutMs = v.blackoutMs;
  }
  previousStatus = v.status;

  const city = $("city");
  const classes = ["city", v.status, v.dim ? "dim" : "", v.over === "finished" ? "finished" : ""].filter((c) => c !== "").join(" ");
  const relighting = city.classList.contains("relighting");
  const next = relighting ? `${classes} relighting` : classes;
  if (city.className !== next) {
    city.className = next;
  }

  setText($("night"), v.nightId === undefined ? "" : `night ${v.nightId}`);
  const replayLine = $("replay");
  replayLine.hidden = replay === null;
  setText(replayLine, replay === null ? "" : `REPLAY: this is a replay of a recorded night, at ${replay} times the speed`);
  setText($("clock"), v.startedMs === undefined ? "--:--:--" : clockText(v.clockMs - v.startedMs));
  let left = "";
  if (v.status === "over") {
    left = "night over";
  } else if (v.deadlineMs !== undefined) {
    left = `${durationWords(Math.max(0, v.deadlineMs - v.clockMs))} left`;
  }
  setText($("left"), left);

  let big = "";
  let small = "";
  if (v.status === "blackout") {
    big = "The power is out.";
    small = durationWords(v.blackoutMs);
  } else if (v.status === "over") {
    big = v.resultLine;
  } else if (v.waitingText !== undefined) {
    big = v.waitingText;
  } else if (v.status === "idle") {
    big = "Waiting for the night to start";
  }
  $("centre").hidden = big === "";
  setText($("big"), big);
  setText($("small"), small);

  const banner = $("banner");
  const showBanner = v.status !== "blackout" && Date.now() < bannerUntil;
  banner.hidden = !showBanner;
  setText(banner, showBanner ? bannerText : "");

  setText($("doing"), v.doing);
  const c = v.counts;
  setText($("counts"), `${c.proven} proven · ${c.open} open · ${c.notFixed} not fixed`);
  setText($("spend"), `$${v.spendUsd.toFixed(2)} spent · ${v.killsSurvived} ${v.killsSurvived === 1 ? "kill" : "kills"} survived`);
  renderPrs(v);
  setText($("log"), v.log.slice(-5).join("\n"));

  for (const pr of v.prs) {
    if (!seenPrs.has(pr.number)) {
      seenPrs.add(pr.number);
      if (Date.now() - openedAt > SETTLE_MS) {
        launchPlane(pr.bugKey);
      }
    }
  }
}

const tip = $("tip");

function showTip(event) {
  const target = event.target instanceof Element ? event.target.closest(".b") : null;
  if (target === null || target.dataset.tip === undefined) {
    return;
  }
  setText(tip, target.dataset.tip);
  tip.hidden = false;
  const rect = target.getBoundingClientRect();
  const x = Math.min(window.innerWidth - 120, Math.max(120, rect.left + rect.width / 2));
  tip.style.setProperty("left", `${Math.round(x)}px`);
  tip.style.setProperty("top", `${Math.max(40, Math.round(rect.top - 40))}px`);
}

function hideTip() {
  tip.hidden = true;
}

const sky = $("sky");
sky.addEventListener("pointerover", showTip);
sky.addEventListener("focusin", showTip);
sky.addEventListener("pointerout", hideTip);
sky.addEventListener("focusout", hideTip);
document.addEventListener("keydown", (event) => {
  if ((event.key === "l" || event.key === "L") && !event.ctrlKey && !event.metaKey && !event.altKey) {
    $("log").hidden = !$("log").hidden;
  }
});
window.addEventListener("resize", render);

const source = new EventSource("/events");
source.addEventListener("mode", (message) => {
  replay = JSON.parse(message.data).replay;
});
source.addEventListener("reset", () => {
  state = initialCityState;
  seenPrs = new Set();
});
source.addEventListener("event", (message) => {
  state = reduce(state, JSON.parse(message.data));
  arrivedAt = Date.now();
  render();
});
source.addEventListener("liveness", (message) => {
  liveness = JSON.parse(message.data);
  render();
});
setInterval(render, 500);
render();
