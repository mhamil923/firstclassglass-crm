// File: src/ViewWorkOrder.js
import React, { useEffect, useMemo, useRef, useState } from "react";
import { useParams, useNavigate, useLocation, Link } from "react-router-dom";
import api from "./api";
import RecordPaymentModal, { PaymentHistory } from "./RecordPaymentModal";
import moment from "moment";
import API_BASE_URL from "./config";
import "./ViewWorkOrder.css";

// Downscale/compress a camera photo before upload (canvas — no extra dependency).
// Mirrors AddWorkOrder.js and the Field-tech-app: max 1600px longest edge, ~80% JPEG.
// A 5MB+ camera photo becomes a few hundred KB, which is what actually prevents the
// upload timeouts. Non-images and any failure fall through to the original untouched.
async function compressImage(file, maxDim = 1600, quality = 0.8) {
  if (!file || !file.type || !file.type.startsWith("image/")) return file;
  try {
    const bitmap = await createImageBitmap(file);
    const longest = Math.max(bitmap.width, bitmap.height);
    const scale = Math.min(1, maxDim / longest);
    const w = Math.max(1, Math.round(bitmap.width * scale));
    const h = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(bitmap, 0, 0, w, h);
    if (bitmap.close) bitmap.close();
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
    if (!blob || blob.size >= file.size) return file;
    const base = (file.name || "photo").replace(/\.[^.]+$/, "");
    return new File([blob], `${base}.jpg`, { type: "image/jpeg", lastModified: Date.now() });
  } catch {
    return file; // e.g. HEIC the browser can't decode — send as-is
  }
}

// Note timestamps are stored UTC-naive ("YYYY-MM-DD HH:mm:ss", the server/DB run in
// UTC and appendWorkOrderNote writes new Date().toISOString()). Display them as
// 12-hour America/Chicago, e.g. "Jul 8, 2026, 10:59 AM".  (15:59 UTC == 10:59 AM CDT.)
function fmtNoteTime(raw) {
  if (!raw) return "—";
  const s = String(raw).trim();
  // Already carries a zone (Z or ±hh:mm)? use as-is. Otherwise it's UTC-naive → append Z.
  const iso = /(z|[+-]\d{2}:?\d{2})$/i.test(s) ? s : s.replace(" ", "T") + "Z";
  const d = new Date(iso);
  if (isNaN(d.getTime())) return String(raw);
  return d.toLocaleString("en-US", {
    timeZone: "America/Chicago",
    month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit",
  });
}

// Keep this in sync with AddWorkOrder.js and WorkOrders.js
const STATUS_OPTIONS = [
  "New",
  "Scheduled",
  "Needs to be Quoted",
  "Waiting for Approval",
  "Declined",
  "Approved",
  "Waiting on Parts",
  "Needs to be Scheduled",
  "Needs to be Invoiced",
  "Invoiced Waiting for Payment",
  "Completed",
];

// Only show these techs in ViewWorkOrder tech dropdown
const ALLOWED_TECH_USERNAMES = new Set(["Jeff", "jeffsr", "Adin", "Mikey"]);

/* ---------- auth header (match WorkOrders.js) ---------- */
const authHeaders = () => {
  const token = localStorage.getItem("jwt");
  return token ? { Authorization: `Bearer ${token}` } : {};
};

/* ---------- helpers to clean up legacy data (PO# == WO#) ---------- */
const norm = (v) => (v ?? "").toString().trim();
const isLegacyWoInPo = (wo, po) => !!norm(wo) && norm(wo) === norm(po);
const displayWO = (wo) => norm(wo) || "—";
const displayPO = (wo, po) => (isLegacyWoInPo(wo, po) ? "" : norm(po));

/* ---------- robust PDF check ---------- */
const isPdfFile = (file) =>
  file &&
  (file.type === "application/pdf" ||
    /\.pdf$/i.test(file.name || "") ||
    file.type === "" ||
    file.type === "application/octet-stream");

/* ---------- Small helpers ---------- */
const isPdfKey = (key) => /\.pdf(\?|$)/i.test(key);
const urlFor = (relPath) => `${API_BASE_URL}/files?key=${encodeURIComponent(relPath)}`;
const pdfThumbUrl = (relPath) => `${urlFor(relPath)}#page=1&view=FitH`;

/* ---------- Print helpers ---------- */
const printImage = (url, title = 'Print') => {
  const w = window.open('', '_blank');
  if (!w) { alert('Pop-up blocked. Allow pop-ups to print.'); return; }
  w.document.write(`
    <html><head><title>${title}</title>
    <style>
      @media print { @page { margin: 0.5in; } }
      body { margin:0; display:flex; align-items:center; justify-content:center; }
      img { max-width:100%; max-height:100vh; object-fit:contain; }
    </style></head>
    <body><img src="${url}" onload="window.focus();window.print();" /></body></html>
  `);
  w.document.close();
};

const printAllPhotos = (urls) => {
  if (!urls || urls.length === 0) { alert('No photos to print.'); return; }
  const w = window.open('', '_blank');
  if (!w) { alert('Pop-up blocked. Allow pop-ups to print.'); return; }
  const imgs = urls.map(u => `<img src="${u}" style="max-width:100%;max-height:100vh;object-fit:contain;page-break-after:always;display:block;margin:0 auto;" />`).join('');
  w.document.write(`
    <html><head><title>Work Order Photos</title>
    <style>@media print{@page{margin:0.5in;}} body{margin:0;} img{page-break-after:always;}</style>
    </head><body>${imgs}
    <script>
      var imgs=document.images, total=imgs.length, done=0;
      if(total===0){window.print();}
      for(var i=0;i<total;i++){
        if(imgs[i].complete){done++;}
        else{imgs[i].onload=imgs[i].onerror=function(){done++;if(done===total){window.focus();window.print();}};}
      }
      if(done===total){window.focus();window.print();}
    <\/script>
    </body></html>
  `);
  w.document.close();
};

const fileNameFromKey = (key) => (key || "").split("/").pop() || key || "";
const isImageKey = (key) => !!key && !isPdfKey(key) && /\.(jpg|jpeg|png|gif|webp|heic|heif)$/i.test(key);

// Weak heuristic only (your filenames are random, so this won’t catch everything)
const isLikelyDrawNoteByName = (key) => {
  const name = fileNameFromKey(key).toLowerCase();
  return name.includes("drawing") || name.includes("draw") || name.includes("sketch") || name.includes("note");
};

// Try to infer supplier from PO filename
const inferSupplierFromFilename = (name) => {
  if (!name) return "";
  const n = name.toLowerCase();
  if (n.includes("chicago") && n.includes("temper")) return "Chicago Tempered";
  if (n.includes("crl") || n.includes("c.r. laurence") || n.includes("c r laurence")) return "CRL";
  if (n.includes("oldcastle")) return "Oldcastle";
  if (n.includes("casco")) return "Casco";
  return "";
};

// Try to infer PO number from filename
// e.g. "PO_473_from_First_Class_Glass__Mirror_Inc._11168.pdf" -> "473"
const inferPoNumberFromFilename = (name) => {
  if (!name) return null;
  const base = name.replace(/\.[^/.]+$/, ""); // strip extension
  let m = base.match(/po[_\-\s]*(\d{2,})/i);
  if (m && m[1]) return m[1];
  m = base.match(/(\d{3,})/);
  if (m && m[1]) return m[1];
  return null;
};

// localStorage category override (per work order)
const drawNoteStoreKey = (workOrderId) => `wo:${workOrderId}:drawNoteKeys`;
function loadDrawNoteOverrides(workOrderId) {
  try {
    const raw = localStorage.getItem(drawNoteStoreKey(workOrderId));
    const parsed = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(parsed) ? parsed : []);
  } catch {
    return new Set();
  }
}
/* ---------- Scheduled Date helpers (FIX: parse backend + send MySQL) ---------- */

// Convert backend date -> datetime-local string safely
function toDatetimeLocalValue(dateLike) {
  if (!dateLike) return "";

  // Accept multiple formats commonly returned by APIs / MySQL
  const m = moment(dateLike, [moment.ISO_8601, "YYYY-MM-DD HH:mm:ss", "YYYY-MM-DD HH:mm", "YYYY-MM-DD"], true);

  // If strict parse failed, try a non-strict parse as a fallback (covers odd strings)
  const mm = m.isValid() ? m : moment(dateLike);

  if (!mm.isValid()) return "";
  return mm.format("YYYY-MM-DDTHH:mm");
}

// Convert datetime-local value -> MySQL datetime string (server-friendly).
// Promotes the HTML date-picker default of T00:00 (date picked, time blank)
// to T12:00 — actual midnight scheduling is essentially never wanted here.
function datetimeLocalToMySQL(val) {
  const v = (val || "").trim();
  if (!v) return "";
  const m = moment(v, "YYYY-MM-DDTHH:mm", true);
  if (!m.isValid()) return "";
  if (m.hour() === 0 && m.minute() === 0) m.hour(12);
  return m.format("YYYY-MM-DD HH:mm:ss");
}

function tryOpenNativePicker(inputEl) {
  if (!inputEl) return;
  if (typeof inputEl.showPicker === "function") {
    inputEl.showPicker();
    return;
  }
  inputEl.focus();
  inputEl.click?.();
}

/* ---------- Inline PO# Editor ---------- */
function PONumberEditor({ orderId, initialPo, onSaved }) {
  const [editing, setEditing] = useState(false);
  const [po, setPo] = useState(initialPo || "");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setPo(initialPo || "");
  }, [initialPo]);

  const save = async () => {
    setSaving(true);
    try {
      const next = po.trim() || null;
      const form = new FormData();
      if (next === null) form.append("poNumber", "");
      else form.append("poNumber", next);

      await api.put(`/work-orders/${orderId}/edit`, form, {
        headers: { "Content-Type": "multipart/form-data", ...authHeaders() },
      });

      onSaved?.(next);
      setEditing(false);
    } catch (e) {
      console.error("Failed to save PO #", e);
      alert(e?.response?.data?.error || "Failed to save PO #");
    } finally {
      setSaving(false);
    }
  };

  if (!editing) {
    return (
      <div className="po-inline">
        <div className="po-value">{initialPo ? initialPo : <em>None</em>}</div>
        <button className="btn btn-primary" onClick={() => setEditing(true)}>
          {initialPo ? "Update PO #" : "Add PO #"}
        </button>
      </div>
    );
  }

  return (
    <div className="po-inline">
      <input
        type="text"
        value={po}
        onChange={(e) => setPo(e.target.value)}
        className="control input"
        placeholder="Enter PO # (optional)"
      />
      <button className="btn btn-primary" disabled={saving} onClick={save}>
        {saving ? "Saving…" : "Save"}
      </button>
      <button className="btn btn-ghost" disabled={saving} onClick={() => setEditing(false)}>
        Cancel
      </button>
    </div>
  );
}

/* ---------- Lightbox modal ----------
   `items` is the navigable set the opened file belongs to — one entry for a PDF
   or a lone photo, the whole section's photos when opened from a photo grid.
   Navigation never leaves that set, so Before Photos and Image Attachments
   can't bleed into each other. */
function Lightbox({ open, onClose, kind, items, index, onStep }) {
  const [downloading, setDownloading] = useState(false);

  // Memoised: a fresh [] fallback each render would re-fire the preload effect.
  const list = useMemo(() => (Array.isArray(items) ? items : []), [items]);
  const current = list[index] || {};
  const src = current.src || "";
  const title = current.title || "";
  const count = list.length;
  const canNavigate = kind === "image" && count > 1;
  const hasPrev = canNavigate && index > 0;
  const hasNext = canNavigate && index < count - 1;

  // Arrows step, Escape closes. Bound only while the modal is open; the cleanup
  // fires on close as well as on unmount.
  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
        return;
      }
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        onStep?.(-1);
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        onStep?.(1);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose, onStep]);

  // Warm the neighbours so a click swaps an already-decoded image instead of
  // starting a fresh fetch. Browser cache does the rest.
  useEffect(() => {
    if (!open || kind !== "image") return;
    [list[index - 1], list[index + 1]].forEach((it) => {
      if (!it?.src) return;
      const img = new Image();
      img.src = it.src;
    });
  }, [open, kind, index, list]);

  if (!open) return null;

  const inferredName =
    (title && /\.[a-z0-9]{2,5}$/i.test(title) && title) ||
    (src?.split("/").pop() || "").split("?")[0] ||
    "download.jpg";

  const handleDownload = async (e) => {
    e.stopPropagation();
    if (downloading) return;
    setDownloading(true);
    try {
      const res = await fetch(src, { credentials: "omit" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      const objectUrl = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = objectUrl;
      a.download = inferredName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(objectUrl);
    } catch (err) {
      console.error("Download failed; opening in new tab as fallback", err);
      window.open(src, "_blank", "noopener,noreferrer");
    } finally {
      setDownloading(false);
    }
  };

  return (
    <div className="lightbox-overlay" role="dialog" aria-modal="true" onClick={onClose}>
      <div className="lightbox-card" onClick={(e) => e.stopPropagation()}>
        <div className="lightbox-topbar">
          <div className="lightbox-heading">
            <strong className="lightbox-title">{title || "Preview"}</strong>
            {canNavigate && (
              <span className="lightbox-count">
                {index + 1} of {count}
              </span>
            )}
          </div>
          <div className="lightbox-actions">
            {kind === "image" && (
              <button className="btn btn-light" onClick={handleDownload} disabled={downloading}>
                {downloading ? "Preparing…" : "Download"}
              </button>
            )}
            {kind === "image" && (
              <button
                className="btn btn-light"
                onClick={(e) => {
                  e.stopPropagation();
                  printImage(src, title || inferredName);
                }}
              >
                Print
              </button>
            )}
            <button
              className="btn btn-ghost"
              onClick={(e) => {
                e.stopPropagation();
                onClose();
              }}
            >
              Close
            </button>
          </div>
        </div>

        {kind === "image" ? (
          <div className="lightbox-body">
            {hasPrev && (
              <button
                type="button"
                className="lightbox-nav lightbox-nav-prev"
                aria-label="Previous photo"
                title="Previous photo"
                onClick={(e) => {
                  e.stopPropagation();
                  onStep?.(-1);
                }}
              >
                <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                  <path d="M15 5 L8 12 L15 19" />
                </svg>
              </button>
            )}

            <img className="lightbox-img" src={src} alt={title || "preview"} />

            {hasNext && (
              <button
                type="button"
                className="lightbox-nav lightbox-nav-next"
                aria-label="Next photo"
                title="Next photo"
                onClick={(e) => {
                  e.stopPropagation();
                  onStep?.(1);
                }}
              >
                <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                  <path d="M9 5 L16 12 L9 19" />
                </svg>
              </button>
            )}
          </div>
        ) : (
          <iframe title={title || "preview"} src={src} className="lightbox-iframe" />
        )}
      </div>
    </div>
  );
}

/* ---------- Tile component (image or pdf) ---------- */
function FileTile({ kind, href, fileName, onDelete, onExpand, extraAction }) {
  const isPdf = kind === "pdf";
  // A handful of legacy work orders reference image files that are no longer in
  // storage (the key is well-formed, the object just isn't there — /files 404s).
  // Without this the browser renders its broken-image glyph plus the raw alt
  // text, which looks like the page itself is broken. Show a proper placeholder
  // that keeps the tile's dimensions so the grid doesn't reflow.
  const [imgFailed, setImgFailed] = useState(false);
  return (
    <div className="tile">
      <div className="tile-media">
        {isPdf ? (
          <iframe title={fileName} src={href} className="tile-iframe" />
        ) : imgFailed ? (
          <div className="tile-missing" role="img" aria-label={`${fileName} — file unavailable`}>
            <span className="tile-missing-icon" aria-hidden="true">🖼</span>
            <span className="tile-missing-text">File unavailable</span>
          </div>
        ) : (
          <img
            src={href}
            alt={fileName}
            className="tile-img"
            onError={() => setImgFailed(true)}
          />
        )}
      </div>

      <div className="tile-name">
        <a href={href} target="__blank" rel="noopener noreferrer" title={fileName} className="link">
          {fileName}
        </a>
      </div>

      {extraAction ? <div className="tile-extra">{extraAction}</div> : null}

      <div className="tile-actions">
        <button className="btn btn-light" onClick={onExpand} style={{ flex: 1 }}>
          Expand
        </button>
        {onDelete && (
          <button className="btn btn-danger" onClick={onDelete} title="Delete" style={{ flex: "0 0 auto" }}>
            ✕
          </button>
        )}
      </div>
    </div>
  );
}

/* ---------- Notes parsing/formatting ---------- */
function parseNotesArrayOrText(raw) {
  if (!raw) return { entries: [], originalOrder: [] };
  if (Array.isArray(raw)) {
    const entries = raw.map((n, i) => ({
      text: String(n?.text ?? "").trim(),
      createdAt: n?.createdAt || n?.time || null,
      by: n?.by || n?.author || n?.user || null,
      __order: i,
    }));
    return { entries, originalOrder: entries.map((e) => e.__order) };
  }
  if (typeof raw === "string") {
    try {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) {
        const entries = arr.map((n, i) => ({
          text: String(n?.text ?? "").trim(),
          createdAt: n?.createdAt || n?.time || null,
          by: n?.by || n?.author || n?.user || null,
          __order: i,
        }));
        return { entries, originalOrder: entries.map((e) => e.__order) };
      }
    } catch {
      /* fall through */
    }
  }

  const s = String(raw);
  const lines = s.split(/\r?\n/);
  const entries = [];
  let current = null;
  const startRe = /^\[([^\]]+)\]\s*([^:]+):\s*(.*)$/;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = line.match(startRe);
    if (m) {
      if (current) entries.push({ ...current });
      current = {
        createdAt: m[1],
        by: m[2].trim(),
        text: m[3] ? m[3] : "",
        __order: entries.length,
      };
      continue;
    }
    if (/^\s*$/.test(line)) {
      if (current) {
        entries.push({ ...current });
        current = null;
      }
      continue;
    }
    if (current) current.text = (current.text ? current.text + "\n" : "") + line;
  }
  if (current) entries.push({ ...current });

  return { entries, originalOrder: entries.map((e) => e.__order) };
}

function formatNotesText(entriesInOrder) {
  return entriesInOrder
    .map((n) => {
      const ts = n.createdAt || moment().format("YYYY-MM-DD HH:mm:ss.SSS");
      const by = n.by || "system";
      const txt = (n.text || "").toString();
      return `[${ts}] ${by}: ${txt}`;
    })
    .join("\n\n");
}

/* ---------- Invoice-send email composer ----------
   One invoice selected -> the single-invoice wording from the draft (unchanged).
   Multiple selected -> pluralized subject + a bulleted list (number + amount). */
function buildInvoiceEmail(selectedIds, invoicePdfs, ctx) {
  const { firstName, siteLabel, siteAddr, draftSubject, draftBody } = ctx || {};
  const ids = selectedIds || [];
  const chosen = (invoicePdfs || []).filter((p) => ids.includes(p.id));
  if (chosen.length <= 1) {
    return { subject: draftSubject || "", body: draftBody || "" };
  }
  const money = (n) => "$" + (Number(n) || 0).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const site = siteLabel || "your project";
  const subject = `Invoices from First Class Glass & Mirror — ${site}`;
  const list = chosen.map((p) => `  • Invoice #${p.number} — ${money(p.amount)}`).join("\n");
  const body =
`Hi ${firstName || "there"},

Thank you for your business. Please find your invoices attached for the work completed${siteAddr ? ` at ${siteAddr}` : ""}:

${list}

Payment is due within 30 days of the invoice date. Please let us know if you would like to use a credit card for this payment, and we'll send you a secure payment link.

If you have any questions, feel free to reach out anytime.

Best regards,
First Class Glass & Mirror, Inc.
1513 Industrial Dr, Itasca, IL 60143
630-250-9777`;
  return { subject, body };
}

/* ---------- Simple “stacked field” wrapper ---------- */
// Additional contacts column: JSON array of { label, phone, email }.
// Normalizes every row to string fields so inputs stay controlled.
function parseExtraContacts(raw) {
  let arr = raw;
  if (!arr) return [];
  if (typeof arr === "string") {
    try { arr = JSON.parse(arr); } catch { return []; }
  }
  if (!Array.isArray(arr)) return [];
  return arr.map((c) => ({ label: c?.label || "", phone: c?.phone || "", email: c?.email || "" }));
}

function Field({ label, children, hint }) {
  return (
    <div className="wo-field">
      <div className="wo-label">{label}</div>
      <div className="wo-control">
        {children}
        {hint ? <div className="wo-hint">{hint}</div> : null}
      </div>
    </div>
  );
}
export default function ViewWorkOrder() {
  const { id } = useParams();
  const navigate = useNavigate();
  const location = useLocation();

  // ✅ Back routing: accept state: { from: "<path>" } from whichever page you came from
  const from =
    (location && location.state && typeof location.state.from === "string" && location.state.from) || "/work-orders";

  // Use replace by default so you don’t stack “back” history weirdly
  const goBack = () => navigate(from, { replace: true });

  const [workOrder, setWorkOrder] = useState(null);

  // Tech dropdown: use numeric assignedTo like WorkOrders.js
  const [techUsers, setTechUsers] = useState([]);
  const [techSaving, setTechSaving] = useState(false);
  const [localAssignedTo, setLocalAssignedTo] = useState(""); // "" or numeric string
  const [assignedTechIds, setAssignedTechIds] = useState([]); // multi-tech selection

  const [newNote, setNewNote] = useState("");
  const [showNoteInput, setShowNoteInput] = useState(false);

  const [busyReplace, setBusyReplace] = useState(false);
  const [keepOldInAttachments, setKeepOldInAttachments] = useState(true);
  const [busyPoUpload, setBusyPoUpload] = useState(false);
  const [busyOtherPdfUpload, setBusyOtherPdfUpload] = useState(false);
  const [poList, setPoList] = useState([]);
  const [linkedEstimates, setLinkedEstimates] = useState([]);
  const [linkedInvoices, setLinkedInvoices] = useState([]);
  const [estimatePdfs, setEstimatePdfs] = useState([]);
  const [busyEstimateUpload, setBusyEstimateUpload] = useState(false);
  const [estimateUploadLabel, setEstimateUploadLabel] = useState(""); // "Uploading 2 of 4…"

  // Send Estimate to Customer — compose modal + send history
  const [estSendModal, setEstSendModal] = useState(null); // null | draft-state object
  const [estimateSends, setEstimateSends] = useState([]);

  // Send Invoice to Customer — compose modal + send history (mirrors estimate-send)
  const [invSendModal, setInvSendModal] = useState(null);
  const [invoiceSends, setInvoiceSends] = useState([]);

  // Payment recording on the invoice cards. invoicePayments is keyed by invoiceId
  // so each card renders only its own history — paying one of a WO's invoices must
  // never touch the others.
  const [invoicePayments, setInvoicePayments] = useState({});
  const [payModal, setPayModal] = useState(null);   // { id, label, customer, total, outstanding }

  // QuickBooks metadata capture — folded into the Estimate + Invoice upload flows.
  // qbModal: null when closed, otherwise { docType: 'Estimate'|'Invoice', editingId|null }
  const [qbModal, setQbModal] = useState(null);
  const [qbFiles, setQbFiles] = useState([]); // one or many PDFs (multi-select upload)
  const [qbUploadLabel, setQbUploadLabel] = useState(""); // "Uploading 2 of 4…"
  const [qbForm, setQbForm] = useState({
    qbDocNumber: "",
    amount: "",
    docDate: "",
    status: "Pending",
    amountPaid: "",
    notes: "",
    termsDays: "",
    dueDate: "",
  });
  const [qbSaving, setQbSaving] = useState(false);
  const [busyImageUpload, setBusyImageUpload] = useState(false);
  const [imageUploadLabel, setImageUploadLabel] = useState(""); // "Uploading 2 of 3…"

  // Residential contract (Phase 1: draft data only; PDF + signing in later phases)
  const [residentialContract, setResidentialContract] = useState(null);
  const [contractDraft, setContractDraft] = useState({
    scopeOfWork: "",
    contractTotal: "",
    downPaymentPercent: "",
    startDate: "",
    completionDate: "",
  });
  const [contractSaving, setContractSaving] = useState(false);
  const [busySignedContract, setBusySignedContract] = useState(false);

  const [statusSaving, setStatusSaving] = useState(false);
  const [localStatus, setLocalStatus] = useState("");

  // PO supplier tracked locally for dropdown + inference
  const [poSupplier, setPoSupplier] = useState("");

  // Draw-note overrides
  const [drawNoteOverrides, setDrawNoteOverrides] = useState(new Set());

  // `items` is the set the lightbox can page through: a single entry for PDFs and
  // one-off previews, the whole section for photos opened via openPhotoLightbox.
  const [lightbox, setLightbox] = useState({ open: false, kind: "pdf", items: [], index: 0 });
  const openLightbox = (kind, src, title) =>
    setLightbox({ open: true, kind, items: [{ src, title }], index: 0 });
  // keys: the section's rel-paths, in the order they're rendered. Navigation stays
  // inside whatever list is passed, so sections never cross-mix.
  const openPhotoLightbox = (keys, startIndex, nameFor) =>
    setLightbox({
      open: true,
      kind: "image",
      items: keys.map((k, i) => ({ src: urlFor(k), title: nameFor(k, i) })),
      index: startIndex,
    });
  const closeLightbox = () => setLightbox((l) => ({ ...l, open: false }));
  // No wraparound — clamping at the ends keeps your place in a big set.
  const stepLightbox = (delta) =>
    setLightbox((l) => {
      const next = l.index + delta;
      if (!l.open || next < 0 || next >= l.items.length) return l;
      return { ...l, index: next };
    });

  // ✅ Estimate-approval prompt (when WO status -> Approved with multiple estimates)
  const [showApproveEstimateModal, setShowApproveEstimateModal] = useState(false);
  const [approveSelectedId, setApproveSelectedId] = useState(null);
  const [declineOthers, setDeclineOthers] = useState(true);

  // ✅ Inline edit mode (stacked fields)
  const [editMode, setEditMode] = useState(false);
  const [editSaving, setEditSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);

  // ✅ Quick schedule picker (view mode)
  const scheduleInputRef = useRef(null);
  const estimateFileRef = useRef(null);
  const estSendingRef = useRef(false); // synchronous lock — hard-blocks rapid double-clicks
  const invSendingRef = useRef(false);
  const [scheduleSaving, setScheduleSaving] = useState(false);
  const [quickScheduledDate, setQuickScheduledDate] = useState(""); // datetime-local value string

  // ✅ Track whether we’ve initialized the quick schedule input from backend at least once
  const quickScheduleInitializedRef = useRef(false);

  const [edit, setEdit] = useState({
    workOrderNumber: "",
    poNumber: "",
    customer: "",
    customerPhone: "",
    customerEmail: "",
    siteName: "",
    siteAddress: "",
    siteLocation: "",
    billingAddress: "",
    problemDescription: "",
    status: "",
    assignedTo: "",
    scheduledDate: "",
    poSupplier: "",
    poPickedUp: false,
    referralSource: "",
    extraContacts: [],
  });

  const patchEdit = (patch) => setEdit((e) => ({ ...e, ...patch }));

  // For safer date/time control in edit mode
  const scheduledDateInput = useMemo(() => {
    if (!edit?.scheduledDate) return "";
    return toDatetimeLocalValue(edit.scheduledDate);
  }, [edit?.scheduledDate]);

  const enterEditMode = () => {
    if (!workOrder) return;
    setEdit({
      workOrderNumber: workOrder.workOrderNumber || "",
      poNumber: displayPO(workOrder.workOrderNumber, workOrder.poNumber) || "",
      customer: workOrder.customer || "",
      customerPhone: workOrder.customerPhone || "",
      customerEmail: workOrder.customerEmail || "",
      siteName: workOrder.siteName || "",
      siteAddress: workOrder.siteAddress || "",
      siteLocation: workOrder.siteLocation || "",
      billingAddress: workOrder.billingAddress || "",
      problemDescription: workOrder.problemDescription || "",
      status: workOrder.status || "Needs to be Scheduled",
      assignedTo:
        workOrder.assignedTo === null || workOrder.assignedTo === undefined ? "" : String(workOrder.assignedTo),
      scheduledDate: workOrder.scheduledDate || "",
      poSupplier: workOrder.poSupplier || poSupplier || "",
      poPickedUp: !!workOrder.poPickedUp,
      referralSource: workOrder.referralSource || "",
      extraContacts: parseExtraContacts(workOrder.extraContacts),
    });
    setEditMode(true);
  };

  const cancelEditMode = () => {
    setEditMode(false);
    if (workOrder) {
      setLocalStatus(workOrder.status || "");
      const assignedToVal = workOrder.assignedTo ?? "";
      setLocalAssignedTo(assignedToVal === null || assignedToVal === undefined ? "" : String(assignedToVal));
      setPoSupplier(workOrder.poSupplier || "");
    }
  };

  const fetchTechUsers = async () => {
    try {
      const res = await api.get("/users", {
        params: { assignees: 1 },
        headers: authHeaders(),
      });
      const rows = Array.isArray(res.data) ? res.data : [];
      const filtered = rows.filter((u) => ALLOWED_TECH_USERNAMES.has(String(u.username || "")));
      setTechUsers(filtered);
    } catch (e) {
      console.error("Error fetching assignable tech users:", e);
      setTechUsers([]);
    }
  };

  const fetchWorkOrder = async () => {
    try {
      const response = await api.get(`/work-orders/${id}`, {
        headers: authHeaders(),
      });

      const data = response.data || null;
      setWorkOrder(data);

      setLocalStatus(data?.status || "");

      // IMPORTANT: assignedTo is numeric ID in your backend
      const assignedToVal = data?.assignedTo ?? "";
      setLocalAssignedTo(assignedToVal === null || assignedToVal === undefined ? "" : String(assignedToVal));

      // Hydrate multi-tech selection. Server attaches techIds when available;
      // fall back to the primary assignedTo so the chip UI is consistent.
      if (Array.isArray(data?.techIds) && data.techIds.length > 0) {
        setAssignedTechIds(data.techIds.map(Number));
      } else if (assignedToVal !== "" && assignedToVal != null) {
        setAssignedTechIds([Number(assignedToVal)]);
      } else {
        setAssignedTechIds([]);
      }

      // Load draw-note overrides for this WO
      setDrawNoteOverrides(loadDrawNoteOverrides(id));

      // Initialize PO supplier from backend value
      setPoSupplier(data?.poSupplier || "");

      // ✅ FIX: Initialize / refresh quick schedule field safely
      // If backend scheduledDate is in a format that doesn't parse, DO NOT overwrite the input to ""
      const parsed = toDatetimeLocalValue(data?.scheduledDate || "");

      // First load: set it once, even if blank
      if (!quickScheduleInitializedRef.current) {
        quickScheduleInitializedRef.current = true;
        setQuickScheduledDate(parsed || "");
      } else {
        // After that: only update the UI if we have a valid parsed value,
        // OR backend is truly empty (meaning schedule was cleared)
        if (parsed) {
          setQuickScheduledDate(parsed);
        } else if (!data?.scheduledDate) {
          setQuickScheduledDate("");
        }
      }
    } catch (error) {
      console.error("⚠️ Error fetching work order:", error);
    }
  };

  const fetchWorkOrderPos = async () => {
    try {
      const res = await api.get(`/work-orders/${id}/pos`, {
        headers: authHeaders(),
      });
      setPoList(Array.isArray(res.data) ? res.data : []);
    } catch (err) {
      console.error("⚠️ Error fetching PO list:", err);
      setPoList([]);
    }
  };

  const fetchLinkedEstimates = async () => {
    try {
      const res = await api.get("/estimates", { params: { workOrderId: id } });
      setLinkedEstimates(Array.isArray(res.data) ? res.data : []);
    } catch (err) {
      console.error("Error fetching linked estimates:", err);
    }
  };

  const fetchLinkedInvoices = async () => {
    try {
      const res = await api.get("/invoices", { params: { workOrderId: id } });
      setLinkedInvoices(Array.isArray(res.data) ? res.data : []);
    } catch (err) {
      console.error("Error fetching linked invoices:", err);
    }
  };

  const fetchInvoicePayments = async () => {
    try {
      const res = await api.get(`/work-orders/${id}/invoice-payments`, { headers: authHeaders() });
      const byInvoice = {};
      for (const p of Array.isArray(res.data) ? res.data : []) {
        (byInvoice[p.invoiceId] = byInvoice[p.invoiceId] || []).push(p);
      }
      setInvoicePayments(byInvoice);
    } catch (err) {
      console.error("Error fetching invoice payments:", err);
      setInvoicePayments({});
    }
  };

  // Record/delete both return the recomputed invoice + that invoice's payment list.
  // Patch just that one card in place — the other invoices on this WO are untouched.
  const onPaymentChanged = (updated, payments) => {
    if (!updated) return;
    setLinkedInvoices((prev) => prev.map((inv) => (inv.id === updated.id ? { ...inv, ...updated } : inv)));
    setInvoicePayments((prev) => ({ ...prev, [updated.id]: payments || [] }));
  };

  const fetchEstimatePdfs = async () => {
    try {
      const res = await api.get(`/work-orders/${id}/estimate-pdfs`, {
        headers: authHeaders(),
      });
      setEstimatePdfs(Array.isArray(res.data) ? res.data : []);
    } catch (err) {
      console.error("Error fetching estimate PDFs:", err);
      setEstimatePdfs([]);
    }
  };

  // NOTE: must be defined ABOVE the early `return` / load effect — the mount
  // useEffect calls it, and on the first render workOrder is null (early return),
  // so a const declared below the return would be in the TDZ when the effect fires.
  const fetchEstimateSends = async () => {
    try {
      const res = await api.get(`/work-orders/${id}/estimate-sends`, { headers: authHeaders() });
      setEstimateSends(Array.isArray(res.data) ? res.data : []);
    } catch (err) {
      console.error("Error fetching estimate sends:", err);
      setEstimateSends([]);
    }
  };

  // Also above the early return — called from the mount effect (TDZ-safe).
  const fetchInvoiceSends = async () => {
    try {
      const res = await api.get(`/work-orders/${id}/invoice-sends`, { headers: authHeaders() });
      setInvoiceSends(Array.isArray(res.data) ? res.data : []);
    } catch (err) {
      console.error("Error fetching invoice sends:", err);
      setInvoiceSends([]);
    }
  };

  // Status options differ by document type (matches the backend validation).
  const QB_STATUS_OPTS = (docType) =>
    docType === "Estimate"
      ? ["Pending", "Approved", "Declined"]
      : ["Sent", "Partial", "Paid"];

  // Open the upload (or invoice-edit) modal. Prefill amount from the WO total
  // where possible; the QuickBooks numbers are the truth, so the user can override.
  const openQbModal = (docType, doc = null) => {
    if (doc) {
      // Editing an existing uploaded invoice row
      setQbForm({
        qbDocNumber: doc.qbDocNumber || doc.invoiceNumber || "",
        amount: doc.total != null ? String(doc.total) : (doc.amount != null ? String(doc.amount) : ""),
        docDate: (doc.docDate || doc.issueDate) ? String(doc.docDate || doc.issueDate).slice(0, 10) : "",
        status: doc.status || QB_STATUS_OPTS(docType)[0],
        amountPaid: doc.amountPaid != null ? String(doc.amountPaid) : "",
        notes: doc.notes || "",
        termsDays: doc.termsDays != null ? String(doc.termsDays) : "",
        dueDate: doc.dueDate ? String(doc.dueDate).slice(0, 10) : "",
      });
      setQbModal({ docType, editingId: doc.id });
    } else {
      const prefillAmount = workOrder?.total != null ? String(workOrder.total) : "";
      setQbForm({
        qbDocNumber: "",
        amount: prefillAmount,
        docDate: "",
        status: QB_STATUS_OPTS(docType)[0],
        amountPaid: "",
        notes: "",
        termsDays: "",
        dueDate: "",
      });
      setQbModal({ docType, editingId: null });
    }
    setQbFiles([]);
  };

  const closeQbModal = () => {
    setQbModal(null);
    setQbFiles([]);
  };

  const saveQbDoc = async () => {
    if (!qbModal) return;
    setQbSaving(true);
    try {
      const isEstimate = qbModal.docType === "Estimate";

      // Edit path (invoices only): update metadata on an existing row, no file.
      if (!isEstimate && qbModal.editingId) {
        await api.put(
          `/work-orders/${id}/invoices/${qbModal.editingId}/qb`,
          {
            qbDocNumber: qbForm.qbDocNumber,
            amount: qbForm.amount === "" ? null : Number(qbForm.amount),
            docDate: qbForm.docDate || null,
            status: qbForm.status,
            amountPaid: qbForm.amountPaid === "" ? 0 : Number(qbForm.amountPaid),
            notes: qbForm.notes,
            termsDays: qbForm.termsDays === "" ? null : Number(qbForm.termsDays),
            dueDate: qbForm.dueDate || undefined,
          },
          { headers: authHeaders() }
        );
        await fetchLinkedInvoices();
        closeQbModal();
        setQbSaving(false);
        return;
      }

      // Upload path (estimate or invoice), one row per PDF.
      if (!qbFiles.length) { alert("Please choose at least one PDF file."); setQbSaving(false); return; }

      const url = isEstimate ? `/work-orders/${id}/estimate-pdfs` : `/work-orders/${id}/invoices/upload`;
      const field = isEstimate ? "estimatePdf" : "invoicePdf";
      const single = qbFiles.length === 1;
      // Metadata fields describe ONE document, so they only apply to a single-file upload.
      // For a batch, each PDF is inserted as its own row with default metadata (auto number,
      // $0) — the user fills in each via Edit afterward. Each request is independent, so no
      // one file's number/amount bleeds into another's row.
      const failed = [];
      let ok = 0;
      for (let i = 0; i < qbFiles.length; i++) {
        const file = qbFiles[i];
        if (!single) setQbUploadLabel(`Uploading ${i + 1} of ${qbFiles.length}…`);
        if (!isPdfFile(file)) {
          failed.push(`${file.name || "file " + (i + 1)} (not a PDF)`);
          continue;
        }
        try {
          const form = new FormData();
          form.append(field, file);
          if (single) {
            if (qbForm.qbDocNumber) form.append("qbDocNumber", qbForm.qbDocNumber);
            if (qbForm.amount !== "") form.append("amount", qbForm.amount);
            if (qbForm.docDate) form.append("docDate", qbForm.docDate);
            form.append("status", qbForm.status);
            if (!isEstimate && qbForm.amountPaid !== "") form.append("amountPaid", qbForm.amountPaid);
            if (qbForm.notes) form.append("notes", qbForm.notes);
            if (!isEstimate && qbForm.termsDays !== "") form.append("termsDays", qbForm.termsDays);
            if (!isEstimate && qbForm.dueDate) form.append("dueDate", qbForm.dueDate);
          }
          await api.post(url, form, {
            headers: { "Content-Type": "multipart/form-data", ...authHeaders() },
          });
          ok += 1;
        } catch (error) {
          console.error("Error uploading", file?.name, error);
          failed.push(`${file.name || "file " + (i + 1)} (${error?.response?.data?.error || "upload failed"})`);
        }
      }
      setQbUploadLabel("");

      if (isEstimate) await fetchEstimatePdfs();
      else await fetchLinkedInvoices();

      // Keep a single-file modal open on failure (preserves the old solo-upload UX);
      // for a batch, close and summarize which files failed.
      if (single && ok === 0) {
        alert(failed[0] || "Failed to save document.");
        setQbSaving(false);
        return;
      }
      if (failed.length) {
        alert(`${failed.length} file(s) were not uploaded:\n• ${failed.join("\n• ")}`);
      }
      closeQbModal();
    } catch (err) {
      console.error("Error saving QuickBooks document:", err);
      alert(err?.response?.data?.error || "Failed to save document.");
    } finally {
      setQbUploadLabel("");
      setQbSaving(false);
    }
  };

  // Remove an uploaded QB invoice (row + stored PDF)
  const deleteUploadedInvoice = async (invId) => {
    if (!window.confirm("Remove this invoice? This cannot be undone.")) return;
    try {
      await api.delete(`/work-orders/${id}/invoices/${invId}`, { headers: authHeaders() });
      setLinkedInvoices((prev) => prev.filter((inv) => inv.id !== invId));
    } catch (err) {
      console.error("Error deleting invoice:", err);
      alert(err?.response?.data?.error || "Failed to delete invoice.");
    }
  };

  const fetchResidentialContract = async () => {
    try {
      const res = await api.get(`/work-orders/${id}/residential-contract`, {
        headers: authHeaders(),
      });
      const row = res.data || null;
      setResidentialContract(row);
      setContractDraft({
        scopeOfWork: row?.scopeOfWork ?? "",
        contractTotal:
          row?.contractTotal != null && row.contractTotal !== ""
            ? String(row.contractTotal)
            : "",
        downPaymentPercent:
          row?.downPaymentPercent != null && row.downPaymentPercent !== ""
            ? String(row.downPaymentPercent)
            : "100",
        startDate: row?.startDate ? String(row.startDate).slice(0, 10) : "",
        completionDate: row?.completionDate ? String(row.completionDate).slice(0, 10) : "",
      });
    } catch (err) {
      console.error("Error fetching residential contract:", err);
      setResidentialContract(null);
    }
  };

  const saveResidentialContract = async () => {
    setContractSaving(true);
    try {
      const payload = {
        scopeOfWork: contractDraft.scopeOfWork || null,
        contractTotal: contractDraft.contractTotal === "" ? null : Number(contractDraft.contractTotal),
        downPaymentPercent:
          contractDraft.downPaymentPercent === "" ? null : Number(contractDraft.downPaymentPercent),
        startDate: contractDraft.startDate || null,
        completionDate: contractDraft.completionDate || null,
      };
      const res = await api.put(`/work-orders/${id}/residential-contract`, payload, {
        headers: authHeaders(),
      });
      setResidentialContract(res.data || null);
    } catch (err) {
      console.error("Error saving residential contract:", err);
      alert(err?.response?.data?.error || "Failed to save residential contract.");
    } finally {
      setContractSaving(false);
    }
  };

  const regenerateContract = async () => {
    setContractSaving(true);
    try {
      const res = await api.post(
        `/work-orders/${id}/residential-contract/generate`,
        {},
        { headers: authHeaders() }
      );
      if (res.data?.contract) setResidentialContract(res.data.contract);
      else await fetchResidentialContract();
    } catch (err) {
      console.error("Error generating residential contract PDF:", err);
      alert(err?.response?.data?.error || "Failed to generate contract PDF.");
    } finally {
      setContractSaving(false);
    }
  };

  const sendContractForSignature = async () => {
    const defaultEmail = workOrder?.customerEmail || "";
    const email = window.prompt(
      "Send the contract to this email for signature:",
      defaultEmail
    );
    if (email === null) return; // cancelled
    const recipientEmail = email.trim();
    if (!recipientEmail) { alert("An email address is required."); return; }
    setContractSaving(true);
    try {
      const res = await api.post(
        `/work-orders/${id}/residential-contract/send`,
        { recipientEmail },
        { headers: authHeaders() }
      );
      if (res.data?.contract) setResidentialContract(res.data.contract);
      else await fetchResidentialContract();
      alert(`Contract sent to ${res.data?.sentTo || recipientEmail} for signature.`);
    } catch (err) {
      console.error("Error sending contract for signature:", err);
      alert(err?.response?.data?.error || "Failed to send contract for signature.");
    } finally {
      setContractSaving(false);
    }
  };

  useEffect(() => {
    // Reset init state when id changes
    quickScheduleInitializedRef.current = false;
    setQuickScheduledDate("");

    fetchWorkOrder();
    fetchWorkOrderPos();
    fetchLinkedEstimates();
    fetchLinkedInvoices();
    fetchEstimatePdfs();
    fetchEstimateSends();
    fetchInvoiceSends();
    fetchInvoicePayments();
    fetchResidentialContract();
    fetchTechUsers();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  const { entries: parsedNotes } = useMemo(() => {
    // Prefer the row-based notes (from work_order_notes) which carry a real id
    // for per-note delete. Fall back to parsing the legacy blob if absent.
    if (Array.isArray(workOrder?.notesRows)) {
      const entries = workOrder.notesRows.map((r, i) => ({
        id: r.id,
        text: String(r.noteText ?? "").trim(),
        createdAt: r.createdAt || null,
        by: r.author || null,
        __order: i,
      }));
      return { entries };
    }
    const raw = workOrder?.notes ?? null;
    return parseNotesArrayOrText(raw);
  }, [workOrder]);

  const displayNotes = useMemo(() => {
    const withSortKey = parsedNotes.map((n, i) => ({
      ...n,
      __idx: i,
      __t: n.createdAt ? Date.parse(n.createdAt) || 0 : 0,
    }));
    return withSortKey.sort((a, b) => b.__t - a.__t);
  }, [parsedNotes]);

  // ✅ Most recent notes for the top "Details" section
  const recentNotes = useMemo(() => {
    return (displayNotes || []).slice(0, 3);
  }, [displayNotes]);

  // ✅ View-mode quick schedule save (also sets status -> Scheduled)
  const saveQuickSchedule = async (datetimeLocalVal) => {
    if (scheduleSaving) return;

    const val = (datetimeLocalVal || "").trim();

    // Allow clearing schedule by deleting the value
    if (!val) {
      setScheduleSaving(true);
      try {
        const form = new FormData();
        form.append("scheduledDate", "");
        await api.put(`/work-orders/${id}/edit`, form, {
          headers: { "Content-Type": "multipart/form-data", ...authHeaders() },
        });

        // Immediately reflect cleared state locally to prevent flicker
        setQuickScheduledDate("");
        await fetchWorkOrder();
      } catch (err) {
        console.error("⚠️ Error clearing schedule:", err);
        alert(err?.response?.data?.error || "Failed to clear scheduled date.");
      } finally {
        setScheduleSaving(false);
      }
      return;
    }

    setScheduleSaving(true);
    try {
      // ✅ FIX: Send MySQL-friendly string instead of ISO Zulu
      const mysql = datetimeLocalToMySQL(val);
      if (!mysql) throw new Error("Invalid date/time selected.");

      const form = new FormData();
      form.append("scheduledDate", mysql);

      // ✅ If you set a scheduled date, force status to Scheduled (unless Completed)
      const current = (workOrder?.status || localStatus || "").trim();
      const shouldForceScheduled = current !== "Completed";
      if (shouldForceScheduled) form.append("status", "Scheduled");

      await api.put(`/work-orders/${id}/edit`, form, {
        headers: { "Content-Type": "multipart/form-data", ...authHeaders() },
      });

      // ✅ Keep what user chose in the input immediately (prevents “snap back”)
      setQuickScheduledDate(val);

      await fetchWorkOrder();
    } catch (err) {
      console.error("⚠️ Error saving scheduled date:", err);
      alert(err?.response?.data?.error || err?.message || "Failed to save scheduled date.");

      // Revert UI to last known saved value (from workOrder)
      const revert = toDatetimeLocalValue(workOrder?.scheduledDate || "");
      if (revert || !workOrder?.scheduledDate) setQuickScheduledDate(revert || "");
    } finally {
      setScheduleSaving(false);
    }
  };

  /* ---------- Print to Quote: ask about photos each time ----------
     These hooks MUST stay above the `if (!workOrder) return` below: putting them
     after it makes the hook count change once the work order loads, which React
     rejects outright. handlePrintToQuote is referenced only inside the click
     handler, so its later `const` declaration is already initialised by then. */
  /* ---------- Print to Quote: ask about photos each time ---------- */
  const [quoteChooserOpen, setQuoteChooserOpen] = useState(false);
  const withPhotosBtnRef = useRef(null);

  // Esc closes the chooser without printing anything.
  useEffect(() => {
    if (!quoteChooserOpen) return;
    const onKey = (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setQuoteChooserOpen(false);
      }
    };
    document.addEventListener("keydown", onKey);
    // "With Photos" matches today's behaviour, so it takes focus — Enter repeats
    // what the button has always done.
    const t = setTimeout(() => withPhotosBtnRef.current?.focus(), 0);
    return () => {
      document.removeEventListener("keydown", onKey);
      clearTimeout(t);
    };
  }, [quoteChooserOpen]);

  const chooseQuotePhotos = (includePhotos) => {
    setQuoteChooserOpen(false);
    handlePrintToQuote(includePhotos);
  };

  if (!workOrder) {
    return (
      <div className="view-container">
        <p className="loading-text">Loading work order details…</p>
      </div>
    );
  }

  // (Part 3 continues from here...)
  const {
    workOrderNumber,
    poNumber,
    customer,
    siteLocation,
    siteAddress,
    billingAddress,
    problemDescription,
    scheduledDate,
    pdfPath,
    photoPath,
    customerPhone,
    customerEmail,
    extraContacts,
    estimatePdfPath,
    poPdfPath,
    poSupplier: woPoSupplier,
    poPickedUp,
    referralSource,
    id: woId,
  } = workOrder;

  const extraContactsList = parseExtraContacts(extraContacts);

  const cleanedPo = displayPO(workOrderNumber, poNumber);
  const cleanedWo = displayWO(workOrderNumber);

  // Aggregated PO numbers display: prefer backend-provided, else build from poList
  const allPoDisplay = workOrder?.allPoNumbersFormatted
    || poList.filter(p => p.poNumber).map(p => `#${p.poNumber}`).join(', ')
    || (cleanedPo ? `#${cleanedPo}` : '');

  const signedHref = pdfPath ? pdfThumbUrl(pdfPath) : null;
  const estimateHref = estimatePdfPath ? pdfThumbUrl(estimatePdfPath) : null;
  const poHref = poPdfPath ? pdfThumbUrl(poPdfPath) : null;

  const attachments = (photoPath || "")
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);

  const otherPdfAttachments = attachments
    .filter(isPdfKey)
    .filter((p) => p !== pdfPath && p !== estimatePdfPath && p !== poPdfPath);

  const allImageAttachments = attachments.filter(isImageKey);

  // Determine draw notes using overrides first, then weak filename heuristic
  const isDrawNote = (key) => drawNoteOverrides.has(key) || isLikelyDrawNoteByName(key);
  const drawNoteImages = allImageAttachments.filter((k) => isDrawNote(k));
  const photoImages = allImageAttachments.filter((k) => !isDrawNote(k));

  // Photos captured while the work order was being created ("before" photos) get
  // their own section. The backend returns the subset of photoPath tagged 'before';
  // anything untagged — every photo predating this feature, every ViewWorkOrder
  // upload, every field-app upload — stays in general Image Attachments.
  const beforeKeySet = new Set(
    Array.isArray(workOrder?.beforePhotoKeys) ? workOrder.beforePhotoKeys : []
  );
  const beforePhotoImages = photoImages.filter((k) => beforeKeySet.has(k));
  const generalPhotoImages = photoImages.filter((k) => !beforeKeySet.has(k));


  // ✅ Date Created (robust field fallbacks)
  const createdRaw =
    workOrder?.createdAt ??
    workOrder?.created_at ??
    workOrder?.dateCreated ??
    workOrder?.createdDate ??
    workOrder?.createdOn ??
    null;

  const createdDisplay =
    createdRaw && moment(createdRaw).isValid() ? moment(createdRaw).format("YYYY-MM-DD HH:mm") : "—";

  const LOGO_URL = `${window.location.origin}/fcg-logo.png`;
  const safe = (x) =>
    (x ?? "")
      .toString()
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");

  const buildIdBlock = (agreementNo) => {
    return `
      <div class="idbox">
        <div><b>PO #:</b> ${safe(agreementNo || "")}</div>
        <div><b>WO #:</b> ${safe(cleanedWo)}</div>
        <div><b>Date:</b> ____/____/____</div>
      </div>
    `;
  };

  /* ---------------- PRINT: Work Order ---------------- */
  const handlePrint = () => {
    const siteDisplayName = (siteLocation || customer || "").trim();
    const siteAddr = (siteAddress || "").trim();
    const agreementNo = cleanedPo || id;

    const html = `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>Work Order ${safe(agreementNo)}</title>
  <style>
    @page { size: Letter; margin: 0.5in; }
    * { box-sizing: border-box; }
    body { font-family: Arial, Helvetica, "Segoe UI", Roboto, sans-serif; color: #000; -webkit-print-color-adjust: exact; }
    .sheet { width: 100%; max-width: 8.5in; margin: 0 auto; page-break-inside: avoid; }
    .hdr { display: grid; grid-template-columns: 120px 1fr 260px; align-items: start; column-gap: 12px; }
    .logo { width: 100%; height: auto; }
    .company h1 { margin: 0; font-size: 18px; font-weight: 700; }
    .company .addr { margin-top: 2px; font-size: 10px; line-height: 1.2; }
    .idbox { border: 2px solid #000; padding: 10px; font-size: 12px; line-height: 1.35; }
    .idbox div { margin: 2px 0; }
    .title { margin-top: 8px; font-size: 18px; font-weight: 700; text-transform: uppercase; border-bottom: 2px solid #000; display: inline-block; padding-bottom: 2px; }
    .spacer-8 { height: 8px; }
    table { border-collapse: collapse; width: 100%; }
    .two-col th, .two-col td { border: 1px solid #000; font-size: 11px; padding: 6px 8px; vertical-align: middle; }
    .two-col th { background: #fff; font-weight: 700; text-transform: uppercase; }
    .label { width: 18%; }
    .desc-title { border: 1px solid #000; border-bottom: none; padding: 6px 8px; font-size: 11px; font-weight: 700; text-align: left; }
    .desc-box { border: 1px solid #000; height: 6.0in; padding: 10px; white-space: pre-wrap; font-size: 12px; overflow: hidden; }
    .auth-title { text-align: center; font-size: 12px; font-weight: 700; margin-top: 6px; }
    .auth-note { font-size: 8.5px; text-align: center; margin-top: 4px; }
    .sign-row { display: grid; grid-template-columns: 1fr 160px; gap: 16px; margin-top: 10px; align-items: end; }
    .sign-line { border-bottom: 1px solid #000; height: 16px; }
    .sign-label { font-size: 10px; margin-top: 2px; }
    .fine { font-size: 8px; color: #000; margin-top: 6px; text-align: left; }
  </style>
</head>
<body>
  <div class="sheet">
    <div class="hdr">
      <img class="logo" src="${safe(LOGO_URL)}" alt="First Class Glass logo" />
      <div class="company">
        <h1>First Class Glass &amp; Mirror, INC.</h1>
        <div class="addr">
          1513 Industrial Dr, Itasca, Illinois 60143 • 630-250-9777<br/>
          FCG@FirstClassGlassMirror.com
        </div>
        <div class="title">Work Order</div>
      </div>
      ${buildIdBlock(agreementNo)}
    </div>

    <div class="spacer-8"></div>

    <table class="two-col">
      <tr>
        <th colspan="2">Agreement Submitted To:</th>
        <th colspan="2">Work To Be Performed At:</th>
      </tr>
      <tr>
        <th class="label">Name</th>
        <td>${safe(customer || "")}</td>
        <th class="label">Name</th>
        <td>${safe(siteDisplayName)}</td>
      </tr>
      <tr>
        <th class="label">Address</th>
        <td><pre style="margin:0;white-space:pre-wrap">${safe(billingAddress || "")}</pre></td>
        <th class="label">Address</th>
        <td><pre style="margin:0;white-space:pre-wrap">${safe(siteAddr)}</pre></td>
      </tr>
      <tr>
        <th class="label">Phone</th>
        <td>${safe(customerPhone || "")}</td>
        <th class="label">Phone</th>
        <td></td>
      </tr>
    </table>

    <div class="desc-title">Problem Description: ${safe(problemDescription || "")}</div>
    <div class="desc-box"></div>

    <div class="auth-title">AUTHORIZATION TO PAY</div>
    <div class="auth-note">
      I ACKNOWLEDGE RECEIPT OF GOODS AND SERVICES REQUESTED AND THAT ALL
      SERVICES WERE PERFORMED IN A PROFESSIONAL MANNER TO MY COMPLETE
      SATISFACTION. I UNDERSTAND THAT I AM PERSONALLY RESPONSIBLE FOR PAYMENT.
    </div>

    <div class="sign-row">
      <div>
        <div class="sign-line"></div>
        <div class="sign-label">Customer Signature:</div>
      </div>
      <div>
        <div class="sign-line"></div>
        <div class="sign-label">Date:</div>
      </div>
    </div>

    <div class="fine">
      NOTE: A $25 SERVICE CHARGE WILL BE ASSESSED FOR ANY CHECKS RETURNED. PAST
      DUE ACCOUNTS ARE SUBJECT TO 5% PER MONTH FINANCE CHARGE.
    </div>
  </div>
  <script>
    window.onload = function() { setTimeout(function(){ window.print(); window.close(); }, 150); };
  </script>
</body>
</html>`;

    const w = window.open("", "_blank", "width=1000,height=1200");
    if (!w) {
      alert("Popup blocked. Please allow popups to print.");
      return;
    }
    w.document.open();
    w.document.write(html);
    w.document.close();
  };

  /* ---------------- PRINT: To Quote ---------------- */
  // includePhotos: whether the job-site photo pages are appended. Draw notes are
  // a separate section and always print — they're sketch/measurement pages, not
  // "photos" in the sense this toggle is about.
  const handlePrintToQuote = (includePhotos = true) => {
    const siteDisplayName = (siteLocation || customer || "").trim();
    const siteAddr = (siteAddress || "").trim();
    const agreementNo = cleanedPo || id;

    const notesText = (displayNotes || [])
      .slice()
      .reverse()
      .map((n) => {
        const ts = n.createdAt ? fmtNoteTime(n.createdAt) : "";
        const by = n.by ? ` — ${n.by}` : "";
        return `${ts}${by}\n${n.text || ""}`.trim();
      })
      .filter(Boolean)
      .join("\n\n--------------------------------\n\n");

    const photos = photoImages || [];
    const draws = drawNoteImages || [];

    const photoPages = !includePhotos
      ? ""
      : photos
          .map((k, idx) => {
            const src = urlFor(k);
            const name = fileNameFromKey(k);
            return `
          <div class="page">
            <div class="page-hdr">
              <div><b>Work Order:</b> ${safe(cleanedWo)} &nbsp;&nbsp; <b>PO #:</b> ${safe(agreementNo)}</div>
              <div class="small">${safe(name || `photo-${idx + 1}`)}</div>
            </div>
            <div class="imgwrap">
              <img src="${safe(src)}" alt="${safe(name)}" />
            </div>
          </div>
        `;
          })
          .join("");

    const drawPages = draws
      .map((k, idx) => {
        const src = urlFor(k);
        const name = fileNameFromKey(k);
        return `
          <div class="page">
            <div class="page-hdr">
              <div><b>Draw Note</b> — <b>WO #:</b> ${safe(cleanedWo)} &nbsp;&nbsp; <b>PO #:</b> ${safe(agreementNo)}</div>
              <div class="small">${safe(name || `draw-${idx + 1}`)}</div>
            </div>
            <div class="imgwrap">
              <img src="${safe(src)}" alt="${safe(name)}" />
            </div>
          </div>
        `;
      })
      .join("");

    // Everything after the cover sheet. Drives both the cover's page break and
    // the fine-print summary, so excluding photos can't leave the cover
    // promising pages that aren't there or trailing a blank sheet.
    const pagesHtml = `${drawPages}${photoPages}`;
    const hasFollowingPages = pagesHtml.trim().length > 0;

    const includedBits = ["Cover", "Notes"];
    if (draws.length) includedBits.push("Draw Notes (1/page)");
    if (includePhotos && photos.length) includedBits.push("Photos (1/page)");
    const fineText = `This packet prints: ${includedBits.join(" + ")}.`;

    const html = `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>Print To Quote ${safe(agreementNo)}</title>
  <style>
    @page { size: Letter; margin: 0.5in; }
    * { box-sizing: border-box; }
    body { font-family: Arial, Helvetica, "Segoe UI", Roboto, sans-serif; color: #000; -webkit-print-color-adjust: exact; }
    .sheet { width: 100%; max-width: 8.5in; margin: 0 auto; }
    .cover { page-break-after: always; }
    .hdr { display: grid; grid-template-columns: 120px 1fr 260px; align-items: start; column-gap: 12px; }
    .logo { width: 100%; height: auto; }
    .company h1 { margin: 0; font-size: 18px; font-weight: 700; }
    .company .addr { margin-top: 2px; font-size: 10px; line-height: 1.2; }
    .idbox { border: 2px solid #000; padding: 10px; font-size: 12px; line-height: 1.35; }
    .idbox div { margin: 2px 0; }
    .title { margin-top: 8px; font-size: 18px; font-weight: 700; text-transform: uppercase; border-bottom: 2px solid #000; display: inline-block; padding-bottom: 2px; }
    .spacer-8 { height: 8px; }

    table { border-collapse: collapse; width: 100%; }
    .two-col th, .two-col td { border: 1px solid #000; font-size: 11px; padding: 6px 8px; vertical-align: middle; }
    .two-col th { background: #fff; font-weight: 700; text-transform: uppercase; }
    .label { width: 18%; }

    .section-title { margin: 12px 0 6px 0; font-size: 12px; font-weight: 700; text-transform: uppercase; }
    .box { border: 1px solid #000; padding: 10px; white-space: pre-wrap; font-size: 11.5px; }
    .box.notes { min-height: 2.0in; }
    .box.problem { min-height: 1.2in; }

    /* One image per sheet. page-break-inside guards against a renderer trying to
       flow the image across sheets; .imgwrap is already height-capped below. */
    .page { page-break-after: always; page-break-inside: avoid; break-inside: avoid; }
    /* :last-of-type, NOT :last-child — the trailing print script element is
       body's real last child, so the old :last-child never matched and every
       run emitted a trailing blank sheet.
       (Deliberately not spelling that tag out literally here: a script tag
       written inside this style block trips naive HTML parsers downstream.) */
    .page:last-of-type { page-break-after: auto; }
    .imgwrap, .imgwrap img { page-break-inside: avoid; break-inside: avoid; }
    .page-hdr { display: flex; justify-content: space-between; align-items: baseline; gap: 10px; margin-bottom: 8px; border-bottom: 2px solid #000; padding-bottom: 6px; }
    .page-hdr .small { font-size: 10px; color: #222; max-width: 60%; text-align: right; word-break: break-all; }
    .imgwrap { width: 100%; height: calc(11in - 1in - 40px); display: flex; align-items: center; justify-content: center; }
    .imgwrap img { max-width: 100%; max-height: 100%; object-fit: contain; }

    .fine { font-size: 8px; margin-top: 10px; }
  </style>
</head>
<body>

  <div class="sheet${hasFollowingPages ? " cover" : ""}">
    <div class="hdr">
      <img class="logo" src="${safe(LOGO_URL)}" alt="First Class Glass logo" />
      <div class="company">
        <h1>First Class Glass &amp; Mirror, INC.</h1>
        <div class="addr">
          1513 Industrial Dr, Itasca, Illinois 60143 • 630-250-9777<br/>
          FCG@FirstClassGlassMirror.com
        </div>
        <div class="title">Print To Quote</div>
      </div>
      ${buildIdBlock(agreementNo)}
    </div>

    <div class="spacer-8"></div>

    <table class="two-col">
      <tr>
        <th colspan="2">Agreement Submitted To:</th>
        <th colspan="2">Work To Be Performed At:</th>
      </tr>
      <tr>
        <th class="label">Name</th>
        <td>${safe(customer || "")}</td>
        <th class="label">Name</th>
        <td>${safe(siteDisplayName)}</td>
      </tr>
      <tr>
        <th class="label">Address</th>
        <td><pre style="margin:0;white-space:pre-wrap">${safe(billingAddress || "")}</pre></td>
        <th class="label">Address</th>
        <td><pre style="margin:0;white-space:pre-wrap">${safe(siteAddr)}</pre></td>
      </tr>
      <tr>
        <th class="label">Phone</th>
        <td>${safe(customerPhone || "")}</td>
        <th class="label">Phone</th>
        <td></td>
      </tr>
    </table>

    <div class="section-title">Problem Description</div>
    <div class="box problem">${safe(problemDescription || "")}</div>

    <div class="section-title">Notes</div>
    <div class="box notes">${safe(notesText || "No notes.")}</div>

    <div class="fine">${safe(fineText)}</div>
  </div>

  ${pagesHtml}

  <script>
    window.onload = function() {
      setTimeout(function(){ window.print(); window.close(); }, 700);
    };
  </script>
</body>
</html>`;

    const w = window.open("", "_blank", "width=1000,height=1200");
    if (!w) {
      alert("Popup blocked. Please allow popups to print.");
      return;
    }
    w.document.open();
    w.document.write(html);
    w.document.close();
  };

  /* ---------------- EDIT SAVE ---------------- */
  const handleSaveEdits = async () => {
    if (editSaving) return;
    setEditSaving(true);

    try {
      const form = new FormData();

      // Core fields
      form.append("workOrderNumber", (edit.workOrderNumber || "").trim());
      form.append("poNumber", (edit.poNumber || "").trim()); // backend stores it; legacy hide handled in UI
      form.append("customer", (edit.customer || "").trim());
      form.append("customerPhone", (edit.customerPhone || "").trim());
      form.append("customerEmail", (edit.customerEmail || "").trim());
      form.append(
        "extraContacts",
        JSON.stringify(
          (edit.extraContacts || []).filter((c) => (c.phone || "").trim() || (c.email || "").trim())
        )
      );

      // Location set (legacy + explicit)
      form.append("siteName", (edit.siteName || "").trim());
      form.append("siteAddress", (edit.siteAddress || "").trim());
      form.append("siteLocation", (edit.siteLocation || "").trim());

      // Billing
      form.append("billingAddress", (edit.billingAddress || "").trim());

      // Problem
      form.append("problemDescription", (edit.problemDescription || "").trim());

      // Status / Assign / Schedule
      form.append("status", edit.status || "Needs to be Scheduled");
      form.append("assignedTo", edit.assignedTo || "");

      // ✅ FIX: send MySQL-friendly datetime if using datetime-local
      if ((edit.scheduledDate || "").includes("T")) {
        const mysql = datetimeLocalToMySQL(edit.scheduledDate);
        form.append("scheduledDate", mysql || "");
      } else {
        form.append("scheduledDate", edit.scheduledDate || "");
      }

      // Purchase order fields
      form.append("poSupplier", edit.poSupplier || "");
      form.append("poPickedUp", edit.poPickedUp ? "1" : "0");

      // Referral source — how the job came to us
      form.append("referralSource", (edit.referralSource || "").trim());

      await api.put(`/work-orders/${id}/edit`, form, {
        headers: { "Content-Type": "multipart/form-data", ...authHeaders() },
      });

      setEditMode(false);
      await fetchWorkOrder();
    } catch (err) {
      console.error("⚠️ Error saving edits:", err?.response || err);
      alert(err?.response?.data?.error || "Error saving changes. See console.");
    } finally {
      setEditSaving(false);
    }
  };

  /* ---------------- DELETE (robust multi-strategy) ---------------- */
  const handleDeleteWorkOrder = async () => {
    if (deleting) return;
    if (!window.confirm("Delete this work order? This cannot be undone.")) return;

    setDeleting(true);

    const showErr = (err, label) => {
      const status = err?.response?.status;
      const msg = err?.response?.data?.error || err?.response?.data?.message || err?.message || "Unknown error";
      console.error(`❌ ${label} failed`, { status, msg, err });
      return { status, msg };
    };

    try {
      await api.delete(`/work-orders/${id}`, { headers: authHeaders() });
      goBack();
      return;
    } catch (e1) {
      showErr(e1, "DELETE /work-orders/:id");
    }

    try {
      await api.post(`/work-orders/${id}?_method=DELETE`, null, { headers: authHeaders() });
      goBack();
      return;
    } catch (e2) {
      showErr(e2, "POST /work-orders/:id?_method=DELETE");
    }

    try {
      await api.post(`/work-orders/${id}/delete`, null, { headers: authHeaders() });
      goBack();
      return;
    } catch (e3) {
      showErr(e3, "POST /work-orders/:id/delete");
    }

    try {
      await api.delete(`/work-orders`, {
        data: { id, purgeFiles: true },
        headers: { "Content-Type": "application/json", ...authHeaders() },
      });
      goBack();
      return;
    } catch (e4) {
      const { status, msg } = showErr(e4, "DELETE /work-orders { id }");
      alert(`Failed to delete (status ${status ?? "?"}). ${msg}. See console for details.`);
    } finally {
      setDeleting(false);
    }
  };

  /* ---------- Upload helpers ---------- */
  const handleReplacePdfUpload = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (!isPdfFile(file)) {
      alert("Please choose a PDF file.");
      e.target.value = "";
      return;
    }
    setBusyReplace(true);
    try {
      const form = new FormData();
      form.append("pdf", file);
      form.append("replacePdf", "1");
      if (keepOldInAttachments) {
        form.append("keepOldPdfInAttachments", "1");
        form.append("keepOldInAttachments", "1");
      }
      await api.put(`/work-orders/${id}/edit`, form, {
        headers: { "Content-Type": "multipart/form-data", ...authHeaders() },
      });
      await fetchWorkOrder();
      alert("PDF replaced successfully.");
    } catch (error) {
      console.error("⚠️ Error replacing PDF:", error);
      alert(error?.response?.data?.error || "Failed to replace PDF.");
    } finally {
      setBusyReplace(false);
      e.target.value = "";
    }
  };

  // Residential WOs: "Upload Signed PDF" attaches the signed CONTRACT (stored on the
  // contract row as signedPdfPath + status Signed), which the resolver serves as the
  // WO sign-off document. Non-residential keeps handleReplacePdfUpload (pdfPath).
  const handleUploadSignedContract = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (!isPdfFile(file)) {
      alert("Please choose a PDF file.");
      e.target.value = "";
      return;
    }
    setBusySignedContract(true);
    try {
      const form = new FormData();
      form.append("pdf", file);
      const res = await api.post(`/work-orders/${id}/residential-contract/upload-signed`, form, {
        headers: { "Content-Type": "multipart/form-data", ...authHeaders() },
      });
      if (res.data?.contract) setResidentialContract(res.data.contract);
      await fetchWorkOrder();
      alert("Signed contract uploaded.");
    } catch (error) {
      console.error("⚠️ Error uploading signed contract:", error);
      alert(error?.response?.data?.error || "Failed to upload signed contract.");
    } finally {
      setBusySignedContract(false);
      e.target.value = "";
    }
  };


  // Estimate upload = plain file picker, no QB metadata modal. POSTs the PDF
  // straight to the estimate-pdf route (status defaults to Pending; per-card
  // dropdown handles Approved/Declined later).
  const handleAddEstimatePdf = async (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = ""; // reset early so re-picking the same files re-fires
    if (!files.length) return;

    setBusyEstimateUpload(true);
    const failed = [];
    // Sequential — one request per file (route inserts one estimate row per PDF).
    // A bad file is skipped; the batch continues.
    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      setEstimateUploadLabel(`Uploading ${i + 1} of ${files.length}…`);
      if (!isPdfFile(file)) {
        failed.push(`${file.name || "file " + (i + 1)} (not a PDF)`);
        continue;
      }
      try {
        const form = new FormData();
        form.append("estimatePdf", file);
        await api.post(`/work-orders/${id}/estimate-pdfs`, form, {
          headers: { "Content-Type": "multipart/form-data", ...authHeaders() },
        });
      } catch (error) {
        console.error("⚠️ Error uploading Estimate PDF:", file?.name, error);
        failed.push(`${file.name || "file " + (i + 1)} (${error?.response?.data?.error || "upload failed"})`);
      }
    }
    setEstimateUploadLabel("");
    setBusyEstimateUpload(false);
    await fetchEstimatePdfs(); // refresh once after the whole batch
    if (failed.length) {
      alert(`${failed.length} file(s) were not uploaded:\n• ${failed.join("\n• ")}`);
    }
  };

  // Open the "Send to Customer" compose modal, preselecting the clicked estimate PDF.
  const openEstimateSend = async (preselectPdfId) => {
    try {
      const res = await api.get(`/work-orders/${id}/estimate-send/draft`, { headers: authHeaders() });
      const d = res.data || {};
      const estIds = Array.isArray(d.estimatePdfs) ? d.estimatePdfs.map((e) => e.id) : [];
      const selectedEst = preselectPdfId && estIds.includes(preselectPdfId)
        ? [preselectPdfId]
        : (estIds.length === 1 ? [estIds[0]] : (preselectPdfId ? [preselectPdfId] : []));
      // Exclude draw notes (sketch images) from the photo picker — only real photos.
      // Reuses the same isDrawNote logic (overrides + filename heuristic) as the rest of the page.
      const photos = (d.photos || []).filter((p) => !(p.key && isDrawNote(p.key)));
      setEstSendModal({
        to: d.to || "",
        subject: d.subject || "",
        body: d.body || "",
        estimatePdfs: d.estimatePdfs || [],
        photos,
        hasSignoff: !!d.hasSignoff,
        signoffName: d.signoffName || null,
        selectedEst,                                  // estimate PDF ids (checked)
        selectedPhotos: photos.map((p) => p.id),      // all photos checked by default
        includeSignoff: !!d.hasSignoff,               // sign-off sheet checked by default (if one exists)
        sending: false,
      });
    } catch (err) {
      console.error("Error building estimate draft:", err);
      alert(err?.response?.data?.error || "Failed to open estimate composer.");
    }
  };

  const closeEstimateSend = () => setEstSendModal(null);

  const toggleInArray = (arr, val) =>
    arr.includes(val) ? arr.filter((x) => x !== val) : [...arr, val];

  const sendEstimateEmail = async () => {
    // Synchronous ref lock: refs update immediately (unlike async setState), so
    // two rapid clicks in the same tick can't both pass this guard -> one POST.
    if (estSendingRef.current) return;
    if (!estSendModal || estSendModal.sending) return;
    const emailOk = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test((estSendModal.to || "").trim());
    if (!emailOk) { alert("Please enter a valid customer email."); return; }
    estSendingRef.current = true;
    setEstSendModal((m) => ({ ...m, sending: true }));
    try {
      const res = await api.post(
        `/work-orders/${id}/estimate-send`,
        {
          to: estSendModal.to.trim(),
          subject: estSendModal.subject,
          body: estSendModal.body,
          estimatePdfIds: estSendModal.selectedEst,
          photoIds: estSendModal.selectedPhotos,
          includeSignoff: estSendModal.includeSignoff,
        },
        { headers: authHeaders() }
      );
      const sentTo = res.data?.sentTo || estSendModal.to.trim();
      setEstSendModal(null);
      await fetchEstimateSends();
      await fetchWorkOrder(); // refresh estimateSentAt
      alert(`Estimate sent to ${sentTo}.`);
    } catch (err) {
      console.error("Error sending estimate:", err);
      alert(err?.response?.data?.error || "Failed to send estimate.");
      setEstSendModal((m) => (m ? { ...m, sending: false } : m));
    } finally {
      estSendingRef.current = false;
    }
  };

  // ─── Invoice send (mirrors estimate send; pre-checks invoice PDF + sign-off + photos) ───
  const openInvoiceSend = async (preselectInvId) => {
    try {
      const res = await api.get(`/work-orders/${id}/invoice-send/draft`, { headers: authHeaders() });
      const d = res.data || {};
      const invIds = Array.isArray(d.invoicePdfs) ? d.invoicePdfs.map((e) => e.id) : [];
      const selectedInv = preselectInvId && invIds.includes(preselectInvId)
        ? [preselectInvId]
        : (invIds.length === 1 ? [invIds[0]] : (preselectInvId ? [preselectInvId] : []));
      // Exclude draw notes from the photo picker — only real photos (same logic as the page).
      const photos = (d.photos || []).filter((p) => !(p.key && isDrawNote(p.key)));
      const composeCtx = {
        firstName: d.firstName, siteLabel: d.siteLabel, siteAddr: d.siteAddr,
        draftSubject: d.subject || "", draftBody: d.body || "",
      };
      // If we opened with 2+ preselected, compose the multi-invoice wording up front.
      const initial = buildInvoiceEmail(selectedInv, d.invoicePdfs || [], composeCtx);
      setInvSendModal({
        to: d.to || "",
        subject: initial.subject,
        body: initial.body,
        invoicePdfs: d.invoicePdfs || [],
        photos,
        hasSignoff: !!d.hasSignoff,
        signoffName: d.signoffName || null,
        selectedInv,                              // invoice PDF ids (checked)
        selectedPhotos: photos.map((p) => p.id),  // all photos checked by default
        includeSignoff: !!d.hasSignoff,           // sign-off checked by default (if exists)
        sending: false,
        // Multi-invoice composer context + manual-edit flags (edits are preserved).
        ...composeCtx,
        subjectTouched: false,
        bodyTouched: false,
      });
    } catch (err) {
      console.error("Error building invoice draft:", err);
      alert(err?.response?.data?.error || "Failed to open invoice composer.");
    }
  };

  const closeInvoiceSend = () => setInvSendModal(null);

  // Toggle an invoice in the send selection, re-composing subject/body from the
  // current selection unless the user has manually edited those fields.
  const toggleInvoiceSel = (invId) => {
    setInvSendModal((m) => {
      if (!m) return m;
      const nextSel = toggleInArray(m.selectedInv, invId);
      const ctx = { firstName: m.firstName, siteLabel: m.siteLabel, siteAddr: m.siteAddr, draftSubject: m.draftSubject, draftBody: m.draftBody };
      const built = buildInvoiceEmail(nextSel, m.invoicePdfs, ctx);
      const patch = { selectedInv: nextSel };
      if (!m.subjectTouched) patch.subject = built.subject;
      if (!m.bodyTouched) patch.body = built.body;
      return { ...m, ...patch };
    });
  };

  const sendInvoiceEmail = async () => {
    if (invSendingRef.current) return;
    if (!invSendModal || invSendModal.sending) return;
    const emailOk = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test((invSendModal.to || "").trim());
    if (!emailOk) { alert("Please enter a valid customer email."); return; }
    invSendingRef.current = true;
    setInvSendModal((m) => ({ ...m, sending: true }));
    try {
      const res = await api.post(
        `/work-orders/${id}/invoice-send`,
        {
          to: invSendModal.to.trim(),
          subject: invSendModal.subject,
          body: invSendModal.body,
          invoicePdfIds: invSendModal.selectedInv,
          photoIds: invSendModal.selectedPhotos,
          includeSignoff: invSendModal.includeSignoff,
        },
        { headers: authHeaders() }
      );
      const sentTo = res.data?.sentTo || invSendModal.to.trim();
      setInvSendModal(null);
      await fetchInvoiceSends();
      await fetchLinkedInvoices(); // refresh status/invoiceSentAt
      alert(`Invoice sent to ${sentTo}.`);
    } catch (err) {
      console.error("Error sending invoice:", err);
      alert(err?.response?.data?.error || "Failed to send invoice.");
      setInvSendModal((m) => (m ? { ...m, sending: false } : m));
    } finally {
      invSendingRef.current = false;
    }
  };

  const handleRemoveEstimatePdf = async (pdfId) => {
    if (!pdfId) return;
    if (!window.confirm("Remove this estimate PDF? This cannot be undone.")) return;
    setBusyEstimateUpload(true);
    try {
      await api.delete(`/work-orders/${id}/estimate-pdfs/${pdfId}`, {
        headers: authHeaders(),
      });
      setEstimatePdfs((prev) => prev.filter((p) => p.id !== pdfId));
    } catch (error) {
      console.error("⚠️ Error removing Estimate PDF:", error);
      alert(error?.response?.data?.error || "Failed to remove Estimate PDF.");
    } finally {
      setBusyEstimateUpload(false);
    }
  };

  const handleRemoveLegacyEstimatePdf = async () => {
    if (!window.confirm("Remove this estimate PDF? This cannot be undone.")) return;
    setBusyEstimateUpload(true);
    try {
      const form = new FormData();
      form.append("removeEstimatePdf", "1");
      await api.put(`/work-orders/${id}/edit`, form);
      await fetchWorkOrder();
    } catch (error) {
      console.error("⚠️ Error removing legacy Estimate PDF:", error);
      alert(error?.response?.data?.error || "Failed to remove Estimate PDF.");
    } finally {
      setBusyEstimateUpload(false);
    }
  };

  const handleUploadOrReplacePoPdf = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;

    if (!isPdfFile(file)) {
      alert("Please choose a PDF file.");
      e.target.value = "";
      return;
    }

    setBusyPoUpload(true);

    try {
      const form = new FormData();
      form.append("poPdf", file);

      // ✅ Force backend to treat this as the canonical PO PDF (not just an attachment)
      form.append("setAsPoPdf", "1");

      // ✅ Infer supplier + PO# from filename
      const fileName = file.name || "";
      const inferredSupplier = inferSupplierFromFilename(fileName);
      const inferredPoNum = inferPoNumberFromFilename(fileName);

      // Current values
      const currentSupplier = (editMode ? edit.poSupplier : (poSupplier || woPoSupplier || "")).trim();
      const currentPoNum = (cleanedPo || "").trim();

      if (!currentSupplier && inferredSupplier) {
        form.append("poSupplier", inferredSupplier);
        setPoSupplier(inferredSupplier);
        if (editMode) patchEdit({ poSupplier: inferredSupplier });
      }

      if (!currentPoNum && inferredPoNum) {
        form.append("poNumber", inferredPoNum);
        if (editMode) patchEdit({ poNumber: inferredPoNum });
      }

      await api.put(`/work-orders/${id}/edit`, form, {
        headers: { "Content-Type": "multipart/form-data", ...authHeaders() },
      });

      await fetchWorkOrder();
      await fetchWorkOrderPos();
      alert("PO PDF uploaded successfully.");
    } catch (error) {
      console.error("⚠️ Error uploading/replacing PO PDF:", error);
      alert(error?.response?.data?.error || "Failed to upload PO PDF.");
    } finally {
      setBusyPoUpload(false);
      e.target.value = "";
    }
  };

  const handleUploadOtherPdf = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;

    if (!isPdfFile(file)) {
      alert("Please choose a PDF file.");
      e.target.value = "";
      return;
    }

    setBusyOtherPdfUpload(true);

    try {
      const form = new FormData();
      // Field name is outside FIELD_SETS (work/est/po), so the /edit route buckets
      // it as an "other" PDF and appends it to the attachments (photoPath) list.
      form.append("otherPdf", file);

      await api.put(`/work-orders/${id}/edit`, form, {
        headers: { "Content-Type": "multipart/form-data", ...authHeaders() },
      });

      await fetchWorkOrder();
    } catch (error) {
      console.error("⚠️ Error uploading PDF attachment:", error);
      alert(error?.response?.data?.error || "Failed to upload PDF.");
    } finally {
      setBusyOtherPdfUpload(false);
      e.target.value = "";
    }
  };

  const handleDeletePo = async (poId) => {
    if (!window.confirm("Delete this PO PDF?")) return;
    try {
      await api.delete(`/work-orders/${id}/pos/${poId}`, {
        headers: authHeaders(),
      });
      await fetchWorkOrder();
      await fetchWorkOrderPos();
    } catch (err) {
      console.error("Error deleting PO:", err);
      alert(err?.response?.data?.error || "Failed to delete PO.");
    }
  };

  // Save a PO's material cost (feeds P&L COGS "PO materials"). Saves on blur.
  const savePoAmount = async (poId, raw) => {
    const amount = raw === "" ? null : Number(raw);
    if (amount !== null && (!Number.isFinite(amount) || amount < 0)) return;
    try {
      await api.put(`/work-orders/${id}/pos/${poId}`, { amount }, { headers: authHeaders() });
      await fetchWorkOrderPos();
    } catch (err) {
      console.error("Error saving PO amount:", err);
      alert(err?.response?.data?.error || "Failed to save PO cost.");
    }
  };

  const handleUploadImageAttachment = async (e) => {
    const files = Array.from(e.target.files || []);
    if (!files.length) return;

    const bad = files.find((file) => {
      const isImage = file.type?.startsWith("image/") || /\.(jpg|jpeg|png|gif|webp|heic|heif)$/i.test(file.name || "");
      return !isImage;
    });

    if (bad) {
      alert("Please choose only image files (jpg, png, etc.).");
      e.target.value = "";
      return;
    }

    setBusyImageUpload(true);
    e.target.value = ""; // reset early so re-picking the same files re-fires
    // Compress each photo to ~1600px and upload ONE AT A TIME. Each request stays
    // small (a few hundred KB), so it never hits the axios/nginx timeout that was
    // killing the old single combined raw-photo upload. One failure doesn't abort
    // the rest, and the button never gets stuck.
    const failed = [];
    for (let i = 0; i < files.length; i++) {
      setImageUploadLabel(`Uploading ${i + 1} of ${files.length}…`);
      try {
        const compressed = await compressImage(files[i]);
        const form = new FormData();
        form.append("photoFile", compressed);
        await api.put(`/work-orders/${id}/edit`, form, {
          headers: { "Content-Type": "multipart/form-data", ...authHeaders() },
          timeout: 120000,
        });
      } catch (error) {
        console.error("⚠️ Error uploading image:", files[i]?.name, error);
        failed.push(files[i]?.name || `photo ${i + 1}`);
      }
    }
    setImageUploadLabel("");
    setBusyImageUpload(false);
    await fetchWorkOrder(); // refresh once after the batch
    if (failed.length) {
      alert(`${failed.length} photo(s) didn't upload:\n• ${failed.join("\n• ")}`);
    }
  };

  const handleDeleteAttachment = async (relPath) => {
    if (!relPath) return;
    const ok = window.confirm("Delete this attachment permanently?");
    if (!ok) return;

    try {
      await api.delete(`/work-orders/${id}/attachments`, {
        headers: { "Content-Type": "application/json", ...authHeaders() },
        data: { key: relPath },
      });

      await fetchWorkOrder();
    } catch (error) {
      console.error("⚠️ Error deleting attachment:", error);
      alert(error?.response?.data?.error || "Failed to delete attachment.");
    }
  };

  /* ---------- Status (view-mode dropdown) ---------- */
  const handleStatusChange = async (e) => {
    const newStatus = e.target.value;
    setLocalStatus(newStatus);
    setStatusSaving(true);
    try {
      try {
        await api.put(`/work-orders/${id}/status`, { status: newStatus }, { headers: authHeaders() });
      } catch {
        const form = new FormData();
        form.append("status", newStatus);
        await api.put(`/work-orders/${id}/edit`, form, {
          headers: { "Content-Type": "multipart/form-data", ...authHeaders() },
        });
      }
      await fetchWorkOrder();

      // ✅ Tie WO "Approved" status to estimate approval (uploaded estimate PDFs on THIS work order)
      if (newStatus === "Approved") {
        const estimates = estimatePdfs;
        const alreadyApproved = estimates.some((est) => (est.status || "") === "Approved");
        if (!alreadyApproved) {
          if (estimates.length === 1) {
            // Auto-approve the only estimate
            const est = estimates[0];
            try {
              await api.put(
                `/work-orders/${id}/estimate-pdfs/${est.id}/status`,
                { status: "Approved" },
                { headers: authHeaders() }
              );
              setEstimatePdfs((prev) =>
                prev.map((p) => (p.id === est.id ? { ...p, status: "Approved" } : p))
              );
            } catch (err) {
              console.error("Failed to auto-approve estimate:", err);
            }
          } else if (estimates.length > 1) {
            // Multiple estimates — prompt the user to pick which one was approved
            setApproveSelectedId(null);
            setDeclineOthers(true);
            setShowApproveEstimateModal(true);
          }
          // 0 estimates -> do nothing special
        }
      }
    } catch (error) {
      console.error("⚠️ Error updating status:", error);
      alert(error?.response?.data?.error || "Failed to update status.");
    } finally {
      setStatusSaving(false);
    }
  };

  // ✅ Confirm which estimate was approved (multiple-estimate case)
  const confirmApproveEstimate = async () => {
    if (!approveSelectedId) return;
    const chosen = estimatePdfs.find((p) => p.id === approveSelectedId);
    if (!chosen) {
      setShowApproveEstimateModal(false);
      return;
    }
    try {
      await api.put(
        `/work-orders/${id}/estimate-pdfs/${chosen.id}/status`,
        { status: "Approved" },
        { headers: authHeaders() }
      );
      if (declineOthers) {
        const others = estimatePdfs.filter((p) => p.id !== chosen.id);
        await Promise.all(
          others.map((p) =>
            api.put(
              `/work-orders/${id}/estimate-pdfs/${p.id}/status`,
              { status: "Declined" },
              { headers: authHeaders() }
            )
          )
        );
      }
      setEstimatePdfs((prev) =>
        prev.map((p) =>
          p.id === chosen.id
            ? { ...p, status: "Approved" }
            : declineOthers
            ? { ...p, status: "Declined" }
            : p
        )
      );
    } catch (err) {
      console.error("Failed to approve estimate:", err);
      alert(err?.response?.data?.error || "Failed to approve estimate.");
    } finally {
      setShowApproveEstimateModal(false);
    }
  };

  /* ---------- Assigned Tech (MATCH WorkOrders.js) ---------- */
  const handleAssignedTechChange = async (e) => {
    const nextTechId = e.target.value; // "" or numeric string
    const prev = localAssignedTo;

    setLocalAssignedTo(nextTechId);
    setTechSaving(true);

    try {
      try {
        await api.put(
          `/work-orders/${id}/assign`,
          { assignedTo: nextTechId || null },
          { headers: { "Content-Type": "application/json", ...authHeaders() } }
        );
      } catch {
        const form = new FormData();
        form.append("assignedTo", nextTechId || "");
        await api.put(`/work-orders/${id}/edit`, form, {
          headers: { "Content-Type": "multipart/form-data", ...authHeaders() },
        });
      }
      await fetchWorkOrder();
    } catch (error) {
      console.error("⚠️ Error updating assigned tech:", error);
      setLocalAssignedTo(prev);
      alert(error?.response?.data?.error || "Failed to assign technician.");
    } finally {
      setTechSaving(false);
    }
  };

  /* ---------- Notes (add + delete) ---------- */
  const handleAddNote = async () => {
    const text = newNote.trim();
    if (!text) return;

    try {
      await api.put(
        `/work-orders/${id}/notes`,
        { notes: text, append: true },
        { headers: { "Content-Type": "application/json", ...authHeaders() } }
      );
    } catch (err1) {
      try {
        await api.put(
          `/work-orders/${id}/notes`,
          { text, append: true },
          { headers: { "Content-Type": "application/json", ...authHeaders() } }
        );
      } catch (err2) {
        console.error("Add note failed:", err1, err2);
        const msg =
          err2?.response?.data?.error ||
          err1?.response?.data?.error ||
          err2?.message ||
          err1?.message ||
          "Failed to add note.";
        alert(msg);
        return;
      }
    }

    setNewNote("");
    setShowNoteInput(false);
    await fetchWorkOrder();
  };

  const handleDeleteNote = async (note) => {
    if (!note?.id) {
      alert("This note can't be deleted (missing id). Try refreshing the page.");
      return;
    }
    if (!window.confirm("Delete this note?")) return;

    try {
      await api.delete(`/work-orders/${id}/notes/${note.id}`, {
        headers: { "Content-Type": "application/json", ...authHeaders() },
      });
      await fetchWorkOrder();
    } catch (error) {
      console.error("⚠️ Error deleting note:", error);
      alert(error?.response?.data?.error || "Failed to delete note.");
    }
  };

  /* ---------- Download Many (downloads ALL, no stuck page) ---------- */
  const downloadMany = async (keys) => {
    if (!keys || !keys.length) return;

    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      const href = urlFor(key);
      const fileName = fileNameFromKey(key) || `file-${i + 1}`;

      try {
        const res = await fetch(href, { credentials: "omit" });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);

        const blob = await res.blob();
        const objectUrl = URL.createObjectURL(blob);

        const a = document.createElement("a");
        a.href = objectUrl;
        a.download = fileName;
        document.body.appendChild(a);
        a.click();
        a.remove();

        URL.revokeObjectURL(objectUrl);

        await new Promise((r) => setTimeout(r, 200));
      } catch (err) {
        console.error("Download failed for:", key, err);
      }
    }
  };

  // For residential WOs the contract IS the sign-off document. Rendered inside the
  // Sign-Off section (one home), with view/expand, Upload Signed PDF, and the
  // contract fill-in / Generate / Send controls.
  const renderContractSignOff = () => {
    const s = residentialContract?.status || "Draft";
    const badgeStyle = (() => {
      const sl = s.toLowerCase();
      if (sl === "sent") return { background: "rgba(0,113,227,0.1)", color: "var(--accent-blue)" };
      if (sl === "signed") return { background: "rgba(52,199,89,0.12)", color: "#34c759" };
      if (sl === "cancelled") return { background: "rgba(255,59,48,0.12)", color: "#ff3b30" };
      return { background: "rgba(142,142,147,0.12)", color: "#8e8e93" };
    })();
    const isSigned = residentialContract?.status === "Signed";
    const genPath = residentialContract?.generatedPdfPath;
    const genHref = genPath ? pdfThumbUrl(genPath) : null;
    const genName = genPath ? (genPath.split("/").pop() || "contract.pdf") : null;
    const signedPath = residentialContract?.signedPdfPath;
    const signedHref = signedPath ? pdfThumbUrl(signedPath) : null;
    return (
      <>
        <h3 className="section-header">
          Residential Contract (Sign-Off)
          <span style={{ ...badgeStyle, marginLeft: 12, display: "inline-block", padding: "3px 10px", borderRadius: 999, fontSize: 12, fontWeight: 600 }}>
            {s}
          </span>
        </h3>

        <div style={{ padding: "16px", display: "grid", gap: 12 }}>
          {/* Signed contract PDF */}
          {isSigned && (
            <div style={{ background: "rgba(52,199,89,0.08)", border: "1px solid rgba(52,199,89,0.4)", borderRadius: 8, padding: 12 }}>
              <div style={{ fontSize: 13, fontWeight: 600, color: "#1b7a3a", marginBottom: 8 }}>
                ✓ Signed by {residentialContract?.signerName || "—"}
                {residentialContract?.signedAt ? ` on ${new Date(residentialContract.signedAt).toLocaleString()}` : ""}
              </div>
              {signedHref ? (
                <div className="po-pdf-card" style={{ maxWidth: 320 }}>
                  <div className="po-pdf-thumbnail">
                    <iframe title="Signed Contract PDF" src={signedHref} />
                  </div>
                  <a href={signedHref} target="_blank" rel="noopener noreferrer" className="po-pdf-label" title={(signedPath || "").split("/").pop()}>
                    {(signedPath || "").split("/").pop()}
                  </a>
                  <div className="po-pdf-actions" style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                    <button type="button" className="po-btn-expand" onClick={() => openLightbox("pdf", signedHref, "Signed Residential Contract")}>Expand</button>
                    <a href={signedHref} target="_blank" rel="noopener noreferrer" className="po-btn-expand" style={{ textDecoration: "none", display: "inline-block" }}>View</a>
                  </div>
                </div>
              ) : (
                <p className="tiny" style={{ color: "var(--text-secondary)", margin: 0 }}>Signed (PDF rendering pending).</p>
              )}
            </div>
          )}

          {/* Generated (unsigned) contract PDF — this is the sign-off document */}
          {genHref ? (
            <div className="po-pdf-card" style={{ maxWidth: 320 }}>
              <div className="po-pdf-thumbnail">
                <iframe title="Residential Contract PDF" src={genHref} />
              </div>
              <a href={genHref} target="_blank" rel="noopener noreferrer" className="po-pdf-label" title={genName}>
                {genName}
              </a>
              <div className="po-pdf-actions" style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                <button type="button" className="po-btn-expand" onClick={() => openLightbox("pdf", genHref, "Residential Contract")}>Expand</button>
                <a href={genHref} target="_blank" rel="noopener noreferrer" className="po-btn-expand" style={{ textDecoration: "none", display: "inline-block" }}>View</a>
              </div>
            </div>
          ) : (
            <p className="tiny" style={{ color: "var(--text-secondary)", margin: 0 }}>
              No contract PDF generated yet. Fill in the fields below and click Generate.
            </p>
          )}

          {/* Upload the externally signed contract as the signed sign-off document */}
          <div className="row-actions">
            <label className="btn btn-light">
              {busySignedContract ? "Uploading…" : (signedPath ? "Replace Signed PDF" : "Upload Signed PDF")}
              <input
                type="file"
                accept="application/pdf"
                onChange={handleUploadSignedContract}
                style={{ display: "none" }}
                disabled={busySignedContract}
              />
            </label>
          </div>

          <label style={{ display: "grid", gap: 4, fontSize: 13, color: "var(--text-secondary)" }}>
            Scope of work
            <textarea
              value={contractDraft.scopeOfWork}
              onChange={(e) => setContractDraft((d) => ({ ...d, scopeOfWork: e.target.value }))}
              disabled={isSigned || contractSaving}
              rows={4}
              style={{ padding: 8, borderRadius: 8, border: "1px solid var(--border-color)", fontSize: 14, fontFamily: "inherit", resize: "vertical" }}
            />
          </label>

          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
            <label style={{ display: "grid", gap: 4, fontSize: 13, color: "var(--text-secondary)" }}>
              Contract total ($)
              <input
                type="number" step="0.01" min="0"
                value={contractDraft.contractTotal}
                onChange={(e) => setContractDraft((d) => ({ ...d, contractTotal: e.target.value }))}
                disabled={isSigned || contractSaving}
                style={{ padding: 8, borderRadius: 8, border: "1px solid var(--border-color)", fontSize: 14 }}
              />
            </label>
            <label style={{ display: "grid", gap: 4, fontSize: 13, color: "var(--text-secondary)" }}>
              Down payment (%)
              <input
                type="number" step="0.01" min="0" max="100"
                value={contractDraft.downPaymentPercent}
                onChange={(e) => setContractDraft((d) => ({ ...d, downPaymentPercent: e.target.value }))}
                disabled={isSigned || contractSaving}
                style={{ padding: 8, borderRadius: 8, border: "1px solid var(--border-color)", fontSize: 14 }}
              />
            </label>
          </div>

          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
            <label style={{ display: "grid", gap: 4, fontSize: 13, color: "var(--text-secondary)" }}>
              Estimated start
              <input
                type="date"
                value={contractDraft.startDate}
                onChange={(e) => setContractDraft((d) => ({ ...d, startDate: e.target.value }))}
                disabled={isSigned || contractSaving}
                style={{ padding: 8, borderRadius: 8, border: "1px solid var(--border-color)", fontSize: 14 }}
              />
            </label>
            <label style={{ display: "grid", gap: 4, fontSize: 13, color: "var(--text-secondary)" }}>
              Estimated completion
              <input
                type="date"
                value={contractDraft.completionDate}
                onChange={(e) => setContractDraft((d) => ({ ...d, completionDate: e.target.value }))}
                disabled={isSigned || contractSaving}
                style={{ padding: 8, borderRadius: 8, border: "1px solid var(--border-color)", fontSize: 14 }}
              />
            </label>
          </div>

          {isSigned ? (
            <p style={{ fontSize: 13, color: "var(--text-secondary)", margin: 0 }}>
              Signed by <strong>{residentialContract?.signerName || "—"}</strong>
              {residentialContract?.signedAt ? ` on ${new Date(residentialContract.signedAt).toLocaleString()}` : ""}
              . Signed contracts cannot be edited.
            </p>
          ) : (
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <button type="button" className="btn btn-primary" onClick={saveResidentialContract} disabled={contractSaving} style={{ fontSize: 14, padding: "8px 16px" }}>
                {contractSaving ? "Saving…" : "Save changes"}
              </button>
              <button type="button" className="btn btn-light" onClick={regenerateContract} disabled={contractSaving} style={{ fontSize: 14, padding: "8px 16px" }}>
                {contractSaving ? "Working…" : genHref ? "Regenerate PDF" : "Generate PDF"}
              </button>
              <button type="button" className="btn btn-light" onClick={sendContractForSignature} disabled={contractSaving} style={{ fontSize: 14, padding: "8px 16px" }} title="Email the customer a link to review and sign">
                Send for Signature
              </button>
            </div>
          )}
        </div>
      </>
    );
  };

  /* ======================= RENDER ======================= */
  return (
    <div className="view-container">
      <Lightbox
        open={lightbox.open}
        onClose={closeLightbox}
        kind={lightbox.kind}
        items={lightbox.items}
        index={lightbox.index}
        onStep={stepLightbox}
      />

      {/* ───── Print to Quote — include photos? ───── */}
      {quoteChooserOpen && (
        <div
          className="quote-chooser-overlay"
          role="dialog"
          aria-modal="true"
          aria-labelledby="quote-chooser-title"
          onClick={() => setQuoteChooserOpen(false)}
        >
          <div className="quote-chooser-card" onClick={(e) => e.stopPropagation()}>
            <h3 className="quote-chooser-title" id="quote-chooser-title">
              Include photos?
            </h3>
            <p className="quote-chooser-sub">
              {photoImages.length
                ? `${photoImages.length} photo${photoImages.length === 1 ? "" : "s"} on this work order, one per page.`
                : "This work order has no photos — either choice prints the same."}
            </p>
            <div className="quote-chooser-actions">
              <button
                ref={withPhotosBtnRef}
                className="btn btn-primary"
                onClick={() => chooseQuotePhotos(true)}
              >
                With Photos
              </button>
              <button className="btn btn-outline" onClick={() => chooseQuotePhotos(false)}>
                Without Photos
              </button>
            </div>
            <button
              className="btn btn-ghost quote-chooser-cancel"
              onClick={() => setQuoteChooserOpen(false)}
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {/* ───── Send Estimate to Customer — compose modal ───── */}
      {estSendModal && (() => {
        const m = estSendModal;
        const emailOk = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test((m.to || "").trim());
        const attachCount = m.selectedEst.length + m.selectedPhotos.length + (m.includeSignoff ? 1 : 0);
        const upd = (patch) => setEstSendModal((s) => ({ ...s, ...patch }));
        return (
          <div
            role="dialog" aria-modal="true"
            onClick={() => !m.sending && closeEstimateSend()}
            style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.5)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 1000, padding: 16 }}
          >
            <div onClick={(e) => e.stopPropagation()} style={{ background: "var(--bg-card-solid, #fff)", color: "var(--text-primary)", borderRadius: 12, maxWidth: 640, width: "100%", maxHeight: "92vh", overflowY: "auto", padding: 24, boxShadow: "0 20px 60px rgba(0,0,0,0.5)", border: "1px solid var(--border-color)" }}>
              {(() => {
                // Shared dark-theme-aware input styling (matches the app's other dark modals)
                const fieldStyle = { width: "100%", boxSizing: "border-box", padding: 10, borderRadius: 8, background: "var(--bg-secondary)", color: "var(--text-primary)", border: "1px solid var(--border-color)" };
                const labelStyle = { display: "block", fontSize: 13, fontWeight: 600, marginBottom: 4, color: "var(--text-primary)" };
                return (
                  <>
              <h3 style={{ margin: "0 0 12px", fontSize: 18, fontWeight: 700, color: "#34c759" }}>Send Estimate to Customer</h3>

              <label style={labelStyle}>To</label>
              <input
                type="email" value={m.to} placeholder="Enter customer email"
                onChange={(e) => upd({ to: e.target.value })}
                style={{ ...fieldStyle, fontSize: 15, border: `1px solid ${m.to && !emailOk ? "#dc2626" : "var(--border-color)"}`, marginBottom: m.to ? 8 : 4 }}
              />
              {!m.to && (
                <div className="tiny" style={{ color: "var(--text-secondary)", marginBottom: 8 }}>No email on file — enter one to send.</div>
              )}

              <label style={labelStyle}>Subject</label>
              <input
                type="text" value={m.subject} onChange={(e) => upd({ subject: e.target.value })}
                style={{ ...fieldStyle, fontSize: 14, marginBottom: 12 }}
              />

              <label style={labelStyle}>Message</label>
              <textarea
                value={m.body} onChange={(e) => upd({ body: e.target.value })} rows={10}
                style={{ ...fieldStyle, fontSize: 13, resize: "vertical", fontFamily: "inherit" }}
              />

              <div style={{ marginTop: 14, background: "var(--bg-secondary)", border: "1px solid var(--border-color)", borderRadius: 8, padding: 12 }}>
                <div style={{ fontSize: 13, fontWeight: 700, marginBottom: 8, color: "var(--text-primary)" }}>Attachments</div>

                {m.estimatePdfs.map((e) => (
                  <label key={`est-${e.id}`} style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 13, marginBottom: 6, cursor: "pointer", color: "var(--text-primary)" }}>
                    <input type="checkbox" checked={m.selectedEst.includes(e.id)} onChange={() => upd({ selectedEst: toggleInArray(m.selectedEst, e.id) })} />
                    <span>📄 {e.filename}</span>
                  </label>
                ))}

                {m.hasSignoff && (
                  <label style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 13, marginBottom: 6, cursor: "pointer", color: "var(--text-primary)" }}>
                    <input type="checkbox" checked={m.includeSignoff} onChange={(e) => upd({ includeSignoff: e.target.checked })} />
                    <span>📝 Include sign-off sheet ({m.signoffName})</span>
                  </label>
                )}

                {m.photos.length > 0 && (
                  <>
                    <div style={{ fontSize: 12, color: "var(--text-secondary)", margin: "8px 0 6px" }}>Photos (tap to include)</div>
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                      {m.photos.map((p) => {
                        const sel = m.selectedPhotos.includes(p.id);
                        // Resolve via urlFor(key) — the SAME builder the Image Attachments
                        // section uses (uses API_BASE_URL, correct scheme — fixes blank boxes)
                        const thumbSrc = p.key ? urlFor(p.key) : p.thumbnailUrl;
                        return (
                          <div
                            key={`ph-${p.id}`} onClick={() => upd({ selectedPhotos: toggleInArray(m.selectedPhotos, p.id) })}
                            style={{ position: "relative", width: 72, height: 72, borderRadius: 8, overflow: "hidden", cursor: "pointer", border: sel ? "3px solid #34c759" : "1px solid var(--border-color)", background: "var(--bg-card-solid)" }}
                            title={p.filename}
                          >
                            <img src={thumbSrc} alt={p.filename} style={{ width: "100%", height: "100%", objectFit: "cover" }} />
                            {sel && <div style={{ position: "absolute", top: 2, right: 4, color: "#0b3d2e", fontWeight: 900, background: "rgba(52,199,89,0.9)", borderRadius: 8, padding: "0 4px" }}>✓</div>}
                          </div>
                        );
                      })}
                    </div>
                  </>
                )}

                <div className="tiny" style={{ marginTop: 10, color: "var(--text-secondary)" }}>
                  {attachCount} attachment{attachCount === 1 ? "" : "s"}{attachCount > 6 ? " — large emails (>10 MB) may be slow to deliver." : ""}
                </div>
              </div>

              <div style={{ display: "flex", justifyContent: "flex-end", gap: 10, marginTop: 18 }}>
                <button type="button" onClick={closeEstimateSend} disabled={m.sending} style={{ padding: "10px 18px", cursor: "pointer", border: "1px solid var(--border-color)", borderRadius: 8, background: "var(--bg-secondary)", color: "var(--text-primary)" }}>Cancel</button>
                <button
                  type="button" onClick={sendEstimateEmail} disabled={!emailOk || m.sending}
                  style={{ padding: "10px 22px", borderRadius: 8, border: "none", fontWeight: 700, color: "#fff", background: (!emailOk || m.sending) ? "#9ca3af" : "#1b5e20", cursor: (!emailOk || m.sending) ? "not-allowed" : "pointer" }}
                >
                  {m.sending ? "Sending…" : "Send"}
                </button>
              </div>
                  </>
                );
              })()}
            </div>
          </div>
        );
      })()}

      {/* Same Record Payment modal Collections and the Aging tab use. */}
      {payModal && (
        <RecordPaymentModal
          invoice={payModal}
          onClose={() => setPayModal(null)}
          onSaved={onPaymentChanged}
        />
      )}

      {/* ───── Send Invoice to Customer — compose modal (mirrors estimate modal) ───── */}
      {invSendModal && (() => {
        const m = invSendModal;
        const emailOk = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test((m.to || "").trim());
        const attachCount = m.selectedInv.length + m.selectedPhotos.length + (m.includeSignoff ? 1 : 0);
        const upd = (patch) => setInvSendModal((s) => ({ ...s, ...patch }));
        return (
          <div
            role="dialog" aria-modal="true"
            onClick={() => !m.sending && closeInvoiceSend()}
            style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.5)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 1000, padding: 16 }}
          >
            <div onClick={(e) => e.stopPropagation()} style={{ background: "var(--bg-card-solid, #fff)", color: "var(--text-primary)", borderRadius: 12, maxWidth: 640, width: "100%", maxHeight: "92vh", overflowY: "auto", padding: 24, boxShadow: "0 20px 60px rgba(0,0,0,0.5)", border: "1px solid var(--border-color)" }}>
              {(() => {
                const fieldStyle = { width: "100%", boxSizing: "border-box", padding: 10, borderRadius: 8, background: "var(--bg-secondary)", color: "var(--text-primary)", border: "1px solid var(--border-color)" };
                const labelStyle = { display: "block", fontSize: 13, fontWeight: 600, marginBottom: 4, color: "var(--text-primary)" };
                return (
                  <>
              <h3 style={{ margin: "0 0 12px", fontSize: 18, fontWeight: 700, color: "#34c759" }}>Send Invoice to Customer</h3>

              <label style={labelStyle}>To</label>
              <input
                type="email" value={m.to} placeholder="Enter customer email"
                onChange={(e) => upd({ to: e.target.value })}
                style={{ ...fieldStyle, fontSize: 15, border: `1px solid ${m.to && !emailOk ? "#dc2626" : "var(--border-color)"}`, marginBottom: m.to ? 8 : 4 }}
              />
              {!m.to && (
                <div className="tiny" style={{ color: "var(--text-secondary)", marginBottom: 8 }}>No email on file — enter one to send.</div>
              )}

              <label style={labelStyle}>Subject</label>
              <input
                type="text" value={m.subject} onChange={(e) => upd({ subject: e.target.value, subjectTouched: true })}
                style={{ ...fieldStyle, fontSize: 14, marginBottom: 12 }}
              />

              <label style={labelStyle}>Message</label>
              <textarea
                value={m.body} onChange={(e) => upd({ body: e.target.value, bodyTouched: true })} rows={10}
                style={{ ...fieldStyle, fontSize: 13, resize: "vertical", fontFamily: "inherit" }}
              />

              <div style={{ marginTop: 14, background: "var(--bg-secondary)", border: "1px solid var(--border-color)", borderRadius: 8, padding: 12 }}>
                <div style={{ fontSize: 13, fontWeight: 700, marginBottom: 8, color: "var(--text-primary)" }}>Attachments</div>

                {m.invoicePdfs.map((e) => (
                  <label key={`inv-${e.id}`} style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 13, marginBottom: 6, cursor: "pointer", color: "var(--text-primary)" }}>
                    <input type="checkbox" checked={m.selectedInv.includes(e.id)} onChange={() => toggleInvoiceSel(e.id)} />
                    <span>🧾 {e.filename}</span>
                  </label>
                ))}
                {m.invoicePdfs.length === 0 && (
                  <div className="tiny" style={{ color: "var(--text-secondary)", marginBottom: 6 }}>No invoice PDF on this work order — attach one to the invoice first.</div>
                )}

                {m.hasSignoff && (
                  <label style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 13, marginBottom: 6, cursor: "pointer", color: "var(--text-primary)" }}>
                    <input type="checkbox" checked={m.includeSignoff} onChange={(e) => upd({ includeSignoff: e.target.checked })} />
                    <span>📝 Include sign-off sheet ({m.signoffName})</span>
                  </label>
                )}

                {m.photos.length > 0 && (
                  <>
                    <div style={{ fontSize: 12, color: "var(--text-secondary)", margin: "8px 0 6px" }}>Photos (tap to include)</div>
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                      {m.photos.map((p) => {
                        const sel = m.selectedPhotos.includes(p.id);
                        const thumbSrc = p.key ? urlFor(p.key) : p.thumbnailUrl;
                        return (
                          <div
                            key={`ph-${p.id}`} onClick={() => upd({ selectedPhotos: toggleInArray(m.selectedPhotos, p.id) })}
                            style={{ position: "relative", width: 72, height: 72, borderRadius: 8, overflow: "hidden", cursor: "pointer", border: sel ? "3px solid #34c759" : "1px solid var(--border-color)", background: "var(--bg-card-solid)" }}
                            title={p.filename}
                          >
                            <img src={thumbSrc} alt={p.filename} style={{ width: "100%", height: "100%", objectFit: "cover" }} />
                            {sel && <div style={{ position: "absolute", top: 2, right: 4, color: "#0b3d2e", fontWeight: 900, background: "rgba(52,199,89,0.9)", borderRadius: 8, padding: "0 4px" }}>✓</div>}
                          </div>
                        );
                      })}
                    </div>
                  </>
                )}

                <div className="tiny" style={{ marginTop: 10, color: "var(--text-secondary)" }}>
                  {attachCount} attachment{attachCount === 1 ? "" : "s"}{attachCount > 6 ? " — large emails (>10 MB) may be slow to deliver." : ""}
                </div>
              </div>

              <div style={{ display: "flex", justifyContent: "flex-end", gap: 10, marginTop: 18 }}>
                <button type="button" onClick={closeInvoiceSend} disabled={m.sending} style={{ padding: "10px 18px", cursor: "pointer", border: "1px solid var(--border-color)", borderRadius: 8, background: "var(--bg-secondary)", color: "var(--text-primary)" }}>Cancel</button>
                <button
                  type="button" onClick={sendInvoiceEmail} disabled={!emailOk || m.sending}
                  style={{ padding: "10px 22px", borderRadius: 8, border: "none", fontWeight: 700, color: "#fff", background: (!emailOk || m.sending) ? "#9ca3af" : "#1b5e20", cursor: (!emailOk || m.sending) ? "not-allowed" : "pointer" }}
                >
                  {m.sending ? "Sending…" : "Send"}
                </button>
              </div>
                  </>
                );
              })()}
            </div>
          </div>
        );
      })()}

      {/* ───── QuickBooks document attach/edit modal ───── */}
      {qbModal && (
        <div
          role="dialog"
          aria-modal="true"
          onClick={closeQbModal}
          style={{
            position: "fixed", inset: 0, background: "rgba(0,0,0,0.5)",
            display: "flex", alignItems: "center", justifyContent: "center",
            zIndex: 1000, padding: 16,
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              background: "var(--bg-card, #fff)", borderRadius: 12, maxWidth: 520,
              width: "100%", maxHeight: "88vh", overflowY: "auto", padding: 24,
              boxShadow: "0 20px 60px rgba(0,0,0,0.3)",
            }}
          >
            <h3 style={{ margin: "0 0 4px", fontSize: 18, fontWeight: 700, color: "var(--text-primary)" }}>
              {qbModal.editingId ? "Edit" : "Upload"} {qbModal.docType} {qbModal.editingId ? "" : "PDF"}
            </h3>
            <p style={{ margin: "0 0 16px", fontSize: 12, color: "var(--text-secondary)" }}>
              Capture the QuickBooks {qbModal.docType.toLowerCase()} number, amount, date{qbModal.docType === "Invoice" ? ", and payment status" : " and status"}.
            </p>

            {!qbModal.editingId && (
              <div style={{ marginBottom: 12 }}>
                <label style={{ display: "block", fontSize: 13, fontWeight: 600, marginBottom: 4, color: "var(--text-primary)" }}>
                  PDF file(s) (from QuickBooks export)
                </label>
                <input
                  type="file"
                  accept=".pdf,application/pdf"
                  multiple
                  onChange={(e) => setQbFiles(Array.from(e.target.files || []))}
                />
                {qbFiles.length > 1 && (
                  <div style={{ marginTop: 6, fontSize: 12, color: "var(--text-secondary)" }}>
                    {qbFiles.length} files selected — each will be added as its own {qbModal.docType.toLowerCase()}.
                    The number/amount fields below apply to single uploads only; set each one via Edit after upload.
                  </div>
                )}
              </div>
            )}

            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12, marginBottom: 12 }}>
              <div>
                <label style={{ display: "block", fontSize: 13, fontWeight: 600, marginBottom: 4, color: "var(--text-primary)" }}>
                  QB {qbModal.docType} #
                </label>
                <input
                  type="text"
                  value={qbForm.qbDocNumber}
                  onChange={(e) => setQbForm((f) => ({ ...f, qbDocNumber: e.target.value }))}
                  placeholder="e.g. 1234"
                  style={{ width: "100%", padding: 8, borderRadius: 8, border: "1px solid var(--border-color, #d1d5db)" }}
                />
              </div>
              <div>
                <label style={{ display: "block", fontSize: 13, fontWeight: 600, marginBottom: 4, color: "var(--text-primary)" }}>
                  Amount ($)
                </label>
                <input
                  type="number" step="0.01"
                  value={qbForm.amount}
                  onChange={(e) => setQbForm((f) => ({ ...f, amount: e.target.value }))}
                  style={{ width: "100%", padding: 8, borderRadius: 8, border: "1px solid var(--border-color, #d1d5db)" }}
                />
              </div>
              <div>
                <label style={{ display: "block", fontSize: 13, fontWeight: 600, marginBottom: 4, color: "var(--text-primary)" }}>
                  Date
                </label>
                <input
                  type="date"
                  value={qbForm.docDate}
                  onChange={(e) => setQbForm((f) => ({ ...f, docDate: e.target.value }))}
                  style={{ width: "100%", padding: 8, borderRadius: 8, border: "1px solid var(--border-color, #d1d5db)" }}
                />
              </div>
              <div>
                <label style={{ display: "block", fontSize: 13, fontWeight: 600, marginBottom: 4, color: "var(--text-primary)" }}>
                  Status
                </label>
                <select
                  value={qbForm.status}
                  onChange={(e) => setQbForm((f) => ({ ...f, status: e.target.value }))}
                  style={{ width: "100%", padding: 8, borderRadius: 8, border: "1px solid var(--border-color, #d1d5db)" }}
                >
                  {QB_STATUS_OPTS(qbModal.docType).map((s) => (
                    <option key={s} value={s}>{s}</option>
                  ))}
                </select>
              </div>
              {qbModal.docType === "Invoice" && (
                <div>
                  <label style={{ display: "block", fontSize: 13, fontWeight: 600, marginBottom: 4, color: "var(--text-primary)" }}>
                    Amount Paid ($)
                  </label>
                  <input
                    type="number" step="0.01"
                    value={qbForm.amountPaid}
                    onChange={(e) => setQbForm((f) => ({ ...f, amountPaid: e.target.value }))}
                    style={{ width: "100%", padding: 8, borderRadius: 8, border: "1px solid var(--border-color, #d1d5db)" }}
                  />
                </div>
              )}
              {qbModal.docType === "Invoice" && (
                <div>
                  <label style={{ display: "block", fontSize: 13, fontWeight: 600, marginBottom: 4, color: "var(--text-primary)" }}>
                    Terms (days)
                  </label>
                  <input
                    type="number" step="1" min="0"
                    placeholder="45 (default)"
                    value={qbForm.termsDays}
                    onChange={(e) => setQbForm((f) => ({ ...f, termsDays: e.target.value, dueDate: "" }))}
                    style={{ width: "100%", padding: 8, borderRadius: 8, border: "1px solid var(--border-color, #d1d5db)" }}
                  />
                  <div style={{ fontSize: 11, color: "var(--text-secondary)", marginTop: 2 }}>Blank = Net 45. Due date recomputes from Date + Terms.</div>
                </div>
              )}
              {qbModal.docType === "Invoice" && (
                <div>
                  <label style={{ display: "block", fontSize: 13, fontWeight: 600, marginBottom: 4, color: "var(--text-primary)" }}>
                    Due date (override)
                  </label>
                  <input
                    type="date"
                    value={qbForm.dueDate}
                    onChange={(e) => setQbForm((f) => ({ ...f, dueDate: e.target.value }))}
                    style={{ width: "100%", padding: 8, borderRadius: 8, border: "1px solid var(--border-color, #d1d5db)" }}
                  />
                  <div style={{ fontSize: 11, color: "var(--text-secondary)", marginTop: 2 }}>Set to force an exact due date.</div>
                </div>
              )}
            </div>

            <div style={{ marginBottom: 16 }}>
              <label style={{ display: "block", fontSize: 13, fontWeight: 600, marginBottom: 4, color: "var(--text-primary)" }}>
                Notes
              </label>
              <textarea
                value={qbForm.notes}
                onChange={(e) => setQbForm((f) => ({ ...f, notes: e.target.value }))}
                rows={2}
                style={{ width: "100%", padding: 8, borderRadius: 8, border: "1px solid var(--border-color, #d1d5db)", resize: "vertical" }}
              />
            </div>

            <div style={{ display: "flex", justifyContent: "flex-end", gap: 10 }}>
              <button type="button" className="btn btn-light" onClick={closeQbModal} disabled={qbSaving}>
                Cancel
              </button>
              <button
                type="button"
                className="btn"
                onClick={saveQbDoc}
                disabled={qbSaving}
                style={{ background: "#2563eb", color: "#fff" }}
              >
                {qbSaving
                  ? (qbUploadLabel || "Saving…")
                  : qbModal.editingId
                  ? "Save Changes"
                  : qbFiles.length > 1
                  ? `Upload ${qbFiles.length}`
                  : "Upload"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ✅ Which-estimate-was-approved selection modal */}
      {showApproveEstimateModal && (
        <div
          role="dialog"
          aria-modal="true"
          onClick={() => setShowApproveEstimateModal(false)}
          style={{
            position: "fixed",
            inset: 0,
            background: "rgba(0,0,0,0.5)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            zIndex: 1000,
            padding: 16,
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              background: "var(--bg-card, #fff)",
              borderRadius: 12,
              maxWidth: 560,
              width: "100%",
              maxHeight: "85vh",
              overflowY: "auto",
              padding: 24,
              boxShadow: "0 20px 60px rgba(0,0,0,0.3)",
            }}
          >
            <h3 style={{ margin: "0 0 6px", fontSize: 18, fontWeight: 700, color: "var(--text-primary)" }}>
              Which estimate was approved?
            </h3>
            <p style={{ margin: "0 0 16px", fontSize: 13, color: "var(--text-secondary)" }}>
              This work order has multiple estimates. Select the one the customer approved.
            </p>

            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              {estimatePdfs.map((pdf) => {
                const name =
                  pdf.originalName || (pdf.filename || "").split("/").pop() || "estimate.pdf";
                const selected = approveSelectedId === pdf.id;
                return (
                  <div
                    key={`approve-${pdf.id}`}
                    onClick={() => setApproveSelectedId(pdf.id)}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 12,
                      padding: 10,
                      borderRadius: 10,
                      cursor: "pointer",
                      border: selected
                        ? "2px solid var(--accent-blue, #0071e3)"
                        : "2px solid var(--border-color, #e5e7eb)",
                      background: selected ? "rgba(0,113,227,0.06)" : "transparent",
                    }}
                  >
                    <input
                      type="radio"
                      name="approve-estimate"
                      checked={selected}
                      readOnly
                      style={{ flexShrink: 0 }}
                    />
                    <div
                      style={{
                        width: 64,
                        height: 80,
                        flexShrink: 0,
                        border: "1px solid var(--border-color, #e5e7eb)",
                        borderRadius: 6,
                        overflow: "hidden",
                        background: "#f3f4f6",
                      }}
                    >
                      <iframe
                        title={`Estimate ${pdf.id} thumb`}
                        src={pdfThumbUrl(pdf.filename)}
                        style={{ width: "100%", height: "100%", border: "none", pointerEvents: "none" }}
                      />
                    </div>
                    <div style={{ minWidth: 0 }}>
                      <div
                        style={{
                          fontSize: 14,
                          fontWeight: 600,
                          color: "var(--text-primary)",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                        title={name}
                      >
                        {name}
                      </div>
                      <div style={{ fontSize: 12, color: "var(--text-secondary)" }}>
                        Current: {pdf.status || "Pending"}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>

            <label
              style={{
                display: "flex",
                alignItems: "center",
                gap: 8,
                marginTop: 16,
                fontSize: 13,
                color: "var(--text-primary)",
                cursor: "pointer",
              }}
            >
              <input
                type="checkbox"
                checked={declineOthers}
                onChange={(e) => setDeclineOthers(e.target.checked)}
              />
              Mark the other estimate(s) as Declined
            </label>

            <div style={{ display: "flex", justifyContent: "flex-end", gap: 10, marginTop: 20 }}>
              <button
                type="button"
                className="btn btn-light"
                onClick={() => setShowApproveEstimateModal(false)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn"
                onClick={confirmApproveEstimate}
                disabled={!approveSelectedId}
                style={{
                  background: approveSelectedId ? "#22c55e" : "#9ca3af",
                  color: "#fff",
                  cursor: approveSelectedId ? "pointer" : "not-allowed",
                }}
              >
                Confirm
              </button>
            </div>
          </div>
        </div>
      )}

      <div className="view-card">
        <div className="view-header-row">
          <div className="view-header-left">
            <h2 className="view-title">Work Order Details</h2>
            <div className="view-subtitle">
              <span className="pill">WO: {cleanedWo}</span>
              {allPoDisplay ? <span className="pill">PO: {allPoDisplay}</span> : null}
              <span className="pill subtle">Created: {createdDisplay}</span>
            </div>
          </div>

          <div className="view-actions">
            <button className="btn btn-outline" onClick={handlePrint}>
              Print Work Order
            </button>

            <button className="btn btn-primary" onClick={() => setQuoteChooserOpen(true)}>
              Print to Quote
            </button>

            {!editMode ? (
              <>
                <button className="btn btn-light" onClick={enterEditMode}>
                  Edit
                </button>
                <button className="btn btn-danger" onClick={handleDeleteWorkOrder} disabled={deleting}>
                  {deleting ? "Deleting…" : "Delete"}
                </button>
              </>
            ) : (
              <>
                <button className="btn btn-primary" onClick={handleSaveEdits} disabled={editSaving}>
                  {editSaving ? "Saving…" : "Save"}
                </button>
                <button className="btn btn-ghost" onClick={cancelEditMode} disabled={editSaving}>
                  Cancel
                </button>
              </>
            )}

            <button className="btn back-btn" onClick={goBack}>
              Back
            </button>
          </div>
        </div>

        {workOrder?.status === 'Scheduled' && workOrder?.scheduledDate && (() => {
          const scheduled = new Date(workOrder.scheduledDate);
          const today = new Date();
          today.setHours(0, 0, 0, 0);
          scheduled.setHours(0, 0, 0, 0);
          return scheduled < today;
        })() && (
          <div style={{
            background: 'rgba(220,38,38,0.15)',
            border: '1px solid #dc2626',
            borderRadius: 8,
            padding: '10px 16px',
            marginBottom: 16,
            display: 'flex',
            alignItems: 'center',
            gap: 8,
          }}>
            <span style={{ fontSize: 16 }}>⚠️</span>
            <span style={{ color: '#fca5a5', fontWeight: 600 }}>
              This work order was scheduled for {new Date(workOrder.scheduledDate).toLocaleDateString()} and has not been completed or updated.
            </span>
          </div>
        )}

        {/* ======================= BASIC INFO ======================= */}
        <div className="wo-stack">
          {/* LEFT: Details + status/tech */}
          <div className="wo-stack-head">
            <div className="wo-stack-meta">
              <div className="section-card">
                <h3 className="section-header" style={{display:'flex', alignItems:'center', justifyContent:'space-between'}}>
                  <span>Details</span>
                  <button className="btn btn-light" onClick={() => setShowNoteInput((v) => !v)}>
                    {showNoteInput ? "Cancel" : "Add Note"}
                  </button>
                </h3>

                {showNoteInput && (
                  <div className="add-note">
                    <textarea
                      className="control textarea"
                      value={newNote}
                      onChange={(e) => setNewNote(e.target.value)}
                      placeholder="Write your note here..."
                      rows={4}
                    />
                    <button className="btn btn-primary" onClick={handleAddNote}>
                      Submit Note
                    </button>
                  </div>
                )}

                {recentNotes.length ? (
                  <ul className="notes-list notes-list--compact">
                    {recentNotes.map((n, idx) => (
                      <li key={n.id ?? `${n.createdAt || "na"}-${idx}`} className="note-item">
                        <div className="note-header">
                          <small className="note-timestamp">
                            {fmtNoteTime(n.createdAt)}
                            {n.by ? ` — ${n.by}` : ""}
                          </small>
                          <button
                            type="button"
                            className="note-delete-btn"
                            title="Delete note"
                            aria-label="Delete note"
                            onClick={() => handleDeleteNote(n)}
                          >
                            ×
                          </button>
                        </div>
                        <p className="note-text">{n.text}</p>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="empty-text">No notes yet.</p>
                )}
              </div>

              <div className="section-card">
                <h3 className="section-header">Status & Assignment</h3>

                <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
                  {/* STATUS */}
                  <div>
                    <label
                      style={{
                        fontSize: 11,
                        fontWeight: 600,
                        letterSpacing: "0.08em",
                        color: "#6b7280",
                        display: "block",
                        marginBottom: 6,
                      }}
                    >
                      STATUS
                    </label>
                    {editMode ? (
                      <select
                        className="control select"
                        value={edit.status}
                        onChange={(e) => patchEdit({ status: e.target.value })}
                      >
                        <option value="" disabled>
                          Select status…
                        </option>
                        {STATUS_OPTIONS.map((opt) => (
                          <option key={opt} value={opt}>
                            {opt}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <div className="meta-inline">
                        <select
                          className="control select"
                          value={localStatus}
                          onChange={handleStatusChange}
                          disabled={statusSaving}
                        >
                          <option value="" disabled>
                            Select status…
                          </option>
                          {STATUS_OPTIONS.map((opt) => (
                            <option key={opt} value={opt}>
                              {opt}
                            </option>
                          ))}
                        </select>
                        {statusSaving ? <span className="tiny">Saving…</span> : null}
                      </div>
                    )}
                  </div>

                  {/* ASSIGNED TECHS */}
                  <div>
                    <label
                      style={{
                        fontSize: 11,
                        fontWeight: 600,
                        letterSpacing: "0.08em",
                        color: "#6b7280",
                        display: "block",
                        marginBottom: 8,
                      }}
                    >
                      ASSIGNED TECHS
                    </label>
                    <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
                      {techUsers.map((t) => {
                        const tid = Number(t.id);
                        const active = assignedTechIds.includes(tid);
                        return (
                          <button
                            key={t.id}
                            type="button"
                            disabled={techSaving}
                            onClick={async () => {
                              const next = active
                                ? assignedTechIds.filter((x) => x !== tid)
                                : [...assignedTechIds, tid];
                              setAssignedTechIds(next);
                              setLocalAssignedTo(next[0] != null ? String(next[0]) : "");
                              if (editMode) {
                                patchEdit({ assignedTo: next[0] != null ? String(next[0]) : "" });
                              }
                              try {
                                setTechSaving(true);
                                await api.put(
                                  `/work-orders/${id}/techs`,
                                  { userIds: next },
                                  { headers: authHeaders() }
                                );
                              } catch (e) {
                                console.error("Failed to save techs:", e);
                              } finally {
                                setTechSaving(false);
                              }
                            }}
                            style={{
                              padding: "8px 12px",
                              borderRadius: 20,
                              border: active ? "2px solid #3b82f6" : "2px solid #4b5563",
                              background: active ? "#1d4ed8" : "#374151",
                              color: active ? "#fff" : "#9ca3af",
                              fontSize: 13,
                              fontWeight: 500,
                              cursor: techSaving ? "wait" : "pointer",
                              opacity: techSaving ? 0.7 : 1,
                              textAlign: "center",
                            }}
                          >
                            {active ? "✓ " : ""}
                            {t.username}
                          </button>
                        );
                      })}
                    </div>
                    {techSaving ? <span className="tiny" style={{ marginTop: 6, display: "block" }}>Saving…</span> : null}
                  </div>
                </div>
              </div>
            </div>

            {/* RIGHT: Field stack */}
            <div className="wo-stack-fields">
              <div className="wo-row-2">
                <Field label="Work Order #">
                  {editMode ? (
                    <input
                      type="text"
                      className="control input"
                      value={edit.workOrderNumber}
                      onChange={(e) => patchEdit({ workOrderNumber: e.target.value })}
                    />
                  ) : (
                    <div className="value">{displayWO(workOrderNumber)}</div>
                  )}
                </Field>

                <Field label="PO #">
                  {editMode ? (
                    <input
                      type="text"
                      className="control input"
                      value={edit.poNumber}
                      onChange={(e) => patchEdit({ poNumber: e.target.value })}
                      placeholder="(optional)"
                    />
                  ) : allPoDisplay ? (
                    <div className="po-value">{allPoDisplay}</div>
                  ) : (
                    <PONumberEditor
                      orderId={woId}
                      initialPo={cleanedPo}
                      onSaved={(newPo) =>
                        setWorkOrder((prev) => ({
                          ...prev,
                          poNumber: newPo || null,
                        }))
                      }
                    />
                  )}
                </Field>
              </div>

              <div className="wo-row-3">
                <Field label="Customer">
                  {editMode ? (
                    <input
                      className="control input"
                      value={edit.customer}
                      onChange={(e) => patchEdit({ customer: e.target.value })}
                    />
                  ) : workOrder.customerId ? (
                    <div className="value">
                      <Link
                        to={`/customers/${workOrder.customerId}`}
                        style={{ color: "var(--accent-blue)", textDecoration: "none", fontWeight: 600 }}
                        onClick={(e) => e.stopPropagation()}
                      >
                        {customer || "—"}
                      </Link>
                    </div>
                  ) : (
                    <div className="value">{customer || "—"}</div>
                  )}
                </Field>

                <Field label="Customer Phone">
                  {editMode ? (
                    <input
                      type="tel"
                      className="control input"
                      value={edit.customerPhone}
                      onChange={(e) => patchEdit({ customerPhone: e.target.value })}
                    />
                  ) : (
                    <div className="value">{customerPhone || "—"}</div>
                  )}
                </Field>

                <Field label="Customer Email">
                  {editMode ? (
                    <input
                      type="email"
                      className="control input"
                      value={edit.customerEmail}
                      onChange={(e) => patchEdit({ customerEmail: e.target.value })}
                    />
                  ) : (
                    <div className="value">{customerEmail || "—"}</div>
                  )}
                </Field>
              </div>

              <Field
                label="Additional Contacts"
                hint={editMode ? "Extra numbers and emails — e.g. office line vs on-site contact" : null}
              >
                {editMode ? (
                  <div>
                    {(edit.extraContacts || []).map((c, i) => (
                      <div key={i} style={{ display: "flex", gap: 8, marginBottom: 8, alignItems: "center" }}>
                        <input
                          className="control input"
                          style={{ flex: "0 0 160px" }}
                          placeholder="Label (On-site, Office…)"
                          value={c.label}
                          onChange={(e) =>
                            patchEdit({
                              extraContacts: edit.extraContacts.map((x, j) =>
                                j === i ? { ...x, label: e.target.value } : x
                              ),
                            })
                          }
                        />
                        <input
                          className="control input"
                          type="tel"
                          style={{ flex: "0 0 160px" }}
                          placeholder="Phone"
                          value={c.phone}
                          onChange={(e) =>
                            patchEdit({
                              extraContacts: edit.extraContacts.map((x, j) =>
                                j === i ? { ...x, phone: e.target.value } : x
                              ),
                            })
                          }
                        />
                        <input
                          className="control input"
                          type="email"
                          style={{ flex: 1 }}
                          placeholder="Email"
                          value={c.email}
                          onChange={(e) =>
                            patchEdit({
                              extraContacts: edit.extraContacts.map((x, j) =>
                                j === i ? { ...x, email: e.target.value } : x
                              ),
                            })
                          }
                        />
                        <button
                          type="button"
                          title="Remove contact"
                          onClick={() =>
                            patchEdit({ extraContacts: edit.extraContacts.filter((_, j) => j !== i) })
                          }
                          style={{ background: "transparent", border: "none", color: "var(--accent-red, #dc2626)", fontSize: 18, cursor: "pointer", lineHeight: 1 }}
                        >
                          ✕
                        </button>
                      </div>
                    ))}
                    <button
                      type="button"
                      onClick={() =>
                        patchEdit({
                          extraContacts: [
                            ...(edit.extraContacts || []),
                            { label: "", phone: "", email: "" },
                          ],
                        })
                      }
                      style={{ padding: "6px 12px", borderRadius: 8, border: "1px solid var(--accent-blue, #3b82f6)", background: "transparent", color: "var(--accent-blue, #3b82f6)", cursor: "pointer", fontWeight: 600 }}
                    >
                      + Add Contact
                    </button>
                  </div>
                ) : extraContactsList.length ? (
                  <div className="value">
                    {extraContactsList.map((c, i) => (
                      <div key={i} style={{ marginBottom: 4 }}>
                        {c.label ? <strong>{c.label}: </strong> : null}
                        {c.phone ? (
                          <a href={`tel:${c.phone}`} style={{ color: "var(--accent-blue)", textDecoration: "none" }}>
                            {c.phone}
                          </a>
                        ) : null}
                        {c.phone && c.email ? " · " : null}
                        {c.email ? (
                          <a href={`mailto:${c.email}`} style={{ color: "var(--accent-blue)", textDecoration: "none" }}>
                            {c.email}
                          </a>
                        ) : null}
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="value">—</div>
                )}
              </Field>

              <Field label="Referral Source" hint={editMode ? "How did this work order come to us?" : null}>
                {editMode ? (
                  <>
                    <input
                      type="text"
                      className="control input"
                      list="vwo-referral-source-options"
                      placeholder="e.g. Google, Repeat customer, Referred by…"
                      value={edit.referralSource}
                      onChange={(e) => patchEdit({ referralSource: e.target.value })}
                    />
                    <datalist id="vwo-referral-source-options">
                      <option value="Google" />
                      <option value="Repeat customer" />
                      <option value="Referral" />
                      <option value="Yelp" />
                      <option value="Website" />
                    </datalist>
                  </>
                ) : (
                  <div className="value">{referralSource || "—"}</div>
                )}
              </Field>

              <div className="wo-row-2">
                <Field label="Site Location">
                  {editMode ? (
                    <textarea
                      className="control textarea"
                      rows={3}
                      value={edit.siteLocation}
                      onChange={(e) => patchEdit({ siteLocation: e.target.value })}
                    />
                  ) : (
                    <div className="value pre-wrap">{siteLocation || "—"}</div>
                  )}
                </Field>

                <Field label="Site Address">
                  {editMode ? (
                    <textarea
                      className="control textarea"
                      rows={3}
                      value={edit.siteAddress}
                      onChange={(e) => patchEdit({ siteAddress: e.target.value })}
                    />
                  ) : (
                    <div className="value pre-wrap">{siteAddress || "—"}</div>
                  )}
                </Field>
              </div>

              <Field label="Billing Address">
                {editMode ? (
                  <textarea
                    className="control textarea"
                    rows={4}
                    value={edit.billingAddress}
                    onChange={(e) => patchEdit({ billingAddress: e.target.value })}
                  />
                ) : (
                  <div className="value pre-wrap">{billingAddress || "—"}</div>
                )}
              </Field>

              <Field label="Problem Description">
                {editMode ? (
                  <textarea
                    className="control textarea"
                    rows={5}
                    value={edit.problemDescription}
                    onChange={(e) => patchEdit({ problemDescription: e.target.value })}
                  />
                ) : (
                  <div className="value pre-wrap">{problemDescription || "—"}</div>
                )}
              </Field>

              <Field
                label="Scheduled Date"
                hint={
                  editMode
                    ? null
                    : "Pick a date/time to schedule. Saving will set Status to Scheduled (unless already Completed)."
                }
              >
                {editMode ? (
                  <input
                    type="datetime-local"
                    className="control input"
                    value={scheduledDateInput || ""}
                    onChange={(e) => patchEdit({ scheduledDate: e.target.value })}
                  />
                ) : (
                  <div className="schedule-inline">
                    <input
                      ref={scheduleInputRef}
                      type="datetime-local"
                      className="control input"
                      value={quickScheduledDate || ""}
                      onChange={(e) => {
                        // ✅ UI only while user is choosing
                        setQuickScheduledDate(e.target.value);
                      }}
                      onBlur={(e) => {
                        // ✅ Save once when user is done
                        saveQuickSchedule(e.target.value);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.currentTarget.blur(); // triggers onBlur save
                        }
                      }}
                      disabled={scheduleSaving}
                    />

                    <button
                      type="button"
                      className="btn btn-light"
                      title="Open calendar"
                      onClick={() => tryOpenNativePicker(scheduleInputRef.current)}
                      disabled={scheduleSaving}
                    >
                      📅
                    </button>

                    {scheduleSaving ? <span className="tiny">Saving…</span> : null}
                  </div>
                )}
              </Field>
            </div>
          </div>
        </div>

        {/* (rest of your attachments/notes rendering stays exactly the same) */}
        {/* Sign-Off / Residential Contract (Sign-Off) section moved to the BOTTOM (below Draw Notes). */}

        {/* ======================= Estimates (combined: CRM estimates + uploaded PDFs) ======================= */}
        <div className="section-card">
          <h3 className="section-header">
            Estimates
            <span style={{ display: "flex", gap: 8, marginLeft: "auto" }}>
              <input
                ref={estimateFileRef}
                type="file"
                accept=".pdf,application/pdf"
                multiple
                style={{ display: "none" }}
                onChange={handleAddEstimatePdf}
              />
              <button
                type="button"
                className="btn btn-light"
                style={{ fontSize: 12, padding: "4px 12px" }}
                disabled={busyEstimateUpload}
                onClick={() => estimateFileRef.current?.click()}
              >
                {busyEstimateUpload ? (estimateUploadLabel || "Uploading…") : "+ Upload Estimate PDF"}
              </button>
            </span>
          </h3>

          {/* CRM-created estimates list */}
          {linkedEstimates.length > 0 && (
            <div style={{ overflowX: "auto" }}>
              <table style={{ width: "100%", borderCollapse: "collapse" }}>
                <thead>
                  <tr>
                    <th style={{ padding: "10px 16px", textAlign: "left", fontSize: 12, fontWeight: 700, color: "var(--text-secondary)", textTransform: "uppercase", letterSpacing: "0.05em", borderBottom: "1px solid var(--border-color)" }}>Project</th>
                    <th style={{ padding: "10px 16px", textAlign: "left", fontSize: 12, fontWeight: 700, color: "var(--text-secondary)", textTransform: "uppercase", letterSpacing: "0.05em", borderBottom: "1px solid var(--border-color)" }}>Status</th>
                    <th style={{ padding: "10px 16px", textAlign: "right", fontSize: 12, fontWeight: 700, color: "var(--text-secondary)", textTransform: "uppercase", letterSpacing: "0.05em", borderBottom: "1px solid var(--border-color)" }}>Total</th>
                    <th style={{ padding: "10px 16px", textAlign: "left", fontSize: 12, fontWeight: 700, color: "var(--text-secondary)", textTransform: "uppercase", letterSpacing: "0.05em", borderBottom: "1px solid var(--border-color)" }}>Date</th>
                  </tr>
                </thead>
                <tbody>
                  {linkedEstimates.map((est) => {
                    const estTotal = Number(est.total) || 0;
                    const estStatusStyle = (() => {
                      const sl = (est.status || "").toLowerCase();
                      if (sl === "sent") return { background: "rgba(0,113,227,0.1)", color: "var(--accent-blue)" };
                      if (sl === "accepted") return { background: "rgba(52,199,89,0.12)", color: "#34c759" };
                      if (sl === "declined") return { background: "rgba(255,59,48,0.12)", color: "#ff3b30" };
                      return { background: "rgba(142,142,147,0.12)", color: "#8e8e93" };
                    })();
                    return (
                      <tr
                        key={est.id}
                        style={{ cursor: "pointer", borderBottom: "1px solid var(--border-color)", transition: "var(--transition-fast)" }}
                        onClick={() => navigate(`/estimates/${est.id}`)}
                        onMouseEnter={(ev) => { ev.currentTarget.style.background = "var(--bg-hover)"; }}
                        onMouseLeave={(ev) => { ev.currentTarget.style.background = ""; }}
                      >
                        <td style={{ padding: "12px 16px", fontSize: 14, color: "var(--text-primary)" }}>{est.projectName || "—"}</td>
                        <td style={{ padding: "12px 16px" }}>
                          <span style={{ ...estStatusStyle, display: "inline-block", padding: "3px 10px", borderRadius: 999, fontSize: 12, fontWeight: 600 }}>
                            {est.status || "Draft"}
                          </span>
                        </td>
                        <td style={{ padding: "12px 16px", fontSize: 14, fontWeight: 700, textAlign: "right", fontVariantNumeric: "tabular-nums", color: "var(--text-primary)" }}>
                          {"$" + estTotal.toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ",")}
                        </td>
                        <td style={{ padding: "12px 16px", fontSize: 14, color: "var(--text-secondary)" }}>
                          {est.issueDate ? new Date(est.issueDate).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }) : "—"}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {/* Uploaded estimate PDFs — each is its own card */}
          {(estimatePdfs.length > 0 || estimateHref) && (
            <div className="po-pdf-grid">
              {estimatePdfs.map((pdf) => {
                const href = pdfThumbUrl(pdf.filename);
                const name = pdf.originalName || (pdf.filename || "").split("/").pop() || "estimate.pdf";
                const qbMoney = (n) => "$" + (Number(n) || 0).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
                const qbLabel = (pdf.qbDocNumber || pdf.amount != null)
                  ? `QB Est${pdf.qbDocNumber ? ` #${pdf.qbDocNumber}` : ""}${pdf.amount != null ? ` — ${qbMoney(pdf.amount)}` : ""}`
                  : null;
                const status = pdf.status || "Pending";
                const isApproved = status === "Approved";
                const isDeclined = status === "Declined";
                const statusBg = isApproved ? "#22c55e" : isDeclined ? "#6b7280" : "#f59e0b";
                return (
                  <div
                    className="po-pdf-card"
                    key={`pdf-${pdf.id}`}
                    style={{
                      position: "relative",
                      border: isApproved
                        ? "2px solid #22c55e"
                        : isDeclined
                        ? "2px solid #6b7280"
                        : undefined,
                      opacity: isDeclined ? 0.5 : 1,
                    }}
                  >
                    <select
                      value={status}
                      onChange={async (e) => {
                        const newStatus = e.target.value;
                        const prevStatus = pdf.status || "Pending";
                        setEstimatePdfs((prev) =>
                          prev.map((p) => (p.id === pdf.id ? { ...p, status: newStatus } : p))
                        );
                        try {
                          await api.put(
                            `/work-orders/${id}/estimate-pdfs/${pdf.id}/status`,
                            { status: newStatus },
                            { headers: authHeaders() }
                          );
                        } catch (err) {
                          console.error("Failed to update estimate PDF status:", err);
                          alert(err?.response?.data?.error || "Failed to update status.");
                          setEstimatePdfs((prev) =>
                            prev.map((p) => (p.id === pdf.id ? { ...p, status: prevStatus } : p))
                          );
                        }
                      }}
                      style={{
                        position: "absolute",
                        top: 8,
                        right: 8,
                        zIndex: 2,
                        padding: "2px 8px",
                        borderRadius: 12,
                        fontSize: 11,
                        fontWeight: 600,
                        background: statusBg,
                        color: "#fff",
                        border: "none",
                        cursor: "pointer",
                      }}
                    >
                      <option value="Pending">Pending</option>
                      <option value="Approved">Approved</option>
                      <option value="Declined">Declined</option>
                    </select>
                    <div className="po-pdf-thumbnail">
                      <iframe title={`Estimate PDF ${pdf.id}`} src={href} />
                    </div>
                    <a
                      href={href}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="po-pdf-label"
                      title={name}
                    >
                      {name}
                    </a>
                    {qbLabel ? (
                      <div className="tiny" style={{ fontWeight: 600, color: "var(--text-primary)", padding: "0 8px" }}>
                        {qbLabel}
                      </div>
                    ) : null}
                    {pdf.docDate ? (
                      <div className="tiny" style={{ color: "var(--text-secondary)", padding: "0 8px" }}>
                        {new Date(pdf.docDate).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}
                      </div>
                    ) : null}
                    {(() => {
                      const lastSend = estimateSends.find((s) => s.estimatePdfId === pdf.id) || null;
                      return lastSend ? (
                        <div className="tiny" style={{ color: "#1b5e20", padding: "0 8px", fontWeight: 600 }}>
                          ✉ Sent to {lastSend.sentTo} on {new Date(lastSend.sentAt).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}
                        </div>
                      ) : null;
                    })()}
                    {/* Three actions fit one row comfortably (~215px of 227px), but they use
                        the same content-sized .po-btn-card classes as the invoice card so the
                        cards read as one family and neither can overlap at narrow widths. */}
                    <div className="po-pdf-actions">
                      <button
                        type="button"
                        className="po-btn-card"
                        onClick={() => openLightbox("pdf", href, name)}
                      >
                        Expand
                      </button>
                      <button
                        type="button"
                        className="po-btn-card po-btn-card--green"
                        onClick={() => openEstimateSend(pdf.id)}
                      >
                        Send
                      </button>
                      <button
                        type="button"
                        className="po-btn-card po-btn-card--danger"
                        onClick={() => handleRemoveEstimatePdf(pdf.id)}
                        disabled={busyEstimateUpload}
                      >
                        Remove
                      </button>
                    </div>
                  </div>
                );
              })}

              {/* Legacy single estimatePdfPath card (backward compat) */}
              {estimateHref && (
                <div className="po-pdf-card" key="legacy-estimate-pdf">
                  <div className="po-pdf-thumbnail">
                    <iframe title="Estimate PDF" src={estimateHref} />
                  </div>
                  <a
                    href={estimateHref}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="po-pdf-label"
                    title={(estimatePdfPath || "").split("/").pop() || "estimate.pdf"}
                  >
                    {(estimatePdfPath || "").split("/").pop() || "estimate.pdf"}
                  </a>
                  <div className="po-pdf-actions" style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                    <button
                      type="button"
                      className="po-btn-expand"
                      onClick={() => openLightbox("pdf", estimateHref, "Estimate PDF")}
                    >
                      Expand
                    </button>
                    <button
                      type="button"
                      className="po-btn-expand"
                      onClick={handleRemoveLegacyEstimatePdf}
                      disabled={busyEstimateUpload}
                      style={{ background: "#dc2626", color: "#ffffff", borderColor: "#dc2626" }}
                    >
                      Remove
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Empty state — only when no estimates of any kind exist */}
          {linkedEstimates.length === 0 && estimatePdfs.length === 0 && !estimateHref && (
            <p className="empty-text" style={{ padding: "20px" }}>
              No estimates linked to this work order.
            </p>
          )}
        </div>

        {/* ======================= Linked Invoices ======================= */}
        <div className="section-card">
          <h3 className="section-header">
            Invoices
            <span style={{ display: "flex", gap: 8, marginLeft: "auto" }}>
              <button
                type="button"
                className="btn btn-light"
                style={{ fontSize: 12, padding: "4px 12px" }}
                onClick={() => openQbModal("Invoice")}
              >
                + Upload Invoice PDF
              </button>
            </span>
          </h3>
          {(() => {
            // Every uploaded invoice (has a stored PDF) renders as its OWN card — N invoices → N cards.
            // Split by presence of a PDF, NOT qbDocNumber: a QB invoice uploaded without a typed
            // number must still show as a card (previously it fell into the "CRM" table, which is
            // what made WO 476 look like a corrupted split). Truly CRM-generated rows (no PDF) go in the table.
            const uploadedInvoices = linkedInvoices.filter((inv) => inv.pdfPath);
            const crmInvoices = linkedInvoices.filter((inv) => !inv.pdfPath);
            const money = (n) => "$" + (Number(n) || 0).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
            return (
              <>
                {uploadedInvoices.length > 0 && (
                  <div className="po-pdf-grid">
                    {uploadedInvoices.map((inv) => {
                      const href = inv.pdfPath ? pdfThumbUrl(inv.pdfPath) : null;
                      const total = Number(inv.total) || 0;
                      const paid = Number(inv.amountPaid) || 0;
                      // What's still owed on THIS invoice — the Payment button hides once it's cleared.
                      const money2Out = Math.max(0, Math.round((total - paid) * 100) / 100);
                      const sl = (inv.status || "").toLowerCase();
                      const badgeBg = sl === "paid" ? "#22c55e" : (sl === "partial" || sl === "sent") ? "#f59e0b" : "#6b7280";
                      const invNo = inv.qbDocNumber || inv.invoiceNumber || inv.id;
                      const label = `Invoice${invNo ? ` #${invNo}` : ""} — ${money(total)} — ${inv.status || "Sent"}`;
                      return (
                        <div className="po-pdf-card" key={`inv-${inv.id}`} style={{ position: "relative" }}>
                          <span style={{ position: "absolute", top: 8, right: 8, zIndex: 2, padding: "2px 8px", borderRadius: 12, fontSize: 11, fontWeight: 700, background: badgeBg, color: "#fff" }}>
                            {inv.status || "Sent"}
                          </span>
                          {href ? (
                            <div className="po-pdf-thumbnail">
                              <iframe title={`Invoice ${inv.id}`} src={href} />
                            </div>
                          ) : (
                            <div className="po-pdf-thumbnail" style={{ display: "flex", alignItems: "center", justifyContent: "center", color: "var(--text-secondary)", fontSize: 12 }}>No PDF</div>
                          )}
                          <div className="po-pdf-label" title={label} style={{ fontWeight: 600 }}>{label}</div>
                          <div className="tiny" style={{ color: "var(--text-secondary)", padding: "0 8px" }}>
                            {inv.docDate || inv.issueDate ? new Date(inv.docDate || inv.issueDate).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }) : "No date"}
                            {inv.dueDate ? ` • Due ${new Date(inv.dueDate).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}` : ""}
                            {sl === "partial" ? ` • Paid ${money(paid)} of ${money(total)}` : ""}
                          </div>
                          {(() => {
                            const lastSend = invoiceSends.find((s) => s.invoiceId === inv.id) || null;
                            return lastSend ? (
                              <div className="tiny" style={{ color: "#1b5e20", padding: "0 8px", fontWeight: 600 }}>
                                ✉ Sent to {lastSend.sentTo} on {new Date(lastSend.sentAt).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}
                              </div>
                            ) : null;
                          })()}
                          <PaymentHistory
                            invoiceId={inv.id}
                            payments={invoicePayments[inv.id]}
                            onChanged={onPaymentChanged}
                          />
                          {/* Five actions don't fit one 227px-wide row (they need ~276px), so they
                              split: green primary pair on top, compact secondaries underneath. */}
                          <div className="po-card-actions">
                            <div className="po-pdf-actions po-card-actions-primary">
                              <button type="button" className="po-btn-card po-btn-card--green" onClick={() => openInvoiceSend(inv.id)}>Send</button>
                              {money2Out > 0 && (
                                <button
                                  type="button"
                                  className="po-btn-card po-btn-card--green"
                                  onClick={() => setPayModal({ id: inv.id, label: `Invoice #${invNo}`, customer: workOrder?.customer || "", total, outstanding: money2Out })}
                                >
                                  Record Payment
                                </button>
                              )}
                            </div>
                            <div className="po-pdf-actions">
                              {href && (
                                <button type="button" className="po-btn-card" onClick={() => openLightbox("pdf", href, label)}>Expand</button>
                              )}
                              <button type="button" className="po-btn-card" onClick={() => openQbModal("Invoice", inv)}>Edit</button>
                              <button type="button" className="po-btn-card po-btn-card--danger" onClick={() => deleteUploadedInvoice(inv.id)}>Remove</button>
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}

                {crmInvoices.length > 0 && (
                  <div style={{ overflowX: "auto" }}>
                    <table style={{ width: "100%", borderCollapse: "collapse" }}>
                      <thead>
                        <tr>
                          <th style={{ padding: "10px 16px", textAlign: "left", fontSize: 12, fontWeight: 700, color: "var(--text-secondary)", textTransform: "uppercase", letterSpacing: "0.05em", borderBottom: "1px solid var(--border-color)" }}>Invoice #</th>
                          <th style={{ padding: "10px 16px", textAlign: "left", fontSize: 12, fontWeight: 700, color: "var(--text-secondary)", textTransform: "uppercase", letterSpacing: "0.05em", borderBottom: "1px solid var(--border-color)" }}>Status</th>
                          <th style={{ padding: "10px 16px", textAlign: "right", fontSize: 12, fontWeight: 700, color: "var(--text-secondary)", textTransform: "uppercase", letterSpacing: "0.05em", borderBottom: "1px solid var(--border-color)" }}>Total</th>
                          <th style={{ padding: "10px 16px", textAlign: "right", fontSize: 12, fontWeight: 700, color: "var(--text-secondary)", textTransform: "uppercase", letterSpacing: "0.05em", borderBottom: "1px solid var(--border-color)" }}>Balance Due</th>
                          <th style={{ padding: "10px 16px", textAlign: "left", fontSize: 12, fontWeight: 700, color: "var(--text-secondary)", textTransform: "uppercase", letterSpacing: "0.05em", borderBottom: "1px solid var(--border-color)" }}>Date</th>
                        </tr>
                      </thead>
                      <tbody>
                        {crmInvoices.map((inv) => {
                          const invTotal = Number(inv.total) || 0;
                          const balance = Number(inv.balanceDue) || 0;
                          const invStatusStyle = (() => {
                            const sl = (inv.status || "").toLowerCase();
                            if (sl === "sent") return { background: "rgba(0,113,227,0.1)", color: "var(--accent-blue)" };
                            if (sl === "partial") return { background: "rgba(255,159,10,0.12)", color: "#ff9f0a" };
                            if (sl === "paid") return { background: "rgba(52,199,89,0.12)", color: "#34c759" };
                            if (sl === "overdue") return { background: "rgba(255,59,48,0.12)", color: "#ff3b30" };
                            if (sl === "void") return { background: "rgba(142,142,147,0.12)", color: "#636366" };
                            return { background: "rgba(142,142,147,0.12)", color: "#8e8e93" };
                          })();
                          return (
                            <tr
                              key={inv.id}
                              style={{ cursor: "pointer", borderBottom: "1px solid var(--border-color)", transition: "var(--transition-fast)" }}
                              onClick={() => navigate(`/invoices/${inv.id}`)}
                              onMouseEnter={(ev) => { ev.currentTarget.style.background = "var(--bg-hover)"; }}
                              onMouseLeave={(ev) => { ev.currentTarget.style.background = ""; }}
                            >
                              <td style={{ padding: "12px 16px", fontSize: 14, fontWeight: 600, color: "var(--text-primary)" }}>{inv.invoiceNumber || "—"}</td>
                              <td style={{ padding: "12px 16px" }}>
                                <span style={{ ...invStatusStyle, display: "inline-block", padding: "3px 10px", borderRadius: 999, fontSize: 12, fontWeight: 600 }}>
                                  {inv.status || "Draft"}
                                </span>
                              </td>
                              <td style={{ padding: "12px 16px", fontSize: 14, fontWeight: 700, textAlign: "right", fontVariantNumeric: "tabular-nums", color: "var(--text-primary)" }}>
                                {money(invTotal)}
                              </td>
                              <td style={{ padding: "12px 16px", fontSize: 14, fontWeight: 700, textAlign: "right", fontVariantNumeric: "tabular-nums", color: balance > 0 ? "#ff3b30" : "var(--text-primary)" }}>
                                {money(balance)}
                              </td>
                              <td style={{ padding: "12px 16px", fontSize: 14, color: "var(--text-secondary)" }}>
                                {inv.issueDate ? new Date(inv.issueDate).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }) : "—"}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}

                {linkedInvoices.length === 0 && (
                  <p className="empty-text" style={{ padding: "20px" }}>No invoices linked to this work order.</p>
                )}
              </>
            );
          })()}
        </div>

        {/* ======================= PO PDFs (Multi-PO) ======================= */}
        <div className="section-card">
          <h3 className="section-header">Purchase Order PDFs</h3>

          {poList.length > 0 ? (
            <div className="po-pdf-grid">
              {poList.map((po) => {
                const href = po.poPdfPath ? pdfThumbUrl(po.poPdfPath) : null;
                const label = [po.poSupplier, po.poNumber ? `PO# ${po.poNumber}` : null].filter(Boolean).join(" \u2014 ") || "PO PDF";
                return (
                  <div key={po.id} className="po-pdf-card">
                    {po.poPickedUp ? <span className="po-pdf-badge">Picked Up</span> : null}

                    {href ? (
                      <div className="po-pdf-thumbnail" onClick={() => openLightbox("pdf", href, label)} role="button" tabIndex={0}>
                        <iframe title={label} src={href} />
                      </div>
                    ) : (
                      <div className="po-pdf-no-file">No PDF</div>
                    )}

                    <div className="po-pdf-label" title={label}>{label}</div>

                    <div style={{ padding: "0 8px", display: "flex", alignItems: "center", gap: 6 }}>
                      <span className="tiny" style={{ color: "var(--text-secondary)" }}>Cost $</span>
                      <input
                        type="number" step="0.01" min="0"
                        defaultValue={po.amount != null ? String(po.amount) : ""}
                        placeholder="0.00"
                        onBlur={(e) => savePoAmount(po.id, e.target.value.trim())}
                        title="Material cost for this PO — feeds the P&L COGS"
                        style={{ width: 90, padding: "4px 6px", borderRadius: 6, border: "1px solid var(--border-color)", background: "var(--bg-secondary)", color: "var(--text-primary)", fontSize: 12 }}
                      />
                    </div>

                    <div className="po-pdf-actions">
                      {href ? (
                        <button
                          type="button"
                          className="po-btn-expand"
                          onClick={() => openLightbox("pdf", href, label)}
                        >
                          Expand
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="po-btn-delete"
                        onClick={() => handleDeletePo(po.id)}
                        title="Delete PO"
                      >
                        ✕
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <p className="empty-text" style={{ padding: "20px" }}>No PO PDFs attached.</p>
          )}

          <div className="row-actions" style={{ padding: "0 20px 16px" }}>
            <label className="btn btn-light po-add-btn">
              <span className="po-add-icon">+</span>
              {busyPoUpload ? "Uploading…" : "Add PO PDF"}
              <input
                type="file"
                accept="application/pdf"
                onChange={handleUploadOrReplacePoPdf}
                style={{ display: "none" }}
                disabled={busyPoUpload}
              />
            </label>
          </div>
        </div>

        {/* ======================= Other PDFs ======================= */}
        <div className="section-card">
          <h3 className="section-header">Other PDF Attachments</h3>

          {otherPdfAttachments.length ? (
            <div className="attachments-grid">
              {otherPdfAttachments.map((relPath, i) => {
                const href = pdfThumbUrl(relPath);
                const fileName = relPath.split("/").pop() || `attachment-${i + 1}.pdf`;
                return (
                  <FileTile
                    key={`${relPath}-${i}`}
                    kind="pdf"
                    href={href}
                    fileName={fileName}
                    onExpand={() => openLightbox("pdf", href, fileName)}
                    onDelete={() => handleDeleteAttachment(relPath)}
                  />
                );
              })}
            </div>
          ) : (
            <p className="empty-text">No other PDFs attached.</p>
          )}

          <div className="row-actions" style={{ padding: "0 20px 16px" }}>
            <label className="btn btn-light po-add-btn">
              <span className="po-add-icon">+</span>
              {busyOtherPdfUpload ? "Uploading…" : "Add PDF"}
              <input
                type="file"
                accept=".pdf,application/pdf"
                onChange={handleUploadOtherPdf}
                style={{ display: "none" }}
                disabled={busyOtherPdfUpload}
              />
            </label>
          </div>
        </div>

        {/* ======================= Before Photos ======================= */}
        {/* Creation-time photos only. Scoped Download All — it never reaches the
            general Image Attachments below. */}
        <div className="section-card">
          <div className="section-row">
            <h3 className="section-header" style={{ margin: 0 }}>
              Before Photos
            </h3>

            <div className="section-actions">
              <button
                className="btn btn-outline"
                onClick={() => downloadMany(beforePhotoImages)}
                disabled={!beforePhotoImages.length}
              >
                Download All
              </button>
            </div>
          </div>

          {beforePhotoImages.length ? (
            <div className="attachments-grid">
              {beforePhotoImages.map((relPath, i) => {
                const href = urlFor(relPath);
                const fileName = relPath.split("/").pop() || `before-${i + 1}.jpg`;
                return (
                  <FileTile
                    key={`${relPath}-${i}`}
                    kind="image"
                    href={href}
                    fileName={fileName}
                    onExpand={() =>
                      openPhotoLightbox(
                        beforePhotoImages,
                        i,
                        (k, n) => k.split("/").pop() || `before-${n + 1}.jpg`
                      )
                    }
                    onDelete={() => handleDeleteAttachment(relPath)}
                  />
                );
              })}
            </div>
          ) : (
            <p className="empty-text">No before photos.</p>
          )}
        </div>

        {/* ======================= Photos ======================= */}
        <div className="section-card">
          <div className="section-row">
            <h3 className="section-header" style={{ margin: 0 }}>
              Image Attachments
            </h3>

            <div className="section-actions">
              <button className="btn btn-outline" onClick={() => downloadMany(generalPhotoImages)} disabled={!generalPhotoImages.length}>
                Download All Photos
              </button>

              <button className="btn btn-outline" onClick={() => printAllPhotos(generalPhotoImages.map(urlFor))} disabled={!generalPhotoImages.length}>
                Print All Photos
              </button>

              <label className="btn btn-light">
                {busyImageUpload ? (imageUploadLabel || "Uploading…") : "Upload Photos"}
                <input
                  type="file"
                  accept="image/*"
                  multiple
                  onChange={handleUploadImageAttachment}
                  style={{ display: "none" }}
                  disabled={busyImageUpload}
                />
              </label>
            </div>
          </div>

          {generalPhotoImages.length ? (
            <div className="attachments-grid">
              {generalPhotoImages.map((relPath, i) => {
                const href = urlFor(relPath);
                const fileName = relPath.split("/").pop() || `image-${i + 1}.jpg`;
                return (
                  <FileTile
                    key={`${relPath}-${i}`}
                    kind="image"
                    href={href}
                    fileName={fileName}
                    onExpand={() =>
                      openPhotoLightbox(
                        generalPhotoImages,
                        i,
                        (k, n) => k.split("/").pop() || `image-${n + 1}.jpg`
                      )
                    }
                    onDelete={() => handleDeleteAttachment(relPath)}
                  />
                );
              })}
            </div>
          ) : (
            <p className="empty-text">No images attached.</p>
          )}
        </div>

        {/* ======================= Draw Notes ======================= */}
        <div className="section-card">
          <div className="section-row">
            <h3 className="section-header" style={{ margin: 0 }}>
              Draw Notes
            </h3>

            <button className="btn btn-outline" onClick={() => downloadMany(drawNoteImages)} disabled={!drawNoteImages.length}>
              Download All Draw Notes
            </button>
          </div>

          {drawNoteImages.length ? (
            <div className="attachments-grid">
              {drawNoteImages.map((relPath, i) => {
                const href = urlFor(relPath);
                const fileName = relPath.split("/").pop() || `draw-note-${i + 1}.jpg`;
                return (
                  <FileTile
                    key={`${relPath}-${i}`}
                    kind="image"
                    href={href}
                    fileName={fileName}
                    onExpand={() =>
                      openPhotoLightbox(
                        drawNoteImages,
                        i,
                        (k, n) => k.split("/").pop() || `draw-note-${n + 1}.jpg`
                      )
                    }
                    onDelete={() => handleDeleteAttachment(relPath)}
                  />
                );
              })}
            </div>
          ) : (
            <p className="empty-text">No draw notes attached.</p>
          )}
        </div>

        {/* ======================= Sign-Off (contract for residential, else sheet) — BOTTOM ======================= */}
        <div className="section-card">
          {residentialContract ? renderContractSignOff() : (
          <>
          <h3 className="section-header">Sign-Off Sheet PDF</h3>

          {signedHref ? (
            <div className="attachments-grid">
              <FileTile
                kind="pdf"
                href={signedHref}
                fileName={(pdfPath || "").split("/").pop() || "signed.pdf"}
                onExpand={() => openLightbox("pdf", signedHref, "Signed PDF")}
              />
            </div>
          ) : (
            <div>
              <p className="empty-text">No PDF attached.</p>
              <label className="btn btn-light">
                {busyReplace ? "Uploading…" : "Upload Signed PDF"}
                <input
                  type="file"
                  accept="application/pdf"
                  onChange={handleReplacePdfUpload}
                  style={{ display: "none" }}
                  disabled={busyReplace}
                />
              </label>
            </div>
          )}

          {signedHref && (
            <div className="row-actions">
              <a className="btn btn-outline" href={signedHref} target="_blank" rel="noreferrer">
                Open in new tab
              </a>
              <label className="btn btn-light">
                {busyReplace ? "Replacing…" : "Replace Signed PDF"}
                <input
                  type="file"
                  accept="application/pdf"
                  onChange={handleReplacePdfUpload}
                  style={{ display: "none" }}
                  disabled={busyReplace}
                />
              </label>
              <label className="checkline">
                <input
                  type="checkbox"
                  checked={keepOldInAttachments}
                  onChange={(e) => setKeepOldInAttachments(e.target.checked)}
                />
                Move existing signed PDF to attachments
              </label>
            </div>
          )}
          </>
          )}
        </div>


      </div>
    </div>
  );
}
