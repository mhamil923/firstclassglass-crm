import React, { useState, useEffect, useRef, useMemo } from "react";
import { useNavigate, useLocation } from "react-router-dom";
import api from "./api";
import "./AddWorkOrder.css";

// Keep this in sync with CalendarPage.js and server DEFAULT_WINDOW_MINUTES
const DEFAULT_WINDOW_MIN = 120;

// Downscale/compress a camera photo before upload (canvas — no extra dependency).
// Matches the Field-tech-app: max 1600px longest edge, ~80% JPEG. A 5.7MB photo
// becomes a few hundred KB, which is what actually fixes the upload timeouts.
// Non-images and any failure fall through to the original file untouched.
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
    if (!blob) return file;
    // If compression somehow produced a bigger file, keep the original.
    if (blob.size >= file.size) return file;
    const base = (file.name || "photo").replace(/\.[^.]+$/, "");
    return new File([blob], `${base}.jpg`, { type: "image/jpeg", lastModified: Date.now() });
  } catch {
    return file; // e.g. HEIC that the browser can't decode — send as-is
  }
}

/* -------------------------------------------------------------------------- */
/* Address normalization for the "Same as …" copy handlers.                   */
/*                                                                            */
/* People type the billing textarea the way an address is printed on an        */
/* envelope, which often leaves a trailing comma on a line:                    */
/*     Lakeview Townhomes                                                      */
/*     168 N Gregory St,                                                       */
/*     Aurora, IL 60504, USA                                                   */
/* Joining those lines with ", " used to yield "168 N Gregory St,, Aurora, …". */
/* Strip the trailing comma off each line BEFORE joining, and collapse any     */
/* residual doubles as a backstop (a line could end ",," on its own).          */
/* -------------------------------------------------------------------------- */

// One address line: trimmed, with any trailing commas (and the space before
// them) removed. "168 N Gregory St, " -> "168 N Gregory St".
const cleanAddressLine = (line) =>
  String(line ?? "")
    .trim()
    .replace(/[\s,]+$/, "");

// Billing textarea -> non-empty, cleaned lines.
const addressLines = (raw) =>
  String(raw ?? "")
    .split(/\r?\n/)
    .map(cleanAddressLine)
    .filter(Boolean);

// Join cleaned lines into a single-line address, collapsing any ",," that
// survives (e.g. a line that was literally "," between two real lines).
const joinAddressLines = (lines) =>
  lines
    .join(", ")
    .replace(/,\s*(?=,)/g, "")   // ",," / ", ," -> ","  (repeats collapse too)
    .replace(/\s{2,}/g, " ")
    .trim();

// Keep this list in sync with WorkOrders.js and server.js
const STATUS_LIST = [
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

function decodeRoleFromJWT() {
  try {
    const token = localStorage.getItem("jwt");
    if (!token) return null;
    const [, payload] = token.split(".");
    const json = JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/")));
    return json?.role || null;
  } catch {
    return null;
  }
}

function toEndTimeFromStartISO(localDateTimeStr) {
  if (!localDateTimeStr) return "";
  const [d, t] = localDateTimeStr.split("T");
  if (!d || !t) return "";
  const [hh, mm] = t.split(":").map((v) => parseInt(v, 10));
  if (Number.isNaN(hh) || Number.isNaN(mm)) return "";
  const start = new Date();
  start.setHours(hh, mm, 0, 0);
  const end = new Date(start.getTime() + DEFAULT_WINDOW_MIN * 60000);
  const eh = String(end.getHours()).padStart(2, "0");
  const em = String(end.getMinutes()).padStart(2, "0");
  return `${eh}:${em}`;
}

/* =========================
   ✅ Preview chip helpers
   (ONLY used for uploads)
========================= */
function formatBytes(bytes) {
  const n = Number(bytes || 0);
  if (!n) return "";
  const units = ["B", "KB", "MB", "GB"];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  const digits = i <= 1 ? 0 : 1;
  return `${v.toFixed(digits)} ${units[i]}`;
}

function FileChip({ file, onRemove }) {
  if (!file) return null;

  return (
    <div className="awo-chip" title={file.name}>
      <div className="awo-chip-left">
        <div className="awo-chip-name">{file.name}</div>
        <div className="awo-chip-meta">
          {file.type ? file.type : "file"}
          {file.size ? ` • ${formatBytes(file.size)}` : ""}
        </div>
      </div>

      <button
        type="button"
        className="awo-chip-x"
        onClick={onRemove}
        aria-label="Remove file"
        title="Remove"
      >
        ×
      </button>
    </div>
  );
}

export default function AddWorkOrder() {
  const navigate = useNavigate();
  const location = useLocation();
  const role = decodeRoleFromJWT();

  const fromPath = useMemo(() => {
    // supports coming from anywhere (Work Orders, Calendar, History, etc.)
    return location.state?.from || "/work-orders";
  }, [location.state]);

  // ---- form state
  const [workOrder, setWorkOrder] = useState({
    customer: "",
    workOrderNumber: "",
    poNumber: "",
    siteLocation: "",
    siteAddress: "",
    billingAddress: "",
    problemDescription: "",
    status: "Needs to be Scheduled",
    assignedTo: "",
    customerPhone: "",
    customerEmail: "",
    scheduledDate: "",
    customerId: null,
    referralSource: "",
  });

  const [pdfFile, setPdfFile] = useState(null);
  const [estimatePdfFile, setEstimatePdfFile] = useState(null);
  const [photos, setPhotos] = useState([]); // multiple site photos
  // Additional contacts (office vs on-site): rows of { label, phone, email }
  const [extraContacts, setExtraContacts] = useState([]);

  // PDF extraction state
  const [extractPdfFile, setExtractPdfFile] = useState(null);
  const [extracting, setExtracting] = useState(false);
  const [extractResult, setExtractResult] = useState(null); // { type: 'success'|'warning'|'error', message, fields }

  // ✅ refs so removing the chip also clears the native <input type="file">
  const pdfInputRef = useRef(null);
  const estimateInputRef = useRef(null);
  const photoInputRef = useRef(null);
  const extractPdfInputRef = useRef(null);

  const [customers, setCustomers] = useState([]);
  const [techs, setTechs] = useState([]);
  const [showCustomerDropdown, setShowCustomerDropdown] = useState(false);
  const customerDropdownRef = useRef(null);

  const [submitting, setSubmitting] = useState(false);
  const [submitLabel, setSubmitLabel] = useState(""); // "Uploading photo 2 of 3…"
  const [loadingRefs, setLoadingRefs] = useState(false);

  // Multi-tech assignment (drives the primary `assignedTo` and `/techs` endpoint).
  const [assignedTechIds, setAssignedTechIds] = useState([]);

  // Residential job toggle — when checked, seeds a Draft residential_contracts row
  // after the WO is created so the Residential Contract card shows up on ViewWorkOrder.
  const [isResidential, setIsResidential] = useState(false);
  const toggleAssignedTech = (id) => {
    const n = Number(id);
    setAssignedTechIds((prev) =>
      prev.includes(n) ? prev.filter((x) => x !== n) : [...prev, n]
    );
  };

  // Mutually exclusive: copy one address into the other and lock that field.
  // For "site from billing", split the billing textarea so line 1 → Site Location (Name)
  // and the remaining lines → Site Address.
  const [siteFromBilling, setSiteFromBilling] = useState(false);
  const [billingFromSite, setBillingFromSite] = useState(false);

  // Mapping is unchanged: line 1 -> Site Location (Name), the remaining lines
  // joined into Site Address. Only the normalization is new.
  function splitBillingForSite(billing) {
    const lines = addressLines(billing);
    if (lines.length >= 2) {
      return { siteLocation: lines[0], siteAddress: joinAddressLines(lines.slice(1)) };
    }
    // 0 or 1 usable lines: nothing to name the site with, so the whole thing
    // is the address (previously this returned the raw string untrimmed of
    // trailing commas).
    return { siteLocation: "", siteAddress: joinAddressLines(lines) };
  }

  useEffect(() => {
    if (siteFromBilling) {
      setWorkOrder((prev) => {
        const { siteLocation, siteAddress } = splitBillingForSite(prev.billingAddress);
        if (prev.siteLocation === siteLocation && prev.siteAddress === siteAddress) return prev;
        return { ...prev, siteLocation, siteAddress };
      });
    }
  }, [siteFromBilling, workOrder.billingAddress]);
  useEffect(() => {
    if (billingFromSite) {
      setWorkOrder((prev) => {
        const next = cleanAddressLine(prev.siteAddress);
        return prev.billingAddress === next ? prev : { ...prev, billingAddress: next };
      });
    }
  }, [billingFromSite, workOrder.siteAddress]);

  // Autocomplete for Site Address
  const siteAddressInputRef = useRef(null);
  const autocompleteRef = useRef(null);
  const gmapsReadyRef = useRef(false);

  // ---------- load reference data
  useEffect(() => {
    let mounted = true;
    setLoadingRefs(true);

    Promise.allSettled([
      api.get("/customers"),
      api.get("/users", { params: { assignees: 1 } }),
    ])
      .then(([cRes, uRes]) => {
        if (!mounted) return;

        if (cRes.status === "fulfilled") setCustomers(cRes.value.data || []);
        else console.error("Error loading customers:", cRes.reason);

        if (uRes.status === "fulfilled") {
          const list = (uRes.value.data || []).filter((u) => u.username !== "Mark");
          setTechs(list);
        } else {
          console.error("Error loading assignees:", uRes.reason);
        }
      })
      .finally(() => {
        if (mounted) setLoadingRefs(false);
      });

    return () => {
      mounted = false;
    };
  }, []);

  // ---------- auto-toggle status when picking a schedule
  useEffect(() => {
    if (workOrder.scheduledDate && workOrder.status !== "Scheduled") {
      setWorkOrder((prev) => ({ ...prev, status: "Scheduled" }));
    }
  }, [workOrder.scheduledDate]); // eslint-disable-line react-hooks/exhaustive-deps

  // ---------- Google Maps Autocomplete (Site Address only)
  useEffect(() => {
    const key = (process.env.REACT_APP_GOOGLE_MAPS_API_KEY || "").trim();
    if (!key) {
      console.warn("Google Maps API key missing; Places autocomplete disabled.");
      return;
    }

    if (window.google?.maps?.places?.Autocomplete) {
      gmapsReadyRef.current = true;
      initAutocomplete();
      return;
    }

    if (!window.__gmapsPromise) {
      window.__gmapsPromise = new Promise((resolve, reject) => {
        window.__initGMaps = () => resolve();
        const script = document.createElement("script");
        script.src = `https://maps.googleapis.com/maps/api/js?key=${key}&libraries=places&callback=__initGMaps`;
        script.async = true;
        script.defer = true;
        script.onerror = () => reject(new Error("Failed to load Google Maps"));
        document.body.appendChild(script);
      }).then(() => {
        delete window.__initGMaps;
      });
    }

    window.__gmapsPromise
      .then(() => {
        gmapsReadyRef.current = true;
        initAutocomplete();
      })
      .catch((err) => console.error(err));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function initAutocomplete() {
    if (!gmapsReadyRef.current || !window.google?.maps?.places?.Autocomplete) return;
    if (!siteAddressInputRef.current) return;

    try {
      const ac = new window.google.maps.places.Autocomplete(siteAddressInputRef.current, {
        types: ["address"],
        fields: ["formatted_address", "name", "geometry"],
      });
      ac.addListener("place_changed", () => {
        const place = ac.getPlace();
        const addr = place?.formatted_address || place?.name || siteAddressInputRef.current.value;
        setWorkOrder((prev) => ({ ...prev, siteAddress: addr }));
      });
      autocompleteRef.current = ac;
    } catch (e) {
      console.error("Failed to init Places Autocomplete:", e);
    }
  }

  const handleSiteAddressFocus = () => {
    if (!autocompleteRef.current) initAutocomplete();
  };

  const extractCustomerFromBilling = (addr) => {
    if (!addr) return "";
    // Same line cleaning as the address copy, so a typed "Lakeview Townhomes,"
    // doesn't become the customer's name with the comma attached.
    return addressLines(addr)[0] || "";
  };

  // Filter customers for dropdown
  const filteredCustomers = useMemo(() => {
    const q = (workOrder.customer || "").toLowerCase().trim();
    if (!q) return customers;
    return customers.filter(
      (c) =>
        (c.companyName || c.name || "").toLowerCase().includes(q) ||
        (c.contactName || "").toLowerCase().includes(q)
    );
  }, [customers, workOrder.customer]);

  // Select a customer from the dropdown
  const selectCustomer = (c) => {
    const name = c.companyName || c.name || "";
    const parts = [c.billingAddress, c.billingCity, c.billingState, c.billingZip].filter(Boolean);
    setWorkOrder((prev) => ({
      ...prev,
      customer: name,
      customerId: c.id,
      billingAddress: parts.length ? parts.join(", ") : prev.billingAddress,
      customerPhone: c.phone || prev.customerPhone,
      customerEmail: c.email || prev.customerEmail,
    }));
    setShowCustomerDropdown(false);
  };

  // Close dropdown on outside click
  useEffect(() => {
    const handler = (e) => {
      if (customerDropdownRef.current && !customerDropdownRef.current.contains(e.target)) {
        setShowCustomerDropdown(false);
      }
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, []);

  const handleChange = (e) => {
    const { name, value } = e.target;
    setWorkOrder((prev) => {
      const upd = { ...prev, [name]: value };

      if (name === "customer") {
        // Clear customerId when user types (they might be changing the name)
        upd.customerId = null;
        setShowCustomerDropdown(true);
      }

      if (name === "billingAddress") {
        const first = extractCustomerFromBilling(value);
        const prevAuto = extractCustomerFromBilling(prev.billingAddress || "");
        if (!prev.customer || prev.customer === prevAuto) {
          upd.customer = first;
        }
      }

      return upd;
    });
  };

  const handlePdfChange = (e) => setPdfFile(e.target.files?.[0] || null);
  const handleEstimateChange = (e) => setEstimatePdfFile(e.target.files?.[0] || null);
  // Accumulate across picks so the user can add photos in multiple selections.
  const handlePhotoChange = (e) => {
    const picked = Array.from(e.target.files || []);
    if (picked.length) setPhotos((prev) => [...prev, ...picked]);
    if (photoInputRef.current) photoInputRef.current.value = ""; // allow re-selecting the same file
  };

  // ✅ chip remove handlers (clear state + input value)
  const removePdf = () => {
    setPdfFile(null);
    if (pdfInputRef.current) pdfInputRef.current.value = "";
  };
  const removeEstimate = () => {
    setEstimatePdfFile(null);
    if (estimateInputRef.current) estimateInputRef.current.value = "";
  };
  const removePhoto = (idx) => {
    setPhotos((prev) => prev.filter((_, i) => i !== idx));
    if (photoInputRef.current) photoInputRef.current.value = "";
  };

  // ===== PDF Extraction handlers =====
  const handleExtractPdfChange = (e) => {
    const file = e.target.files?.[0] || null;
    setExtractPdfFile(file);
    setExtractResult(null); // Clear previous result

    // Auto-trigger extraction when file is selected
    if (file) {
      extractFromPdf(file);
    }
  };

  const removeExtractPdf = () => {
    setExtractPdfFile(null);
    setExtractResult(null);
    if (extractPdfInputRef.current) extractPdfInputRef.current.value = "";
  };

  const extractFromPdf = async (file) => {
    if (!file) return;

    // Validate file type
    if (!file.type.includes("pdf") && !file.name.toLowerCase().endsWith(".pdf")) {
      setExtractResult({ type: "error", message: "Please upload a PDF file." });
      return;
    }

    console.log("[PDF Extract] Starting extraction for:", file.name);
    setExtracting(true);
    setExtractResult(null);

    const formData = new FormData();
    formData.append("pdf", file);

    try {
      console.log("[PDF Extract] Calling API: /work-orders/extract-pdf");

      // Use longer timeout for OCR (60 seconds)
      const response = await api.post("/work-orders/extract-pdf", formData, {
        headers: { "Content-Type": "multipart/form-data" },
        timeout: 60000, // 60 second timeout for OCR
      });

      console.log("[PDF Extract] Response status:", response.status);
      console.log("[PDF Extract] Response data:", JSON.stringify(response.data, null, 2));

      if (response.data?.success && response.data?.extracted) {
        const ext = response.data.extracted;
        console.log("[PDF Extract] Extracted fields:", ext);

        // Build list of filled fields OUTSIDE setState to avoid closure issues
        const filledFields = [];
        const updates = {};

        if (ext.customer && ext.customer.trim()) {
          updates.customer = ext.customer.trim();
          filledFields.push("Customer");
          console.log("[PDF Extract] Found customer:", updates.customer);
        }
        if (ext.billingAddress && ext.billingAddress.trim()) {
          updates.billingAddress = ext.billingAddress.trim();
          filledFields.push("Billing Address");
          console.log("[PDF Extract] Found billingAddress:", updates.billingAddress);
        }
        if (ext.customerPhone && ext.customerPhone.trim()) {
          updates.customerPhone = ext.customerPhone.trim();
          filledFields.push("Customer Phone");
        }
        if (ext.customerEmail && ext.customerEmail.trim()) {
          updates.customerEmail = ext.customerEmail.trim();
          filledFields.push("Customer Email");
        }
        if (ext.poNumber && ext.poNumber.trim()) {
          updates.poNumber = ext.poNumber.trim();
          filledFields.push("PO Number");
          console.log("[PDF Extract] Found poNumber:", updates.poNumber);
        }
        if (ext.workOrderNumber && ext.workOrderNumber.trim()) {
          updates.workOrderNumber = ext.workOrderNumber.trim();
          filledFields.push("Work Order #");
          console.log("[PDF Extract] Found workOrderNumber:", updates.workOrderNumber);
        }
        if (ext.siteLocation && ext.siteLocation.trim()) {
          updates.siteLocation = ext.siteLocation.trim();
          filledFields.push("Site Location");
          console.log("[PDF Extract] Found siteLocation:", updates.siteLocation);
        }
        if (ext.siteAddress && ext.siteAddress.trim()) {
          updates.siteAddress = ext.siteAddress.trim();
          filledFields.push("Site Address");
          console.log("[PDF Extract] Found siteAddress:", updates.siteAddress);
        }
        if (ext.problemDescription && ext.problemDescription.trim()) {
          updates.problemDescription = ext.problemDescription.trim();
          filledFields.push("Problem Description");
          console.log("[PDF Extract] Found problemDescription:", updates.problemDescription);
        }

        console.log("[PDF Extract] Total fields found:", filledFields.length, filledFields);

        // Apply updates to form state
        if (Object.keys(updates).length > 0) {
          setWorkOrder((prev) => ({ ...prev, ...updates }));
        }

        // Auto-attach the extracted PDF as the Work Order PDF
        if (file && !pdfFile) {
          setPdfFile(file);
          filledFields.push("Work Order PDF (auto-attached)");
          console.log("[PDF Extract] Auto-attached extracted PDF as Work Order PDF");
        }

        if (filledFields.length > 0) {
          setExtractResult({
            type: "success",
            message: "Extracted info from PDF. Please review and edit if needed.",
            fields: filledFields,
          });
        } else {
          setExtractResult({
            type: "warning",
            message: "Could not extract information from PDF. Please fill in manually.",
            rawText: response.data.rawText?.substring(0, 200) || "(no text)",
          });
        }
      } else {
        setExtractResult({
          type: "warning",
          message: "Could not extract information from PDF. Please fill in manually.",
        });
      }
    } catch (err) {
      console.error("[PDF Extract] Error:", err);
      console.error("[PDF Extract] Error details:", {
        message: err.message,
        code: err.code,
        response: err.response?.data,
        status: err.response?.status,
      });

      if (err.code === "ECONNABORTED") {
        setExtractResult({
          type: "error",
          message: "Extraction timed out. The PDF may be too large or complex. Please fill in manually.",
        });
      } else if (err.response?.data?.error) {
        setExtractResult({
          type: "error",
          message: `Extraction failed: ${err.response.data.error}`,
        });
      } else if (err.response?.status) {
        setExtractResult({
          type: "error",
          message: `Server error (${err.response.status}). Please try again or fill in manually.`,
        });
      } else {
        setExtractResult({
          type: "error",
          message: `Network error: ${err.message}. Please try again or fill in manually.`,
        });
      }
    } finally {
      setExtracting(false);
    }
  };

  const validate = () => {
    const missing = [];
    if (!workOrder.customer) missing.push("Customer");
    if (!workOrder.billingAddress) missing.push("Billing Address");
    if (!workOrder.problemDescription) missing.push("Problem Description");
    if (missing.length) {
      alert(`Please fill required fields: ${missing.join(", ")}`);
      return false;
    }
    return true;
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (!validate()) return;

    const form = new FormData();
    form.append("customer", workOrder.customer);
    form.append("workOrderNumber", workOrder.workOrderNumber || "");
    form.append("poNumber", workOrder.poNumber || "");
    form.append("siteLocation", workOrder.siteLocation || "");
    form.append("siteAddress", workOrder.siteAddress || "");
    form.append("billingAddress", workOrder.billingAddress);
    form.append("problemDescription", workOrder.problemDescription);

    const willBeScheduled = !!workOrder.scheduledDate;
    const statusToSend = willBeScheduled
      ? "Scheduled"
      : workOrder.status || "Needs to be Scheduled";
    form.append("status", statusToSend);

    form.append("customerPhone", workOrder.customerPhone || "");
    form.append("customerEmail", workOrder.customerEmail || "");
    const cleanContacts = extraContacts.filter(
      (c) => (c.phone || "").trim() || (c.email || "").trim()
    );
    if (cleanContacts.length) form.append("extraContacts", JSON.stringify(cleanContacts));
    form.append("referralSource", workOrder.referralSource || "");
    const primaryTechId = assignedTechIds[0] || workOrder.assignedTo || "";
    if (primaryTechId) form.append("assignedTo", primaryTechId);
    if (assignedTechIds.length > 0) {
      form.append("techIds", JSON.stringify(assignedTechIds));
    }
    if (workOrder.customerId) form.append("customerId", workOrder.customerId);

    if (workOrder.scheduledDate) {
      form.append("scheduledDate", workOrder.scheduledDate);
      const computedEnd = toEndTimeFromStartISO(workOrder.scheduledDate);
      if (computedEnd) form.append("endTime", computedEnd);
    }

    // PDFs stay in the create request (small); photos are uploaded separately AFTER
    // the WO exists so a slow/failed photo can't kill work-order creation.
    if (pdfFile) form.append("workOrderPdf", pdfFile);
    if (estimatePdfFile) form.append("estimatePdf", estimatePdfFile);

    let newId = null;
    try {
      setSubmitting(true);
      setSubmitLabel("Creating work order…");
      // Longer timeout than the 30s default: uploads over weak jobsite links.
      const createRes = await api.post("/work-orders", form, {
        headers: { "Content-Type": "multipart/form-data" },
        timeout: 120000,
      });
      newId = createRes?.data?.id || createRes?.data?.workOrderId;
    } catch (err) {
      const msg =
        err?.response?.data?.error || err?.message || "Failed to save — check server logs";
      console.error("⚠️ Error adding work order:", err);
      alert(`Could not create the work order: ${msg}\n\nYour entries are still here — please try again.`);
      setSubmitting(false);
      setSubmitLabel("");
      return; // form intact, nothing half-created
    }

    // WO now exists. Seed a Draft residential contract row if marked residential.
    if (isResidential && newId) {
      try {
        await api.put(`/work-orders/${newId}/residential-contract`, {
          county: "DuPage",
          downPaymentPercent: 100,
        });
      } catch (e) {
        console.warn("Failed to seed residential contract draft:", e?.message || e);
      }
    }

    // Upload photos ONE AT A TIME to the existing photo endpoint, compressed first.
    // Each request stays small; a single failure doesn't abort the batch or the WO.
    // photoPhase=before marks these as creation-time photos so ViewWorkOrder can
    // show them in their own Before Photos section.
    const failedPhotos = [];
    for (let i = 0; i < photos.length; i++) {
      setSubmitLabel(`Uploading photo ${i + 1} of ${photos.length}…`);
      try {
        const compressed = await compressImage(photos[i]);
        const pf = new FormData();
        pf.append("photoFile", compressed);
        pf.append("photoPhase", "before");
        await api.put(`/work-orders/${newId}/edit`, pf, {
          headers: { "Content-Type": "multipart/form-data" },
          timeout: 120000,
        });
      } catch (e) {
        console.error("⚠️ Photo upload failed:", photos[i]?.name, e);
        failedPhotos.push(photos[i]?.name || `photo ${i + 1}`);
      }
    }

    setSubmitting(false);
    setSubmitLabel("");

    if (failedPhotos.length) {
      alert(
        `Work order #${newId} was created, but ${failedPhotos.length} photo(s) didn't upload:\n• ${failedPhotos.join(
          "\n• "
        )}\n\nYou can add them from the work order page.`
      );
    }

    if (willBeScheduled) navigate("/calendar");
    else navigate("/work-orders");
  };

  return (
    <div className="awo-page">
      <div className="awo-shell">
        <div className="awo-topbar">
          <div style={{ minWidth: 0 }}>
            <h2 className="awo-title">Add Work Order</h2>
            <div className="awo-subtitle">Create a new work order (PDFs/photos optional).</div>
          </div>

          <div className="awo-actions">
            <button
              type="button"
              className="btn btn-outline-secondary"
              onClick={() => navigate(fromPath)}
            >
              Back
            </button>

            <button
              type="button"
              className="btn btn-primary"
              onClick={() => navigate("/work-orders")}
            >
              Work Orders
            </button>
          </div>
        </div>

        <div className="awo-card">
          <div className="awo-card-header">
            <div>
              <div className="awo-card-title">Work Order Details</div>
              <div className="awo-card-subtitle">
                Required: Customer, Billing Address, Problem Description.
              </div>
            </div>
            {loadingRefs ? <span className="awo-pill">Loading lists…</span> : null}
          </div>

          <form className="awo-form" onSubmit={handleSubmit}>
            {/* ===== PDF Auto-Fill Section ===== */}
            <div className="awo-section awo-extract-section">
              <div className="awo-section-title">
                Quick Fill from PDF
              </div>

              <div className="awo-extract-box">
                <div className="awo-field" style={{ marginBottom: 0 }}>
                  <label className="awo-label">Upload Work Order PDF (Optional)</label>
                  <input
                    ref={extractPdfInputRef}
                    type="file"
                    accept="application/pdf"
                    onChange={handleExtractPdfChange}
                    className="awo-file"
                    disabled={extracting}
                  />
                  <div className="awo-help">
                    Upload a work order PDF to auto-fill form fields using OCR.
                    {extracting && " Extraction starts automatically..."}
                  </div>
                  {!extracting && <FileChip file={extractPdfFile} onRemove={removeExtractPdf} />}
                </div>

                {/* Extraction result messages */}
                {extractResult && (
                  <div
                    className={`awo-extract-result awo-extract-${extractResult.type}`}
                    style={{ marginTop: 12 }}
                  >
                    <div className="awo-extract-message">{extractResult.message}</div>
                    {extractResult.fields && extractResult.fields.length > 0 && (
                      <div className="awo-extract-fields">
                        <strong>Fields populated:</strong> {extractResult.fields.join(", ")}
                      </div>
                    )}
                    {extractResult.rawText && (
                      <div className="awo-extract-fields" style={{ marginTop: 6, fontSize: 11, opacity: 0.7 }}>
                        <strong>OCR text preview:</strong> {extractResult.rawText}...
                      </div>
                    )}
                  </div>
                )}

                {/* Loading overlay */}
                {extracting && (
                  <div className="awo-extract-loading">
                    <div className="awo-extract-loading-content">
                      <div className="loading-spinner" style={{ width: 32, height: 32 }} />
                      <div style={{ marginTop: 8 }}>
                        Extracting information...
                        <br />
                        <small>This may take up to 30 seconds for scanned PDFs.</small>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </div>

            {/* ===== Identity / Contact ===== */}
            <div className="awo-section">
              <div className="awo-section-title">Customer</div>

              <div className="awo-grid awo-grid-2">
                <div className="awo-field" ref={customerDropdownRef} style={{ position: "relative" }}>
                  <label className="awo-label">
                    Customer Name <span className="awo-req">*</span>
                  </label>
                  <input
                    name="customer"
                    value={workOrder.customer}
                    onChange={handleChange}
                    onFocus={() => setShowCustomerDropdown(true)}
                    className="awo-input"
                    placeholder="Search or type customer name"
                    autoComplete="off"
                  />
                  {showCustomerDropdown && (workOrder.customer || "").trim().length > 0 && (
                    <div className="awo-customer-dropdown">
                      {filteredCustomers.map((c) => (
                        <div
                          key={c.id}
                          className="awo-customer-option"
                          onMouseDown={() => selectCustomer(c)}
                        >
                          <div className="awo-customer-option-name">
                            {c.companyName || c.name}
                          </div>
                          {c.contactName && (
                            <div className="awo-customer-option-sub">{c.contactName}</div>
                          )}
                        </div>
                      ))}
                      {filteredCustomers.length === 0 && (
                        <div className="awo-customer-option muted">
                          No match found — "{workOrder.customer}" will be saved as a new customer
                        </div>
                      )}
                    </div>
                  )}
                </div>

                {role !== "tech" ? (
                  <div className="awo-field">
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
                      ASSIGN TO
                    </label>
                    <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                      {techs.map((u) => {
                        const active = assignedTechIds.includes(Number(u.id));
                        return (
                          <button
                            key={u.id}
                            type="button"
                            onClick={() => toggleAssignedTech(u.id)}
                            style={{
                              padding: "6px 14px",
                              borderRadius: 20,
                              border: active ? "2px solid #3b82f6" : "2px solid #4b5563",
                              background: active ? "#1d4ed8" : "#374151",
                              color: active ? "#fff" : "#9ca3af",
                              fontSize: 13,
                              fontWeight: 500,
                              cursor: "pointer",
                            }}
                          >
                            {active ? "✓ " : ""}
                            {u.username}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ) : (
                  <div className="awo-field">
                    <label className="awo-label">Assign To</label>
                    <div className="awo-static">Tech login — assignment hidden</div>
                  </div>
                )}
              </div>

              <div className="awo-grid awo-grid-2">
                <div className="awo-field">
                  <label className="awo-label">Customer Phone (optional)</label>
                  <input
                    name="customerPhone"
                    value={workOrder.customerPhone}
                    onChange={handleChange}
                    className="awo-input"
                    placeholder="(###) ###-####"
                  />
                </div>

                <div className="awo-field">
                  <label className="awo-label">Customer Email (optional)</label>
                  <input
                    name="customerEmail"
                    type="email"
                    value={workOrder.customerEmail}
                    onChange={handleChange}
                    className="awo-input"
                    placeholder="name@example.com"
                  />
                </div>
              </div>

              <div className="awo-field" style={{ marginTop: 12 }}>
                <label className="awo-label">Additional Contacts (optional)</label>
                {extraContacts.map((c, i) => (
                  <div key={i} style={{ display: "flex", gap: 8, marginBottom: 8, alignItems: "center" }}>
                    <input
                      className="awo-input"
                      style={{ flex: "0 0 180px" }}
                      placeholder="Label (On-site, Office…)"
                      value={c.label}
                      onChange={(e) =>
                        setExtraContacts((a) => a.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)))
                      }
                    />
                    <input
                      className="awo-input"
                      type="tel"
                      style={{ flex: "0 0 170px" }}
                      placeholder="(###) ###-####"
                      value={c.phone}
                      onChange={(e) =>
                        setExtraContacts((a) => a.map((x, j) => (j === i ? { ...x, phone: e.target.value } : x)))
                      }
                    />
                    <input
                      className="awo-input"
                      type="email"
                      style={{ flex: 1 }}
                      placeholder="name@example.com"
                      value={c.email}
                      onChange={(e) =>
                        setExtraContacts((a) => a.map((x, j) => (j === i ? { ...x, email: e.target.value } : x)))
                      }
                    />
                    <button
                      type="button"
                      title="Remove contact"
                      onClick={() => setExtraContacts((a) => a.filter((_, j) => j !== i))}
                      style={{ background: "transparent", border: "none", color: "var(--accent-red, #dc2626)", fontSize: 18, cursor: "pointer", lineHeight: 1 }}
                    >
                      ✕
                    </button>
                  </div>
                ))}
                <button
                  type="button"
                  onClick={() =>
                    setExtraContacts((a) => (a.length >= 10 ? a : [...a, { label: "", phone: "", email: "" }]))
                  }
                  style={{ marginTop: 4, padding: "6px 12px", borderRadius: 8, border: "1px solid var(--accent-blue, #3b82f6)", background: "transparent", color: "var(--accent-blue, #3b82f6)", cursor: "pointer", fontWeight: 600 }}
                >
                  + Add Contact
                </button>
              </div>

              <div className="awo-grid">
                <div className="awo-field">
                  <label className="awo-label">Referral Source</label>
                  <input
                    name="referralSource"
                    value={workOrder.referralSource}
                    onChange={handleChange}
                    className="awo-input"
                    list="referral-source-options"
                    placeholder="e.g. Google, Repeat customer, Referred by…"
                    autoComplete="off"
                  />
                  <datalist id="referral-source-options">
                    <option value="Google" />
                    <option value="Repeat customer" />
                    <option value="Referral" />
                    <option value="Yelp" />
                    <option value="Website" />
                  </datalist>
                  <div className="awo-help">How did this work order come to us?</div>
                </div>
              </div>
            </div>

            {/* ===== Identifiers ===== */}
            <div className="awo-section">
              <div className="awo-section-title">Identifiers</div>

              <div className="awo-grid awo-grid-2">
                <div className="awo-field">
                  <label className="awo-label">Work Order #</label>
                  <input
                    name="workOrderNumber"
                    value={workOrder.workOrderNumber}
                    onChange={handleChange}
                    className="awo-input"
                    placeholder="Optional at creation"
                  />
                </div>

                <div className="awo-field">
                  <label className="awo-label">PO # (optional)</label>
                  <input
                    name="poNumber"
                    value={workOrder.poNumber}
                    onChange={handleChange}
                    className="awo-input"
                    placeholder="Enter PO number if available"
                  />
                </div>
              </div>
            </div>

            {/* ===== Site ===== */}
            <div className="awo-section">
              <div className="awo-section-title">Site</div>

              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 16, alignItems: "stretch" }}>
                {/* LEFT COLUMN — Site Location + Site Address stacked */}
                <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                  {/* Site Location */}
                  <div>
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 6 }}>
                      <label style={{ fontSize: 11, fontWeight: 600, letterSpacing: "0.08em", color: "#6b7280" }}>
                        SITE LOCATION (NAME)
                      </label>
                      <label style={{ display: "flex", alignItems: "center", gap: 4, cursor: "pointer", fontSize: 11, color: "#6b7280" }}>
                        <input
                          type="checkbox"
                          checked={siteFromBilling}
                          onChange={(e) => {
                            setSiteFromBilling(e.target.checked);
                            if (e.target.checked) {
                              setBillingFromSite(false);
                              setWorkOrder((prev) => {
                                const { siteLocation, siteAddress } = splitBillingForSite(prev.billingAddress);
                                return { ...prev, siteLocation, siteAddress };
                              });
                            } else {
                              setWorkOrder((prev) => ({ ...prev, siteLocation: "", siteAddress: "" }));
                            }
                          }}
                          style={{ cursor: "pointer" }}
                        />
                        Same as billing address
                      </label>
                    </div>
                    <input
                      name="siteLocation"
                      value={workOrder.siteLocation}
                      onChange={handleChange}
                      className="awo-input"
                      placeholder="Business / Building / Suite name"
                      autoComplete="off"
                      disabled={siteFromBilling}
                      readOnly={siteFromBilling}
                    />
                  </div>

                  {/* Site Address */}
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
                      SITE ADDRESS
                    </label>
                    <input
                      name="siteAddress"
                      ref={siteAddressInputRef}
                      value={workOrder.siteAddress}
                      onChange={handleChange}
                      onFocus={handleSiteAddressFocus}
                      placeholder="Start typing address…"
                      className="awo-input"
                      disabled={siteFromBilling}
                      readOnly={siteFromBilling}
                    />
                  </div>
                </div>

                {/* RIGHT COLUMN — Billing Address full height */}
                <div style={{ display: "flex", flexDirection: "column" }}>
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 6 }}>
                    <label style={{ fontSize: 11, fontWeight: 600, letterSpacing: "0.08em", color: "#6b7280" }}>
                      BILLING ADDRESS <span style={{ color: "#ef4444" }}>*</span>
                    </label>
                    <label style={{ display: "flex", alignItems: "center", gap: 4, cursor: "pointer", fontSize: 11, color: "#6b7280" }}>
                      <input
                        type="checkbox"
                        checked={billingFromSite}
                        onChange={(e) => {
                          setBillingFromSite(e.target.checked);
                          if (e.target.checked) {
                            setSiteFromBilling(false);
                            // Site Address is a single-line input, so there is
                            // nothing to join here — just don't carry a stray
                            // trailing comma back into the billing textarea.
                            setWorkOrder((prev) => ({
                              ...prev,
                              billingAddress: cleanAddressLine(prev.siteAddress),
                            }));
                          } else {
                            setWorkOrder((prev) => ({ ...prev, billingAddress: "" }));
                          }
                        }}
                        style={{ cursor: "pointer" }}
                      />
                      Same as site address
                    </label>
                  </div>
                  <textarea
                    name="billingAddress"
                    value={workOrder.billingAddress}
                    onChange={handleChange}
                    className="awo-textarea"
                    placeholder={"Company / Name\nStreet\nCity, ST ZIP"}
                    style={{ flex: 1, minHeight: 110, boxSizing: "border-box", resize: "vertical" }}
                    disabled={billingFromSite}
                    readOnly={billingFromSite}
                  />
                </div>
              </div>
            </div>

            {/* ===== Details ===== */}
            <div className="awo-section">
              <div className="awo-section-title">Details</div>

              <div className="awo-grid">
                <div className="awo-field">
                  <label className="awo-label">
                    Problem Description <span className="awo-req">*</span>
                  </label>
                  <textarea
                    name="problemDescription"
                    rows={4}
                    value={workOrder.problemDescription}
                    onChange={handleChange}
                    className="awo-textarea"
                    placeholder="Describe the issue…"
                  />
                </div>
              </div>
            </div>

            {/* ===== Scheduling ===== */}
            <div className="awo-section">
              <div className="awo-section-title">Scheduling</div>

              <div className="awo-grid awo-grid-2">
                <div className="awo-field">
                  <label className="awo-label">Status</label>
                  <select
                    name="status"
                    value={workOrder.status}
                    onChange={handleChange}
                    className="awo-select"
                  >
                    {STATUS_LIST.map((s) => (
                      <option key={s} value={s}>
                        {s}
                      </option>
                    ))}
                  </select>
                  <div className="awo-help">
                    If you set a Scheduled Date &amp; Time, status will be saved as{" "}
                    <strong>Scheduled</strong>.
                  </div>
                </div>

                <div className="awo-field">
                  <label className="awo-label">Scheduled Date &amp; Time</label>
                  <input
                    type="datetime-local"
                    name="scheduledDate"
                    value={workOrder.scheduledDate}
                    onChange={handleChange}
                    className="awo-input"
                  />
                  <div className="awo-help">
                    Default window: <strong>{DEFAULT_WINDOW_MIN} minutes</strong> (adjust later in
                    Calendar).
                  </div>
                </div>
              </div>
            </div>

            {/* ===== Residential job toggle ===== */}
            <div className="awo-section">
              <label
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 10,
                  cursor: "pointer",
                  fontSize: 14,
                }}
              >
                <input
                  type="checkbox"
                  checked={isResidential}
                  onChange={(e) => setIsResidential(e.target.checked)}
                />
                Residential job — generate contract after creating
              </label>
              <div className="awo-help" style={{ marginTop: 4 }}>
                Creates a Draft Residential Contract on this work order. You fill in scope, total,
                and dates on the work order page, then send for signature.
              </div>
            </div>

            {/* ===== Uploads ===== */}
            <div className="awo-section">
              <div className="awo-section-title">Attachments</div>

              <div className="awo-grid awo-grid-3">
                <div className="awo-field">
                  <label className="awo-label">Work Order PDF</label>
                  <input
                    ref={pdfInputRef}
                    type="file"
                    accept="application/pdf"
                    onChange={handlePdfChange}
                    className="awo-file"
                  />
                  <div className="awo-help">Sign-off sheet / work order packet.</div>
                  <FileChip file={pdfFile} onRemove={removePdf} />
                </div>

                <div className="awo-field">
                  <label className="awo-label">Estimate PDF</label>
                  <input
                    ref={estimateInputRef}
                    type="file"
                    accept="application/pdf"
                    onChange={handleEstimateChange}
                    className="awo-file"
                  />
                  <div className="awo-help">
                    Shows under <strong>Estimates</strong> on the Work Order.
                  </div>
                  <FileChip file={estimatePdfFile} onRemove={removeEstimate} />
                </div>

                <div className="awo-field">
                  <label className="awo-label">Photos</label>
                  <input
                    ref={photoInputRef}
                    type="file"
                    accept="image/*"
                    multiple
                    onChange={handlePhotoChange}
                    className="awo-file"
                  />
                  <div className="awo-help">
                    Optional site photos / references.
                    {photos.length > 0 ? ` • ${photos.length} photo${photos.length === 1 ? "" : "s"} selected` : ""}
                  </div>
                  {photos.map((p, i) => (
                    <FileChip key={`${p.name}-${i}`} file={p} onRemove={() => removePhoto(i)} />
                  ))}
                </div>
              </div>
            </div>

            <div className="awo-footer">
              <button
                type="button"
                className="btn btn-outline-secondary"
                onClick={() => navigate(fromPath)}
              >
                Cancel
              </button>

              <button type="submit" className="btn btn-primary awo-submit" disabled={submitting}>
                {submitting ? (submitLabel || "Saving…") : "Add Work Order"}
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
}
