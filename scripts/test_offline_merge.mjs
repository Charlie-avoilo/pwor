/** Pure unit tests for prep offline merge / conflict helpers (POWR-32). */
function mergePrepRemote(localStates, remoteLines, snap) {
  const conflictIds = [];
  const merged = {};
  const ids = new Set([
    ...Object.keys(localStates || {}),
    ...Object.keys(remoteLines || {}),
    ...Object.keys(snap || {}),
  ]);
  for (const id of ids) {
    const loc = localStates[id];
    const rem = remoteLines[id];
    const sn = snap[id];
    const locStr = loc == null ? null : JSON.stringify(loc);
    const remStr = rem == null ? null : JSON.stringify(rem);
    const dirty = locStr != null && sn != null && locStr !== sn;
    const remoteChanged = remStr != null && sn != null && remStr !== sn;
    if (dirty && remoteChanged && locStr !== remStr) {
      conflictIds.push(id);
      merged[id] = loc;
    } else if (dirty) merged[id] = loc;
    else if (rem != null) merged[id] = rem;
    else if (loc != null) merged[id] = loc;
  }
  return { merged, conflictIds };
}

let bad = 0;
const ok = (n, c, x) => {
  console.log((c ? "PASS " : "FAIL ") + n + (x !== undefined ? "  " + String(x).slice(0, 160) : ""));
  if (!c) bad++;
};

const snap = {
  p1: JSON.stringify({ checked: false, kommentar: "" }),
  p2: JSON.stringify({ checked: false, kommentar: "" }),
  p3: JSON.stringify({ checked: true, kommentar: "klar" }),
};

// Local checkoff offline, remote unchanged → keep local, no conflict
{
  const local = {
    p1: { checked: true, kommentar: "" },
    p2: { checked: false, kommentar: "" },
    p3: { checked: true, kommentar: "klar" },
  };
  const remote = {
    p1: { checked: false, kommentar: "" },
    p2: { checked: false, kommentar: "" },
    p3: { checked: true, kommentar: "klar" },
  };
  const r = mergePrepRemote(local, remote, snap);
  ok("offline checkoff kept", r.merged.p1.checked === true && r.conflictIds.length === 0);
}

// Remote update on clean line → take remote
{
  const local = {
    p1: { checked: false, kommentar: "" },
    p2: { checked: false, kommentar: "" },
  };
  const remote = {
    p1: { checked: false, kommentar: "" },
    p2: { checked: true, kommentar: "annan enhet" },
  };
  const r = mergePrepRemote(local, remote, {
    p1: JSON.stringify(local.p1),
    p2: JSON.stringify(local.p2),
  });
  ok("clean remote update applied", r.merged.p2.checked === true && r.conflictIds.length === 0);
}

// Both sides changed same line → conflict, prefer local
{
  const local = { p1: { checked: true, kommentar: "jag" } };
  const remote = { p1: { checked: true, kommentar: "du" } };
  const sn = { p1: JSON.stringify({ checked: false, kommentar: "" }) };
  const r = mergePrepRemote(local, remote, sn);
  ok("conflict prefers local", r.conflictIds.includes("p1") && r.merged.p1.kommentar === "jag");
}

// Identical dirty+remote → no conflict
{
  const st = { checked: true, kommentar: "" };
  const r = mergePrepRemote({ p1: st }, { p1: st }, { p1: JSON.stringify({ checked: false, kommentar: "" }) });
  ok("same change both sides no conflict", r.conflictIds.length === 0 && r.merged.p1.checked === true);
}

// Offline pågår kept (POWR-22 + POWR-32 queue)
{
  const local = { p1: { checked: false, pagaar: true, kommentar: "" } };
  const remote = { p1: { checked: false, pagaar: false, kommentar: "" } };
  const sn = { p1: JSON.stringify({ checked: false, pagaar: false, kommentar: "" }) };
  const r = mergePrepRemote(local, remote, sn);
  ok("offline pagaar kept", r.merged.p1.pagaar === true && r.conflictIds.length === 0);
}

if (bad) {
  console.error(bad + " failed");
  process.exit(1);
}
console.log("ALL OK");
