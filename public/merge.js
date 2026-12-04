// Shared by the app and the server (src/index.js imports it): keeps every device's step photos
// when two devices' copies of the jobs meet, instead of the newer copy dropping the other's.
//   gone: { photoKey: time } – a photo deliberately removed (time > 0) or brought back by ↶ Undo
//   (time < 0). The later of the two wins, so a stale device can't bring a deleted photo back.
// mergePhotoRefs(into, from) adds into `into` (the open job and every saved job) the extra photos
// `from` has and it lacks, drops photos marked gone, and returns how many changes it made.
globalThis.mergePhotoRefs = function mergePhotoRefs(into, from) {
  if (!into || typeof into !== "object") return 0;
  let n = 0;
  const g = (into.gone ||= {});
  for (const [k, t] of Object.entries(from?.gone || {})) {
    if (Math.abs(+t || 0) > Math.abs(+g[k] || 0)) { g[k] = +t; n++; }
  }
  const ks = Object.keys(g);
  if (ks.length > 500) ks.sort((a, b) => Math.abs(g[a]) - Math.abs(g[b])).slice(0, ks.length - 500).forEach((k) => delete g[k]);
  const dead = (k) => g[k] > 0;
  const all = (st) => [st?.breakdowns, ...(st?.library || []).map((p) => p?.snapshot?.breakdowns)].filter(Boolean);
  // their extra photos per step: "vid:pid" -> { ids, xt }
  const theirs = new Map();
  for (const bds of all(from)) for (const [vid, b] of Object.entries(bds)) (b?.data?.steps || []).forEach((s, i) => {
    if (!s?.extra?.length) return;
    const k = `${vid}:${s.pid ?? i}`, t = theirs.get(k) || { ids: [], xt: {} };
    for (const id of s.extra) if (!t.ids.includes(id)) { t.ids.push(id); if (s.xt?.[id] != null) t.xt[id] = s.xt[id]; }
    theirs.set(k, t);
  });
  for (const bds of all(into)) for (const [vid, b] of Object.entries(bds)) {
    const steps = b?.data?.steps;
    if (!Array.isArray(steps)) continue;
    steps.forEach((s, i) => {
      if (!s) return;
      const base = `shot:${vid}:${s.pid ?? i}`;
      if ((s.extra || []).some((id) => dead(`${base}:x${id}`))) {
        s.extra = s.extra.filter((id) => !dead(`${base}:x${id}`));
        for (const id of Object.keys(s.xt || {})) if (!s.extra.includes(id)) delete s.xt[id];
        n++;
      }
      const f = theirs.get(`${vid}:${s.pid ?? i}`);
      for (const id of f?.ids || []) {
        if ((s.extra || []).includes(id) || dead(`${base}:x${id}`)) continue;
        (s.extra ||= []).push(id);
        if (f.xt[id] != null) (s.xt ||= {})[id] = f.xt[id];
        n++;
      }
    });
  }
  return n;
};
