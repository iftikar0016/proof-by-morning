// The city screen's page. The rules are the ones in state.js (the build's own copy), not a second set. Text goes in with textContent only.
import { durationWords, initialCityState, reduce, replayNow, view } from "/state.js";

let state = initialCityState;
let replay = null;
let arrivedAt = Date.now();
let liveness = { pid: null, alive: null };

const $ = (id) => document.getElementById(id);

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

function item(className, text) {
  const li = document.createElement("li");
  li.className = className;
  li.textContent = text;
  return li;
}

function render() {
  const v = view(state, nowMs(), pidAlive());
  $("city").className = v.dim ? "city dim" : "city";
  $("status").textContent = `${v.nightId === undefined ? "" : `night ${v.nightId}: `}${v.headline}${v.step === undefined ? "" : ` (step: ${v.step})`}`;
  const replayLine = $("replay");
  replayLine.hidden = replay === null;
  replayLine.textContent = replay === null ? "" : `replay of a recorded night, at ${replay} times the speed`;
  const banner = $("banner");
  banner.hidden = v.resumed === undefined || v.status === "blackout";
  banner.textContent = v.resumed === undefined ? "" : `Lights are back after ${durationWords(v.resumed.gapMs)} in the dark. ${v.resumed.bugsDone} bugs were already finished; finished work is not repeated.`;

  const windows = $("windows");
  windows.replaceChildren(...v.windows.map((w) => {
    const li = item(`window ${w.colour}${w.working ? " working" : ""}`, `${w.key} ${w.title}`);
    li.title = `${w.key}: ${w.state}`;
    const marker = document.createElement("span");
    marker.className = "marker";
    marker.textContent = w.marker;
    li.prepend(marker);
    return li;
  }));

  const t = v.totals;
  $("totals").textContent = `${t.bugs} bugs: ${t.green} fixed and proven, ${t.red} red, ${t.amber} amber, ${t.grey} not fixed, ${t.dark} waiting. Tirion calls ${v.tirionCalls}, spend $${v.spendUsd.toFixed(2)}, kills survived ${v.killsSurvived}.${v.worker === undefined ? "" : ` Now: ${v.worker}.`}`;

  $("prs").replaceChildren(...v.prs.map((pr) => {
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
  }));

  $("log").textContent = v.log.join("\n");
}

const source = new EventSource("/events");
source.addEventListener("mode", (message) => {
  replay = JSON.parse(message.data).replay;
});
source.addEventListener("reset", () => {
  state = initialCityState;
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
