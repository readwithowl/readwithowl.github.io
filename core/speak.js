// "Listen" timing: the phone's own voice (Web Speech API) reads the book aloud and the words follow it.
// Free for every book; the human-narrated editions stay the premium way to listen.
// Safe on any phone: offered only when the API exists, and if the voice never starts (some web views
// block speech outside a tap) it turns itself off and reading carries on with normal timing.

export const canSpeak = () => typeof speechSynthesis !== "undefined" && typeof SpeechSynthesisUtterance !== "undefined";

// player: the reader's Player. active(): is "Listen" the chosen timing? rate(): speech rate (1 = normal).
// onFail(): told once if the voice can't start here. Call after the app sets player.msFor (this chains onto it).
export function attachSpeech(player, { active, rate, onFail }) {
  if (!canSpeak()) return { failed: true };
  const st = { failed: false, gen: 0, internal: false };
  const on = () => active() && !st.failed;
  const prevMs = player.msFor;
  player.msFor = f => on() ? 1e9 : prevMs ? prevMs(f) : f.ms;   // while the voice drives, frames wait for its word events
  const orig = { play: player.play.bind(player), pause: player.pause.bind(player), seek: player.seek.bind(player) };

  function stop() { st.gen++; try { speechSynthesis.cancel(); } catch {} }
  function fail() {
    if (st.failed) return;
    st.failed = true; stop();
    onFail && onFail();
    if (player.playing) orig.seek(player.pos());   // restart the normal timer from here
  }
  function speakFrom(p) {
    stop();
    const my = st.gen, toks = player.tokens;
    if (p >= toks.length) return;
    // one sentence (at most 60 words) per utterance: long utterances get cut off on some engines
    let e = p; while (e < toks.length - 1 && e - p < 60 && !toks[e].sentEnd && !toks[e].para) e++;
    const words = toks.slice(p, e + 1).map(t => t.w), offs = [];
    let text = "";
    for (const w of words) { offs.push(text.length); text += w + " "; }
    const u = new SpeechSynthesisUtterance(text.trim());
    u.rate = Math.max(.5, Math.min(2, rate()));
    let started = false;
    u.onstart = () => { started = true; };
    u.onboundary = ev => {
      if (my !== st.gen || (ev.name && ev.name !== "word")) return;
      let k = 0; while (k + 1 < offs.length && offs[k + 1] <= ev.charIndex) k++;
      st.internal = true; orig.seek(p + k); st.internal = false;
    };
    u.onend = () => {
      if (my !== st.gen || !player.playing) return;
      if (e + 1 >= toks.length) { player.fi = player.frames.length; player.tick(); return; }   // the end: fires onEnd
      st.internal = true; orig.seek(e + 1); st.internal = false;
      speakFrom(e + 1);
    };
    u.onerror = ev => { if (my === st.gen && ev.error !== "interrupted" && ev.error !== "canceled") fail(); };
    setTimeout(() => { if (my === st.gen && !started && player.playing) fail(); }, 2500);
    speechSynthesis.speak(u);
  }

  player.play = () => { orig.play(); if (on()) speakFrom(player.pos()); };
  player.pause = () => { stop(); orig.pause(); };
  player.seek = p => {   // a skip, or a timing change (setOpts): restart the voice there, or silence it if Listen is off
    orig.seek(p);
    if (st.internal) return;
    if (on() && player.playing) speakFrom(player.pos()); else stop();
  };
  return st;
}
