"use strict";

const $ = id => document.getElementById(id);
const controls = $("detector"), picker = $("photo"), preview = $("result");
let models = [], photo = null, busy = false, imageTicket = 0;
let sb = null;
let currentUser = null;
let currentRole = "guest";
let currentImageName = "";
let historyRows = [];
let hasRenderedBoxes = false;
let cameraStream = null;
let cameraLoopActive = false;
let cameraBoxes = [];
let cameraInferBusy = false;
let cameraLastMs = 0;
const captureCanvas = document.createElement("canvas");

async function initSupabase() {
  try {
    const res = await fetch("/api/config");
    if (!res.ok) throw new Error("Failed to load /api/config");
    const { supabaseUrl, supabasePublishableKey } = await res.json();
    if (supabaseUrl && supabasePublishableKey && window.supabase) {
      sb = window.supabase.createClient(supabaseUrl, supabasePublishableKey);
      console.log("Supabase connected!");
    }
  } catch (err) {
    console.error("Supabase init error:", err);
  }
}

async function refreshAuthUI() {
  const label = $("auth-user-label");
  const logoutBtn = $("auth-logout");
  const authPanel = $("auth-panel");
  const appContent = $("app-content");
  const adminPanel = $("admin-panel");
  if (!sb) return;
  const { data } = await sb.auth.getUser();
  currentUser = data?.user || null;
  if (!currentUser) {
    stopCamera();
    currentRole = "guest";
    if (label) label.textContent = "Not signed in";
    if (logoutBtn) logoutBtn.hidden = true;
    if (authPanel) authPanel.hidden = false;
    if (appContent) appContent.hidden = true;
    if (adminPanel) adminPanel.hidden = true;
    return;
  }
  const { data: profile } = await sb.from("profiles").select("role").eq("id", currentUser.id).maybeSingle();
  currentRole = profile?.role || "user";
  if (label) label.textContent = `${currentUser.email} (${currentRole})`;
  if (logoutBtn) logoutBtn.hidden = false;
  if (authPanel) authPanel.hidden = true;
  if (appContent) appContent.hidden = false;
  if (adminPanel) adminPanel.hidden = currentRole !== "admin";
  if (currentRole === "admin") await loadAdminUsers();
  await loadHistory();
  window.scrollTo({ top: 0, behavior: "smooth" });
}

async function handleLogin() {
  if (!sb) return;
  const email = ($("auth-email").value || "").trim();
  const password = $("auth-password").value || "";
  $("auth-status").textContent = "Logging in…";
  const { error } = await sb.auth.signInWithPassword({ email, password });
  if (error) { $("auth-status").textContent = error.message; return; }
  $("auth-status").textContent = "";
  await refreshAuthUI();
}

async function handleSignup() {
  if (!sb) return;
  const email = ($("auth-email").value || "").trim();
  const password = $("auth-password").value || "";
  $("auth-status").textContent = "Creating account…";
  const { data, error } = await sb.auth.signUp({ email, password });
  if (error) { $("auth-status").textContent = error.message; return; }
  if (data?.user) {
    await sb.from("profiles").upsert({ id: data.user.id, email: data.user.email, role: "user" });
  }
  if (!data?.session) {
    const { error: loginErr } = await sb.auth.signInWithPassword({ email, password });
    if (loginErr) {
      $("auth-status").textContent = "Account created! Please check your email to confirm, then log in.";
      return;
    }
  }
  $("auth-status").textContent = "";
  await refreshAuthUI();
}

async function handleLogout() {
  if (!sb) return;
  await sb.auth.signOut();
  await refreshAuthUI();
}

async function loadAdminUsers() {
  const statusEl = $("admin-status");
  const tbody = $("admin-users-body");
  if (!sb || currentRole !== "admin" || !tbody) return;
  statusEl.textContent = "Loading users…";
  const { data, error } = await sb.from("profiles").select("id, email, role, created_at").order("created_at", { ascending: false });
  if (error) { statusEl.textContent = "Error: " + error.message; return; }
  tbody.replaceChildren();
  for (const u of (data || [])) {
    const tr = document.createElement("tr");
    tr.style.borderBottom = "1px solid rgba(16,57,47,.1)";
    const tdEmail = document.createElement("td"); tdEmail.style.padding = ".5rem"; tdEmail.textContent = u.email || u.id;
    const tdRole = document.createElement("td"); tdRole.style.padding = ".5rem"; tdRole.textContent = u.role;
    const tdDate = document.createElement("td"); tdDate.style.padding = ".5rem"; tdDate.textContent = new Date(u.created_at).toLocaleString();
    const tdAct = document.createElement("td"); tdAct.style.padding = ".5rem";
    const btn = document.createElement("button");
    btn.type = "button";
    const nextRole = u.role === "admin" ? "user" : "admin";
    btn.textContent = `Make ${nextRole}`;
    btn.onclick = async () => {
      const { error: upErr } = await sb.from("profiles").update({ role: nextRole }).eq("id", u.id);
      if (upErr) { statusEl.textContent = "Update failed: " + upErr.message; return; }
      await loadAdminUsers();
    };
    tdAct.append(btn);
    tr.append(tdEmail, tdRole, tdDate, tdAct);
    tbody.append(tr);
  }
  statusEl.textContent = `Showing ${(data || []).length} registered account(s).`;
}

async function saveDetection(modelId, imageName, threshold, boxes, inferenceMs) {
  if (!sb) return;
  try {
    const { data: userData } = await sb.auth.getUser();
    const { error } = await sb.from("detection_history").insert({
      user_id: userData?.user?.id ?? null,
      model_id: modelId,
      image_name: imageName || "uploaded-photo",
      confidence_threshold: threshold,
      object_count: boxes.length,
      detections: boxes.map(b => ({
        label: b.label,
        score: Number(b.score.toFixed(4)),
        model: b.model || modelId,
        box: [b.left, b.top, b.right, b.bottom]
      })),
      inference_ms: Math.round(inferenceMs * 10) / 10
    });
    if (error) console.error("Failed to save detection:", error.message);
  } catch (err) {
    console.error("Error saving detection:", err);
  }
}

function formatSummary(row) {
  return Array.isArray(row.detections) && row.detections.length
    ? row.detections.map(d => `${d.label} (${Math.round(d.score * 100)}%)`).join(", ")
    : `${row.object_count ?? 0} objects`;
}

function renderBarChart(el, countsObj) {
  if (!el) return;
  const entries = Object.entries(countsObj).sort((a, b) => b[1] - a[1]);
  if (!entries.length) { el.textContent = "No data yet."; return; }
  const max = Math.max(...entries.map(e => e[1]), 1);
  el.replaceChildren();
  for (const [label, count] of entries) {
    const row = document.createElement("div");
    row.style.cssText = "display:flex; align-items:center; gap:.6rem; margin:.4rem 0; font-size:.86rem;";
    const name = document.createElement("span");
    name.style.minWidth = "95px";
    name.textContent = label;
    const track = document.createElement("div");
    track.style.cssText = "flex:1; height:12px; background:rgba(16,57,47,.12); border-radius:6px; overflow:hidden;";
    const fill = document.createElement("div");
    fill.style.cssText = `height:100%; width:${Math.round((count / max) * 100)}%; background:#10392f; border-radius:6px;`;
    track.append(fill);
    const val = document.createElement("strong");
    val.textContent = String(count);
    row.append(name, track, val);
    el.append(row);
  }
}

function updateStats(rows) {
  const runsEl = $("stat-runs"), objEl = $("stat-objects"), spdEl = $("stat-speed");
  if (!runsEl || !objEl || !spdEl) return;
  runsEl.textContent = String(rows.length);
  const totalObjects = rows.reduce((sum, r) => sum + (Number(r.object_count) || 0), 0);
  objEl.textContent = String(totalObjects);
  const validSpeeds = rows.map(r => Number(r.inference_ms)).filter(n => !Number.isNaN(n) && n > 0);
  const avg = validSpeeds.length ? Math.round(validSpeeds.reduce((a, b) => a + b, 0) / validSpeeds.length) : 0;
  spdEl.textContent = `${avg} ms`;

  const byModel = {}, byClass = {};
  for (const r of rows) {
    const m = r.model_id || "unknown";
    byModel[m] = (byModel[m] || 0) + 1;
    if (Array.isArray(r.detections)) {
      for (const d of r.detections) {
        if (d.label) byClass[d.label] = (byClass[d.label] || 0) + 1;
      }
    }
  }
  renderBarChart($("chart-models"), byModel);
  renderBarChart($("chart-classes"), byClass);
}

function renderHistory() {
  const statusEl = $("history-status");
  const tbody = $("history-body");
  if (!statusEl || !tbody) return;
  const query = ($("history-search")?.value || "").trim().toLowerCase();
  const modelFilter = $("history-model-filter")?.value || "";
  const filtered = historyRows.filter(row => {
    if (modelFilter && row.model_id !== modelFilter) return false;
    if (!query) return true;
    const hay = `${row.image_name || ""} ${row.model_id || ""} ${formatSummary(row)}`.toLowerCase();
    return hay.includes(query);
  });
  tbody.replaceChildren();
  updateStats(filtered);
  if (!historyRows.length) {
    statusEl.textContent = "No saved detections yet. Run a detection above to add one!";
    return;
  }
  if (!filtered.length) {
    statusEl.textContent = "No records match your search/filter.";
    return;
  }
  for (const row of filtered) {
    const tr = document.createElement("tr");
    tr.style.borderBottom = "1px solid rgba(16,57,47,.1)";
    const time = new Date(row.created_at).toLocaleString();
    [time, row.image_name || "photo", row.model_id || "-", formatSummary(row), `${row.inference_ms ?? "-"} ms`]
      .forEach(text => {
        const td = document.createElement("td");
        td.style.padding = ".5rem";
        td.textContent = text;
        tr.append(td);
      });
    tbody.append(tr);
  }
  statusEl.textContent = `Showing ${filtered.length} of ${historyRows.length} record${historyRows.length === 1 ? "" : "s"}.`;
}

async function loadHistory() {
  const statusEl = $("history-status");
  if (!statusEl) return;
  if (!sb) { statusEl.textContent = "Database not connected yet."; return; }
  statusEl.textContent = "Loading history…";
  try {
    const { data, error } = await sb
      .from("detection_history")
      .select("created_at, image_name, model_id, object_count, detections, inference_ms")
      .order("created_at", { ascending: false })
      .limit(100);
    if (error) throw error;
    historyRows = data || [];
    const filterSelect = $("history-model-filter");
    if (filterSelect) {
      const prev = filterSelect.value;
      const uniqueModels = [...new Set(historyRows.map(r => r.model_id).filter(Boolean))];
      filterSelect.replaceChildren(new Option("All models", ""));
      for (const id of uniqueModels) filterSelect.add(new Option(id, id));
      filterSelect.value = uniqueModels.includes(prev) ? prev : "";
    }
    renderHistory();
  } catch (err) {
    statusEl.textContent = "Could not load history: " + err.message;
  }
}

function exportCsv() {
  if (!historyRows.length) return;
  const header = ["Time", "Image", "Model", "Object Count", "Objects Found", "Speed (ms)"];
  const escape = v => `"${String(v ?? "").replaceAll('"', '""')}"`;
  const lines = [
    header.join(","),
    ...historyRows.map(r => [
      new Date(r.created_at).toISOString(),
      r.image_name || "photo",
      r.model_id || "",
      r.object_count ?? 0,
      formatSummary(r),
      r.inference_ms ?? ""
    ].map(escape).join(","))
  ];
  const blob = new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8;" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `detection-history-${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  URL.revokeObjectURL(a.href);
}

function downloadAnnotatedImage() {
  if (!hasRenderedBoxes || preview.hidden) return;
  const a = document.createElement("a");
  a.href = preview.toDataURL("image/png");
  const base = (currentImageName || "detection").replace(/\.[^.]+$/, "");
  a.download = `${base}-detected.png`;
  a.click();
}

function lock() {
  controls.disabled = busy || !models.length;
  picker.disabled = $("confidence").disabled = busy;
  $("detect").disabled = busy || !models.length || !photo;
  const dlBtn = $("download-image");
  if (dlBtn) dlBtn.disabled = busy || !hasRenderedBoxes || preview.hidden;
  const batchBtn = $("run-batch");
  const batchInput = $("batch-photos");
  if (batchBtn && batchInput) batchBtn.disabled = busy || !models.length || !(batchInput.files && batchInput.files.length);
  $("samples").querySelectorAll("button").forEach(button => button.disabled = busy);
}

const palette = ["#ffb323","#35dca1","#6cc5ff","#e98cff","#ff8e79"];
function color(label) {
  const example = {person:0, door:1, stairs:2};
  const n = example[label] ?? Array.from(label).reduce((sum,c) => sum + c.codePointAt(0), 0) % palette.length;
  return palette[n];
}

function drawOnCanvas(canvas, source, boxes) {
  const w = source.naturalWidth || source.videoWidth || source.width;
  const h = source.naturalHeight || source.videoHeight || source.height;
  if (!w || !h) return;
  const ratio = Math.min(1, 1600 / Math.max(w, h));
  const targetW = Math.max(1, Math.round(w * ratio));
  const targetH = Math.max(1, Math.round(h * ratio));
  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW;
    canvas.height = targetH;
  }
  const ctx = canvas.getContext("2d");
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  const sx = canvas.width / w, sy = canvas.height / h;
  const font = Math.max(15, Math.round(Math.max(canvas.width, canvas.height) / 35));
  ctx.font = "bold " + font + "px sans-serif"; ctx.lineWidth = Math.max(3, font / 5);
  for (const box of boxes) {
    const ink = color(box.label);
    const percent = Math.round(box.score * 100) + "%";
    const text = box.label + " " + percent;
    const x = box.left * sx, y = box.top * sy;
    ctx.strokeStyle = ink;
    ctx.strokeRect(x, y, (box.right - box.left) * sx, (box.bottom - box.top) * sy);
    const textWidth = ctx.measureText(text).width + 10;
    const tx = Math.max(0, Math.min(x, canvas.width - textWidth));
    const ty = Math.max(0, y - font - 7);
    ctx.fillStyle = ink; ctx.fillRect(tx, ty, textWidth, font + 6);
    ctx.fillStyle = "#132c25"; ctx.fillText(text, tx + 5, ty + font);
  }
}

function display(boxes, source = photo, updateList = true) {
  if (updateList) {
    $("list").replaceChildren();
    $("count").textContent = boxes.length + (boxes.length === 1 ? " object" : " objects");
  }
  if (!source) { hasRenderedBoxes = false; return; }
  drawOnCanvas(preview, source, boxes);
  if (updateList) {
    for (const box of boxes) {
      const ink = color(box.label);
      const percent = Math.round(box.score * 100) + "%";
      const li = document.createElement("li"), dot = document.createElement("span");
      dot.className = "dot"; dot.style.backgroundColor = ink;
      li.append(dot, document.createTextNode(box.label));
      if (models.length > 1) {
        const from = document.createElement("span"); from.className = "model-name"; from.textContent = box.model; li.append(from);
      }
      const score = document.createElement("strong"); score.textContent = percent; li.append(score);
      $("list").append(li);
    }
  }
  hasRenderedBoxes = true;
}

async function runBatchDetection() {
  const files = Array.from($("batch-photos").files || []);
  if (!files.length || busy || !models.length) return;
  busy = true; lock();
  const section = $("batch-section");
  const grid = $("batch-results");
  section.hidden = false;
  grid.replaceChildren();
  const threshold = Number($("confidence").value) / 100;
  const selection = controls.value === "*" ? models : models.filter(m => m.id === controls.value);

  try {
    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      $("status").textContent = `Batch ${i + 1}/${files.length}: processing ${file.name}…`;
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.src = url;
      await img.decode();
      URL.revokeObjectURL(url);

      const t0 = performance.now();
      const boxes = [];
      for (const model of selection) {
        boxes.push(...await Detector.run(img, model, threshold));
      }
      const elapsedMs = performance.now() - t0;
      boxes.sort((a, b) => b.score - a.score);

      const card = document.createElement("div");
      card.style.cssText = "border:1px solid rgba(16,57,47,.2); border-radius:8px; padding:.6rem; background:#fff;";
      const title = document.createElement("div");
      title.style.cssText = "font-weight:bold; font-size:.9rem; margin-bottom:.4rem; word-break:break-word;";
      title.textContent = file.name;
      const c = document.createElement("canvas");
      c.style.cssText = "width:100%; height:auto; border-radius:4px; display:block;";
      drawOnCanvas(c, img, boxes);
      const meta = document.createElement("p");
      meta.style.cssText = "font-size:.84rem; margin:.45rem 0 0;";
      meta.textContent = boxes.length
        ? `${boxes.length} object(s): ${boxes.map(b => `${b.label} (${Math.round(b.score * 100)}%)`).join(", ")} — ${Math.round(elapsedMs)} ms`
        : `No objects met this threshold (${Math.round(elapsedMs)} ms)`;
      card.append(title, c, meta);
      grid.append(card);

      await saveDetection(controls.value, file.name, threshold, boxes, elapsedMs);
    }
    $("status").textContent = `Batch complete: ${files.length} image(s) processed.`;
    await loadHistory();
  } catch (e) {
    $("status").textContent = "Batch detection failed: " + e.message;
  } finally {
    busy = false; lock();
  }
}

function stopCamera() {
  cameraLoopActive = false;
  cameraBoxes = [];
  cameraInferBusy = false;
  if (cameraStream) {
    cameraStream.getTracks().forEach(t => t.stop());
    cameraStream = null;
  }
  const btn = $("camera-toggle");
  if (btn) btn.textContent = "Start live camera";
}

async function toggleCamera() {
  if (cameraLoopActive) {
    stopCamera();
    $("status").textContent = "Camera stopped.";
    return;
  }
  try {
    cameraStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: "environment", width: { ideal: 640 }, height: { ideal: 480 } }
    });
    const video = $("camera-video");
    video.srcObject = cameraStream;
    await video.play();
    photo = null;
    currentImageName = "live-camera";
    $("empty").hidden = true;
    preview.hidden = false;
    cameraLoopActive = true;
    cameraBoxes = [];
    cameraInferBusy = false;
    $("camera-toggle").textContent = "Stop live camera";
    $("status").textContent = "Live camera active — detecting in background…";

    const renderFrame = () => {
      if (!cameraLoopActive) return;
      if (video.readyState >= 2) display(cameraBoxes, video, false);
      requestAnimationFrame(renderFrame);
    };
    requestAnimationFrame(renderFrame);

    const inferFrame = async () => {
      if (!cameraLoopActive) return;
      if (!cameraInferBusy && models.length && video.readyState >= 2) {
        cameraInferBusy = true;
        const threshold = Number($("confidence").value) / 100;
        const selection = controls.value === "*" ? models : models.filter(m => m.id === controls.value);
        try {
          captureCanvas.width = video.videoWidth;
          captureCanvas.height = video.videoHeight;
          captureCanvas.getContext("2d").drawImage(video, 0, 0);
          const snap = new Image();
          snap.src = captureCanvas.toDataURL("image/jpeg", 0.85);
          await snap.decode();
          const boxes = [];
          const t0 = performance.now();
          for (const model of selection) boxes.push(...await Detector.run(snap, model, threshold));
          cameraLastMs = Math.round(performance.now() - t0);
          boxes.sort((a, b) => b.score - a.score);
          cameraBoxes = boxes;
          display(cameraBoxes, video, true);
          $("status").textContent = `Live camera (AI: ${cameraLastMs} ms) — ${boxes.length} object(s)`;
        } catch (e) {
          $("status").textContent = "Camera detection error: " + e.message;
        } finally {
          cameraInferBusy = false;
        }
      }
      if (cameraLoopActive) setTimeout(inferFrame, 150);
    };
    inferFrame();
  } catch (err) {
    $("status").textContent = "Camera access denied or unavailable: " + err.message;
  }
}

async function loadPhoto(url, description, isObjectURL = false) {
  stopCamera();
  const ticket = ++imageTicket;
  photo = null; preview.hidden = true; $("empty").hidden = false; display([]); lock();
  try {
    const next = new Image(); next.src = url; await next.decode();
    if (ticket !== imageTicket) return;
    photo = next; preview.hidden = false; $("empty").hidden = true;
    currentImageName = description;
    $("file-name").textContent = description; display([]);
    $("status").textContent = "Photo ready. Select Detect objects.";
  } catch {
    if (ticket === imageTicket) $("status").textContent = "This image could not be opened. Choose a JPG, PNG or WebP.";
  } finally {
    if (isObjectURL) URL.revokeObjectURL(url);
    lock();
  }
}

function resetResults() {
  if (cameraLoopActive) {
    cameraBoxes = [];
    $("status").textContent = "Updating live camera detector…";
    return;
  }
  if (photo) { display([]); $("status").textContent = "Select Detect objects to apply this setting."; lock(); }
}

picker.addEventListener("change", () => {
  const file = picker.files[0];
  if (file) loadPhoto(URL.createObjectURL(file), file.name, true);
});
controls.addEventListener("change", resetResults);
$("confidence").addEventListener("input", () => {
  $("threshold").textContent = $("confidence").value + "%"; resetResults();
});

$("detect").addEventListener("click", async () => {
  if (busy || !photo) return;
  busy = true; lock(); display([]);
  const threshold = Number($("confidence").value) / 100;
  const selection = controls.value === "*" ? models : models.filter(m => m.id === controls.value);
  try {
    const boxes = [];
    const t0 = performance.now();
    for (const model of selection) {
      $("status").textContent = "Running " + model.title + "…";
      boxes.push(...await Detector.run(photo, model, threshold));
    }
    const elapsedMs = performance.now() - t0;
    boxes.sort((a, b) => b.score - a.score); display(boxes);
    $("status").textContent = boxes.length
      ? `Detection complete (${Math.round(elapsedMs)} ms).`
      : "No objects met this threshold.";
    await saveDetection(controls.value, currentImageName, threshold, boxes, elapsedMs);
    await loadHistory();
  } catch (e) {
    $("status").textContent = "Detection failed: " + e.message;
  } finally { busy = false; lock(); }
});

async function start() {
  await initSupabase();
  await refreshAuthUI();

  $("auth-login")?.addEventListener("click", handleLogin);
  $("auth-signup")?.addEventListener("click", handleSignup);
  $("auth-logout")?.addEventListener("click", handleLogout);
  $("refresh-users")?.addEventListener("click", loadAdminUsers);
  $("batch-photos")?.addEventListener("change", lock);
  $("run-batch")?.addEventListener("click", runBatchDetection);

  $("refresh-history")?.addEventListener("click", loadHistory);
  $("export-csv")?.addEventListener("click", exportCsv);
  $("download-image")?.addEventListener("click", downloadAnnotatedImage);
  $("camera-toggle")?.addEventListener("click", toggleCamera);
  $("history-search")?.addEventListener("input", renderHistory);
  $("history-model-filter")?.addEventListener("change", renderHistory);

  try {
    if (!globalThis.ort) throw new Error("Browser runtime missing from /vendor/.");
    ort.env.wasm.wasmPaths = "/vendor/"; ort.env.wasm.numThreads = 1;
    const response = await fetch("/api/models");
    if (!response.ok) throw new Error("The model list could not be loaded.");
    models = await response.json();
    if (!Array.isArray(models) || !models.length) throw new Error("The model list is empty.");
    if (models.length > 1) controls.add(new Option("All listed detectors", "*"));
    for (const m of models) controls.add(new Option(m.title, m.id));
    $("status").textContent = "Choose a photo, upload a batch, or start live camera.";
    const res = await fetch("/samples.json");
    if (res.ok) for (const sample of await res.json()) {
      const button = document.createElement("button"); button.type = "button"; button.textContent = sample.title;
      button.onclick = () => { picker.value = ""; loadPhoto(sample.file, sample.description); };
      $("samples").append(button);
    }
  } catch (e) { $("status").textContent = e.message; }
  lock();
}
start();