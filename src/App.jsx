import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { lazy, Suspense } from "react";
import { listen } from "@tauri-apps/api/event";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import {
  initApp,
  getProductDetails,
  syncFromManifest,
  indexImagesFromManifest,
  listLaunchImages,
  fetchRecentProducts,
  readImageBase64,
  importExcel,
  importGoogleSheet,
  exportDbTo,
  setBrandingImage,
  setHeaderLogos as setHeaderLogosApi,
  refreshBrandingConfig,
  runRcloneSync,
  getAppVersionConfig,
  setAppVersionConfig,
  fetchGroups,
  fetchPrintCatalog,
  cleanupImagesFromManifest,
  exportPrintExcel,
  savePdfBase64,
} from "./lib/api";
import { loadInitialCatalog, loadGroups, loadVehiclesByFilters, searchWithFilters } from "./lib/catalogData";
import {
  DEFAULT_BACKGROUND,
  DEFAULT_LOGO,
  HEADER_LOGO_PREFIX,
  compareVersions,
  getAppVersion,
  normalizePath,
  parseStoredArray,
  sanitizeStoredPath,
  toDisplaySrc,
  toHeaderLogoPath,
} from "./lib/catalogUtils";
import { supabase } from "./lib/supabaseClient";
import "./App.css";

const AdminUsersPanel = import.meta.env.DEV ? lazy(() => import("./components/AdminUsersPanel")) : null;

const REG_DEFAULT = {
  person_type: "pf",
  country: "Brasil",
  state: "",
  city: "",
  cpf_cnpj: "",
  full_name: "",
  phone_area: "",
  phone_number: "",
  email: "",
};

const GITHUB_REPO = "BrunoRimbanoJunior/catalogo_ips";
const GITHUB_RELEASES_LATEST = `https://github.com/${GITHUB_REPO}/releases/latest`;
const GITHUB_LATEST_API = `https://api.github.com/repos/${GITHUB_REPO}/releases/latest`;
const IS_MICROSOFT_STORE = import.meta.env.VITE_DISTRIBUTION_CHANNEL === "microsoft-store";
const PROFILE_SELECT = "id,status,person_type,country,state,city,cpf_cnpj,full_name,phone_area,phone_number,email,device_fingerprint";
const PROFILE_STATUS_LABELS = {
  approved: "Aprovado",
  pending: "Pendente",
  block: "Bloqueado",
  cancelled: "Cancelado",
  canceled: "Cancelado",
};

function onlyDigits(value = "") {
  return String(value || "").replace(/\D/g, "");
}

function hasRepeatedDigits(digits) {
  return /^(\d)\1+$/.test(digits);
}

function isValidCpf(value = "") {
  const digits = onlyDigits(value);
  if (digits.length !== 11 || hasRepeatedDigits(digits)) return false;

  let sum = 0;
  for (let i = 0; i < 9; i += 1) sum += Number(digits[i]) * (10 - i);
  let check = (sum * 10) % 11;
  if (check === 10) check = 0;
  if (check !== Number(digits[9])) return false;

  sum = 0;
  for (let i = 0; i < 10; i += 1) sum += Number(digits[i]) * (11 - i);
  check = (sum * 10) % 11;
  if (check === 10) check = 0;
  return check === Number(digits[10]);
}

function isValidCnpj(value = "") {
  const digits = onlyDigits(value);
  if (digits.length !== 14 || hasRepeatedDigits(digits)) return false;

  const calcDigit = (base, weights) => {
    const sum = weights.reduce((acc, weight, index) => acc + Number(base[index]) * weight, 0);
    const mod = sum % 11;
    return mod < 2 ? 0 : 11 - mod;
  };

  const first = calcDigit(digits, [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]);
  const second = calcDigit(digits, [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]);
  return first === Number(digits[12]) && second === Number(digits[13]);
}

function isValidRegistrationEmail(value = "") {
  const email = String(value || "").trim();
  if (!email || email.length > 254 || /\s/.test(email)) return false;
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email);
}

function validateRegistrationForm(form, fallbackEmail = "") {
  const email = String(form.email || fallbackEmail || "").trim().toLowerCase();
  const cpfCnpj = String(form.cpf_cnpj || "").trim();
  const isCompany = form.person_type === "pj";

  if (!isValidRegistrationEmail(email)) {
    return { error: "Informe um e-mail válido." };
  }
  if (isCompany && !isValidCnpj(cpfCnpj)) {
    return { error: "Informe um CNPJ válido." };
  }
  if (!isCompany && !isValidCpf(cpfCnpj)) {
    return { error: "Informe um CPF válido." };
  }
  return { error: "", email, cpfCnpj };
}

function toImageAssetPath(path, fallback = "") {
  const clean = sanitizeStoredPath(path, fallback);
  if (!clean) return fallback;
  if (clean.startsWith("http://") || clean.startsWith("https://") || clean.startsWith("/") || /^[A-Za-z]:[\\/]/.test(clean)) {
    return clean;
  }
  return `/images/${clean.replace(/^\.?\/?images\/?/i, "").replace(/\\/g, "/")}`;
}

function normalizeHeaderLogoList(items) {
  if (!Array.isArray(items)) return [];
  const unique = [];
  for (const item of items) {
    const normalized = toHeaderLogoPath(item);
    if (normalized && !unique.includes(normalized)) unique.push(normalized);
  }
  return unique;
}

function normalizeVersionTag(raw = "") {
  return String(raw || "").trim().replace(/^v/i, "");
}

async function fetchLatestRelease() {
  const res = await fetch(GITHUB_LATEST_API, {
    headers: { Accept: "application/vnd.github+json" },
  });
  if (!res.ok) throw new Error(`GitHub latest release failed: ${res.status}`);
  const data = await res.json();
  const version = normalizeVersionTag(data?.tag_name || data?.name || "");
  const htmlUrl = data?.html_url || GITHUB_RELEASES_LATEST;
  const assets = Array.isArray(data?.assets)
    ? data.assets
        .map((asset) => ({
          name: asset?.name || "",
          url: asset?.browser_download_url || "",
        }))
        .filter((asset) => asset.name && asset.url)
    : [];
  return { version, htmlUrl, assets };
}

async function openExternal(path) {
  try {
    const opener = await import("@tauri-apps/plugin-opener");
    const isUrl = /^https?:\/\//i.test(String(path || ""));
    if (isUrl && opener?.openUrl) return opener.openUrl(path);
    if (!isUrl && opener?.openPath) return opener.openPath(path);
    if (opener?.openUrl) return opener.openUrl(path);
  } catch (_) {
    // fallback
  }
  window.open(path, "_blank");
  return undefined;
}

async function getPlatformInfo() {
  const ua = navigator?.userAgent || "";
  let platform = "unknown";
  if (/Windows/i.test(ua)) platform = "windows";
  else if (/Mac/i.test(ua)) platform = "macos";
  else if (/Linux/i.test(ua)) platform = "linux";

  let arch = null;
  if (/arm64|aarch64/i.test(ua)) arch = "arm64";
  if (/x86_64|win64|x64|amd64/i.test(ua)) arch = "x64";
  return { platform, arch };
}

function normalizeAssetName(name = "") {
  return String(name).toLowerCase();
}

function assetMatchesArch(name, arch) {
  if (!arch) return true;
  const n = normalizeAssetName(name);
  if (arch === "x86_64" || arch === "x64" || arch === "amd64") {
    return n.includes("x64") || n.includes("x86_64") || n.includes("amd64");
  }
  if (arch === "aarch64" || arch === "arm64") {
    return n.includes("arm64") || n.includes("aarch64");
  }
  return true;
}

function pickAssetForPlatform(assets, platform, arch) {
  if (!Array.isArray(assets) || assets.length === 0) return null;
  const scored = assets
    .map((asset) => {
      const name = normalizeAssetName(asset.name);
      let score = 0;
      if (platform === "windows") {
        if (name.endsWith("-setup.exe")) score += 40;
        if (name.endsWith(".msi")) score += 30;
        if (name.endsWith(".exe")) score += 20;
      } else if (platform === "macos") {
        if (name.endsWith(".dmg")) score += 40;
        if (name.endsWith(".app.tar.gz")) score += 30;
        if (name.endsWith(".app.zip")) score += 20;
      } else if (platform === "linux") {
        if (name.endsWith(".appimage")) score += 40;
        if (name.endsWith(".deb")) score += 30;
        if (name.endsWith(".rpm")) score += 20;
      }
      if (assetMatchesArch(name, arch)) score += 10;
      return { asset, score };
    })
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score);
  return scored[0]?.asset?.url || null;
}

function useFingerprint() {
  return useMemo(() => {
    const cached = localStorage.getItem("device.fingerprint");
    if (cached) return cached;
    const generated = typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : `dev-${Date.now()}-${Math.random()}`;
    localStorage.setItem("device.fingerprint", generated);
    return generated;
  }, []);
}

// Label curto: apenas a primeira "palavra" (antes de espaço ou /) para agrupar nomes iguais.
function vehicleLabel(name = "") {
  const first = String(name)
    .split(/[\/\s]+/)
    .map((s) => s.trim())
    .find(Boolean);
  return first || name || "";
}

function optionKey(value = "") {
  return String(value || "").trim().toUpperCase();
}

function sortOptions(a, b) {
  return String(a.label || "").localeCompare(String(b.label || ""), "pt-BR", { numeric: true, sensitivity: "base" });
}

function lineDisplayLabel(value = "") {
  const text = String(value || "").trim();
  if (!text) return "";
  return text.replace(/^LINHA\s+/i, "").toUpperCase();
}

function uniqueTextOptions(values = [], labelFormatter = null) {
  const seen = new Set();
  const out = [];
  for (const value of values) {
    const clean = String(value || "").trim();
    if (!clean) continue;
    const key = optionKey(clean);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ value: clean, label: labelFormatter ? labelFormatter(clean) : clean });
  }
  return out.sort(sortOptions);
}

function vehiclePrintOptions(list = [], search = "", selectedLines = []) {
  const query = String(search || "").trim().toUpperCase();
  const lineSet = new Set((selectedLines || []).map(optionKey).filter(Boolean));
  const seen = new Set();
  const out = [];
  for (const vehicle of list || []) {
    const rawCategory = vehicle?.category || "";
    if (lineSet.size && !lineSet.has(optionKey(rawCategory))) continue;
    const label = vehicleLabel(vehicle?.name || "");
    if (!label) continue;
    const key = optionKey(label);
    if (seen.has(key)) continue;
    if (query && !key.includes(query)) continue;
    seen.add(key);
    out.push({ value: label, label });
  }
  return out.sort(sortOptions);
}

function PrintFilterList({ title, options, selected, onToggle, onClear, emptyText, children }) {
  const selectedSet = new Set(selected || []);
  const selectedCount = selectedSet.size;
  return (
    <section className="print-filter-block">
      <div className="print-filter-heading">
        <span>{title}</span>
        <em>(Selecionados: {selectedCount})</em>
      </div>
      {children}
      <div className="print-options" role="group" aria-label={title}>
        <label className={`print-option ${selectedCount === 0 ? "selected" : ""}`}>
          <input type="checkbox" checked={selectedCount === 0} onChange={onClear} />
          <span>TODOS</span>
        </label>
        {options.length === 0 ? <div className="print-empty">{emptyText || "Nenhum item encontrado."}</div> : null}
        {options.map((opt) => (
          <label key={opt.value} className={`print-option ${selectedSet.has(opt.value) ? "selected" : ""}`}>
            <input type="checkbox" checked={selectedSet.has(opt.value)} onChange={() => onToggle(opt.value)} />
            <span>{opt.label}</span>
          </label>
        ))}
      </div>
    </section>
  );
}

function displayText(value, fallback = "") {
  const text = String(value || "").trim();
  return text || fallback;
}

async function loadLocalImageSrc(path = "") {
  if (!path) return "";
  return await readImageBase64(path);
}

function chunkArray(list, size) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

function yieldToUi() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function catalogPrintTitle(filters) {
  const groups = filters?.groups || [];
  return groups.length === 1 ? displayText(groups[0], "CATÁLOGO DE PRODUTOS").toUpperCase() : "CATÁLOGO DE PRODUTOS";
}

function catalogIndexLineTitle(filters) {
  const lines = filters?.lines || [];
  return lines.length === 1 ? displayText(lines[0], "").toUpperCase() : "CATÁLOGO DE PRODUTOS";
}

const PDF_PAGE = { width: 595.28, height: 841.89 };
const PDF_MAX_ITEMS_PER_FILE = 360;
const PDF_RED = rgb(0.9, 0, 0.08);
const PDF_DARK_RED = rgb(0.62, 0, 0.07);
const PDF_BLACK = rgb(0.04, 0.04, 0.04);
const PDF_GRAY = rgb(0.82, 0.82, 0.82);
const PDF_LIGHT = rgb(0.96, 0.96, 0.96);
const PDF_BORDER = rgb(0.78, 0.78, 0.78);

function mm(value) {
  return value * 2.8346456693;
}

function cleanPdfText(value = "") {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .replace(/[^\x20-\x7E\u00A0-\u00FF]/g, "")
    .trim();
}

function textWidth(font, text, size) {
  try {
    return font.widthOfTextAtSize(cleanPdfText(text), size);
  } catch (_) {
    return font.widthOfTextAtSize(cleanPdfText(text).replace(/[^\x20-\x7E]/g, ""), size);
  }
}

function drawPdfText(page, text, options) {
  try {
    page.drawText(cleanPdfText(text), options);
  } catch (_) {
    page.drawText(cleanPdfText(text).replace(/[^\x20-\x7E]/g, ""), options);
  }
}

function fitPdfText(text, font, size, maxWidth) {
  const clean = cleanPdfText(text);
  if (!clean || textWidth(font, clean, size) <= maxWidth) return clean;
  const suffix = "...";
  let out = clean;
  while (out.length > 1 && textWidth(font, `${out}${suffix}`, size) > maxWidth) {
    out = out.slice(0, -1);
  }
  return `${out.trimEnd()}${suffix}`;
}

function wrapPdfText(text, font, size, maxWidth, maxLines = 3) {
  const words = cleanPdfText(text).split(" ").filter(Boolean);
  const lines = [];
  let current = "";
  for (const word of words) {
    const test = current ? `${current} ${word}` : word;
    if (textWidth(font, test, size) <= maxWidth) {
      current = test;
      continue;
    }
    if (current) lines.push(current);
    current = word;
    while (textWidth(font, current, size) > maxWidth && current.length > 1) {
      let part = current;
      while (part.length > 1 && textWidth(font, part, size) > maxWidth) part = part.slice(0, -1);
      lines.push(part);
      current = current.slice(part.length);
      if (lines.length >= maxLines) break;
    }
    if (lines.length >= maxLines) break;
  }
  if (current && lines.length < maxLines) lines.push(current);
  if (lines.length > maxLines) lines.length = maxLines;
  if (words.length && lines.length === maxLines) {
    const joined = lines.join(" ");
    if (joined.length < cleanPdfText(text).length) {
      lines[maxLines - 1] = fitPdfText(lines[maxLines - 1], font, size, maxWidth);
    }
  }
  return lines;
}

function similarCodesText(value = "") {
  return String(value || "")
    .split(/[\n\r;|]+/)
    .map((entry) => entry.replace(/^\s*[^:]{1,30}:\s*/, "").trim())
    .filter(Boolean)
    .join(" | ")
    .replace(/\s+/g, " ")
    .trim()
    .toUpperCase();
}

function fitPdfLines(text, font, preferredSize, minSize, maxWidth, maxLines) {
  for (let size = preferredSize; size >= minSize; size -= 0.4) {
    const lines = wrapPdfText(text, font, size, maxWidth, Number.MAX_SAFE_INTEGER);
    if (lines.length <= maxLines) return { lines, size };
  }
  return {
    lines: wrapPdfText(text, font, minSize, maxWidth, Number.MAX_SAFE_INTEGER),
    size: minSize,
  };
}

function drawCenteredPdfLines(page, lines, font, size, centerX, topY, maxWidth, color, lineHeight = size * 1.18) {
  lines.forEach((line, idx) => {
    const fitted = fitPdfText(line, font, size, maxWidth);
    drawPdfText(page, fitted, {
      x: centerX - textWidth(font, fitted, size) / 2,
      y: topY - idx * lineHeight,
      size,
      font,
      color,
    });
  });
}

function dataUrlToBytes(dataUrl) {
  const match = String(dataUrl || "").match(/^data:([^;]+);base64,(.*)$/);
  if (!match) return null;
  const binary = atob(match[2]);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return { bytes, mime: match[1] };
}

function guessPdfImageMime(bytes, fallback = "") {
  if (bytes?.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes?.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  return fallback || "";
}

function isLocalImageSource(source = "") {
  const text = String(source || "");
  return /^[a-zA-Z]:[\\/]/.test(text) || text.startsWith("\\\\") || text.startsWith("/");
}

function isBundledImageAsset(source = "") {
  return /^\/images\//i.test(String(source || ""));
}

async function sourceToImageBytes(source) {
  if (!source) return null;
  const text = String(source);
  if (text.startsWith("data:")) return dataUrlToBytes(text);
  if (isBundledImageAsset(text)) {
    try {
      const response = await fetch(text);
      if (response.ok) {
        const bytes = new Uint8Array(await response.arrayBuffer());
        return { bytes, mime: guessPdfImageMime(bytes, response.headers.get("content-type") || "") };
      }
    } catch (_) {
      // fallback to native image reader below
    }
  }
  if (isLocalImageSource(text)) {
    return dataUrlToBytes(await readImageBase64(text));
  }
  try {
    const response = await fetch(text);
    if (!response.ok) return null;
    const bytes = new Uint8Array(await response.arrayBuffer());
    return { bytes, mime: guessPdfImageMime(bytes, response.headers.get("content-type") || "") };
  } catch (_) {
    try {
      return dataUrlToBytes(await readImageBase64(text));
    } catch (_) {
      return null;
    }
  }
}

async function downsampleImageForPdf(loaded, options = {}) {
  const { maxWidth = 1100, maxHeight = 700, jpegQuality = 0.84 } = options;
  if (!loaded?.bytes?.length || typeof createImageBitmap !== "function") return loaded;

  const mime = guessPdfImageMime(loaded.bytes, loaded.mime).toLowerCase();
  if (!mime.startsWith("image/")) return loaded;

  let bitmap = null;
  try {
    const sourceBlob = new Blob([loaded.bytes], { type: mime || "image/png" });
    bitmap = await createImageBitmap(sourceBlob);
    const scale = Math.min(1, maxWidth / bitmap.width, maxHeight / bitmap.height);
    const shouldResize = scale < 1;
    const shouldConvert = !mime.includes("jpeg") && !mime.includes("jpg");
    const shouldCompress = loaded.bytes.length > 450_000;
    if (!shouldResize && !shouldConvert && !shouldCompress) return loaded;

    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const ctx = canvas.getContext("2d", { alpha: false });
    if (!ctx) return loaded;
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", jpegQuality));
    canvas.width = 1;
    canvas.height = 1;
    if (!blob || blob.size === 0) return loaded;
    return { bytes: new Uint8Array(await blob.arrayBuffer()), mime: "image/jpeg" };
  } catch (_) {
    return loaded;
  } finally {
    if (bitmap?.close) bitmap.close();
  }
}

async function embedPdfImage(pdfDoc, source, options = {}) {
  try {
    let loaded = await sourceToImageBytes(source);
    if (!loaded?.bytes?.length) return null;
    if (options.downsample) loaded = await downsampleImageForPdf(loaded, options);
    const mime = guessPdfImageMime(loaded.bytes, loaded.mime).toLowerCase();
    if (mime.includes("png")) return await pdfDoc.embedPng(loaded.bytes);
    if (mime.includes("jpeg") || mime.includes("jpg")) return await pdfDoc.embedJpg(loaded.bytes);
    return null;
  } catch (_) {
    return null;
  }
}

function drawImageContain(page, image, x, y, width, height) {
  if (!image) return;
  const scale = Math.min(width / image.width, height / image.height);
  const drawWidth = image.width * scale;
  const drawHeight = image.height * scale;
  page.drawImage(image, {
    x: x + (width - drawWidth) / 2,
    y: y + (height - drawHeight) / 2,
    width: drawWidth,
    height: drawHeight,
  });
}

function drawImageCover(page, image, x, y, width, height) {
  if (!image) return;
  const scale = Math.max(width / image.width, height / image.height);
  const drawWidth = image.width * scale;
  const drawHeight = image.height * scale;
  page.drawImage(image, {
    x: x + (width - drawWidth) / 2,
    y: y + (height - drawHeight) / 2,
    width: drawWidth,
    height: drawHeight,
  });
}

function sortCatalogItems(items = []) {
  return [...items].sort((a, b) => {
    const ak = [a.group, a.make, a.vehicle, a.description, a.code].map((v) => String(v || "").toUpperCase()).join("|");
    const bk = [b.group, b.make, b.vehicle, b.description, b.code].map((v) => String(v || "").toUpperCase()).join("|");
    return ak.localeCompare(bk, "pt-BR", { numeric: true, sensitivity: "base" });
  });
}

function buildCatalogPdfModel(items, filters) {
  const itemsPerPage = 6;
  const indexEntriesPerPage = 28;
  const sortedItems = sortCatalogItems(items);
  const groupMap = new Map();
  sortedItems.forEach((item, index) => {
    const group = displayText(item.group, "SEM GRUPO").toUpperCase();
    const make = displayText(item.make, "SEM MONTADORA").toUpperCase();
    const key = `${group}||${make}`;
    if (!groupMap.has(key)) groupMap.set(key, { group, make, firstIndex: index });
  });
  const groupList = Array.from(groupMap.values());
  const indexGroupCount = new Set(groupList.map((entry) => entry.group)).size;
  const indexPageCount = Math.max(1, Math.ceil((groupList.length + indexGroupCount) / indexEntriesPerPage));
  const firstProductPage = 3 + indexPageCount;
  const indexRows = [];
  let lastGroup = "";
  groupList.forEach((entry) => {
    if (entry.group !== lastGroup) {
      indexRows.push({ type: "group", group: entry.group });
      lastGroup = entry.group;
    }
    indexRows.push({ type: "make", make: entry.make, page: firstProductPage + Math.floor(entry.firstIndex / itemsPerPage) });
  });
  return {
    coverTitle: catalogPrintTitle(filters),
    indexLineTitle: catalogIndexLineTitle(filters),
    indexPages: chunkArray(indexRows, indexEntriesPerPage),
    productPages: chunkArray(sortedItems, itemsPerPage),
    firstProductPage,
  };
}

function drawPdfIndexHeader(page, fonts, title) {
  const headerH = mm(28);
  const y = PDF_PAGE.height - headerH;
  page.drawRectangle({ x: 0, y, width: PDF_PAGE.width * 0.45, height: headerH, color: PDF_RED });
  page.drawRectangle({ x: PDF_PAGE.width * 0.45, y, width: PDF_PAGE.width * 0.55, height: headerH, color: PDF_LIGHT });
  drawPdfText(page, "IPS DO BRASIL", { x: mm(10), y: y + mm(10), size: 20, font: fonts.boldOblique, color: rgb(1, 1, 1) });
  const fitted = fitPdfText(title, fonts.boldOblique, 18, PDF_PAGE.width * 0.45);
  drawPdfText(page, fitted, {
    x: PDF_PAGE.width - mm(10) - textWidth(fonts.boldOblique, fitted, 18),
    y: y + mm(16),
    size: 18,
    font: fonts.boldOblique,
    color: PDF_RED,
  });
  drawPdfText(page, "CATÁLOGO 2026", {
    x: PDF_PAGE.width - mm(10) - textWidth(fonts.bold, "CATÁLOGO 2026", 15),
    y: y + mm(6),
    size: 15,
    font: fonts.bold,
    color: PDF_BLACK,
  });
}

function drawPdfIndexPage(page, fonts, entries, pageNo, title) {
  drawPdfIndexHeader(page, fonts, title);
  let y = PDF_PAGE.height - mm(55);
  drawPdfText(page, "INDICE:", { x: mm(13), y, size: 24, font: fonts.bold, color: rgb(0.75, 0.12, 0.12) });
  y -= mm(18);
  entries.forEach((entry) => {
    if (entry.type === "group") {
      y -= mm(3);
      const group = fitPdfText(entry.group, fonts.bold, 12, PDF_PAGE.width - mm(26));
      drawPdfText(page, group, { x: mm(13), y, size: 12, font: fonts.bold, color: rgb(0.78, 0.12, 0.12) });
      y -= mm(8);
      return;
    }
    const make = fitPdfText(entry.make, fonts.bold, 12, mm(55));
    drawPdfText(page, make, { x: mm(18), y, size: 12, font: fonts.bold, color: PDF_BLACK });
    page.drawLine({ start: { x: mm(55), y: y + 2 }, end: { x: PDF_PAGE.width - mm(22), y: y + 2 }, thickness: 0.7, color: rgb(0.58, 0.58, 0.58), dashArray: [1, 2] });
    drawPdfText(page, String(entry.page), { x: PDF_PAGE.width - mm(17), y, size: 12, font: fonts.bold, color: PDF_BLACK });
    y -= mm(8);
  });
  drawPdfText(page, String(pageNo), { x: mm(14), y: mm(7), size: 12, font: fonts.bold, color: rgb(1, 1, 1) });
}

function drawPdfProductHeader(page, fonts, title, background) {
  const headerH = mm(32);
  const y = PDF_PAGE.height - headerH;
  const rightX = PDF_PAGE.width * 0.49;
  const rightW = PDF_PAGE.width * 0.49;

  if (background) {
    drawImageCover(page, background, 0, y, PDF_PAGE.width, headerH);
  } else {
    page.drawRectangle({ x: 0, y, width: PDF_PAGE.width, height: headerH, color: PDF_LIGHT });
    page.drawRectangle({ x: 0, y, width: PDF_PAGE.width * 0.44, height: headerH, color: PDF_RED });
  }

  const fitted = fitPdfText(title, fonts.boldOblique, 18, rightW - mm(10));
  drawPdfText(page, fitted, {
    x: rightX + (rightW - textWidth(fonts.boldOblique, fitted, 18)) / 2,
    y: y + mm(21),
    size: 18,
    font: fonts.boldOblique,
    color: PDF_RED,
  });
  const company = "IPS DO BRASIL";
  drawPdfText(page, company, {
    x: rightX + (rightW - textWidth(fonts.boldOblique, company, 17)) / 2,
    y: y + mm(11.5),
    size: 17,
    font: fonts.boldOblique,
    color: PDF_BLACK,
  });
  drawPdfText(page, "CATÁLOGO 2026", {
    x: rightX + (rightW - textWidth(fonts.boldOblique, "CATÁLOGO 2026", 13)) / 2,
    y: y + mm(3),
    size: 13,
    font: fonts.boldOblique,
    color: PDF_BLACK,
  });
}

function drawPdfFooter(page, fonts, pageNo) {
  const footerH = mm(20);
  page.drawRectangle({ x: 0, y: 0, width: PDF_PAGE.width, height: footerH, color: PDF_DARK_RED });
  const even = pageNo % 2 === 0;
  const pageText = String(pageNo);
  const logoText = "IPS DO BRASIL";
  drawPdfText(page, pageText, {
    x: even ? PDF_PAGE.width - mm(18) : mm(14),
    y: mm(7),
    size: 13,
    font: fonts.bold,
    color: rgb(1, 1, 1),
  });
  drawPdfText(page, "www.ipsbrasil.com.br", {
    x: PDF_PAGE.width / 2 - textWidth(fonts.bold, "www.ipsbrasil.com.br", 13) / 2,
    y: mm(10),
    size: 13,
    font: fonts.bold,
    color: rgb(1, 1, 1),
  });
  const warning = "AS FOTOS CONTIDAS NESSE CATÁLOGO SÃO DE CARÁTER MERAMENTE ILUSTRATIVO. AS MARCAS DAS MONTADORAS SÃO DE FUNÇÃO INFORMATIVA E COMPARATIVA.";
  drawCenteredPdfLines(page, wrapPdfText(warning, fonts.oblique, 5.4, PDF_PAGE.width - mm(92), 3), fonts.oblique, 5.4, PDF_PAGE.width / 2, mm(7.2), PDF_PAGE.width - mm(92), rgb(1, 1, 1), 6.1);
  drawPdfText(page, logoText, {
    x: even ? mm(10) : PDF_PAGE.width - mm(10) - textWidth(fonts.bold, logoText, 9),
    y: mm(7),
    size: 9,
    font: fonts.bold,
    color: rgb(1, 1, 1),
  });
}

function drawNoImage(page, fonts, x, y, width, height) {
  page.drawRectangle({ x: x + width * 0.26, y: y + height * 0.35, width: width * 0.48, height: height * 0.3, borderColor: PDF_BORDER, borderWidth: 0.7 });
  drawCenteredPdfLines(page, ["IMAGEM", "INDISPONÍVEL"], fonts.bold, 10, x + width / 2, y + height * 0.55, width * 0.45, rgb(0.62, 0.62, 0.62), 12);
}

function drawPdfProductCard(page, fonts, item, image, x, y, width, height) {
  const topH = mm(10);
  const textH = mm(21);
  const imageTopGap = mm(1);
  const titleFontSize = 10.5;
  const imageY = y + textH;
  const imageH = height - topH - textH - imageTopGap;
  const imageWidth = width * 0.99;
  const imageX = x + (width - imageWidth) / 2;
  const make = displayText(item.make, item.brand).toUpperCase();
  const vehicle = displayText(item.vehicle, "APLICAÇÃO").toUpperCase();
  const description = displayText(item.description, "PRODUTO").toUpperCase();
  const similar = similarCodesText(item.similar);

  page.drawRectangle({ x, y, width, height, color: rgb(1, 1, 1), borderColor: PDF_BORDER, borderWidth: 0.8 });
  page.drawRectangle({ x, y: y + height - topH, width, height: topH, color: PDF_GRAY });
  const titleY = y + height - mm(7);
  const makeText = fitPdfText(make, fonts.boldOblique, titleFontSize, width * 0.34);
  drawPdfText(page, makeText, { x: x + mm(4), y: titleY, size: titleFontSize, font: fonts.boldOblique, color: PDF_RED });
  const restX = x + mm(4) + textWidth(fonts.boldOblique, makeText, titleFontSize) + mm(2);
  const rest = fitPdfText(`// ${vehicle}`, fonts.boldOblique, titleFontSize, x + width - mm(4) - restX);
  drawPdfText(page, rest, { x: restX, y: titleY, size: titleFontSize, font: fonts.boldOblique, color: PDF_BLACK });

  if (image) drawImageContain(page, image, imageX, imageY, imageWidth, imageH);
  else drawNoImage(page, fonts, imageX, imageY, imageWidth, imageH);

  page.drawLine({ start: { x, y: y + textH }, end: { x: x + width, y: y + textH }, thickness: 0.6, color: PDF_BORDER });
  const textWidthAvailable = width - mm(8);
  const descBlock = fitPdfLines(description, fonts.regular, 8.4, 6.4, textWidthAvailable, 1);
  drawCenteredPdfLines(page, descBlock.lines, fonts.regular, descBlock.size, x + width / 2, y + textH - mm(4.5), textWidthAvailable, PDF_BLACK, descBlock.size * 1.1);
  const vehicleBlock = fitPdfLines(vehicle, fonts.bold, 8.2, 4.8, textWidthAvailable, similar ? 2 : 4);
  const vehicleTop = y + mm(similar ? 11 : 11.5);
  drawCenteredPdfLines(page, vehicleBlock.lines, fonts.bold, vehicleBlock.size, x + width / 2, vehicleTop, textWidthAvailable, PDF_BLACK, vehicleBlock.size * 1.12);
  if (similar) {
    const similarBlock = fitPdfLines(similar, fonts.regular, 6.8, 3.8, textWidthAvailable, 3);
    drawCenteredPdfLines(page, similarBlock.lines, fonts.regular, similarBlock.size, x + width / 2, y + mm(5.2), textWidthAvailable, rgb(0.25, 0.25, 0.25), similarBlock.size * 1.06);
  }
  if (item.code) {
    drawPdfText(page, String(item.code), { x: x + 1, y: y + 1, size: 1, font: fonts.regular, color: rgb(1, 1, 1), opacity: 0.01 });
  }
}

async function buildCatalogPdfBase64({ items, filters, onProgress, volumeLabel = "" }) {
  const pdfDoc = await PDFDocument.create();
  const fonts = {
    regular: await pdfDoc.embedFont(StandardFonts.Helvetica),
    bold: await pdfDoc.embedFont(StandardFonts.HelveticaBold),
    oblique: await pdfDoc.embedFont(StandardFonts.HelveticaOblique),
    boldOblique: await pdfDoc.embedFont(StandardFonts.HelveticaBoldOblique),
  };
  const model = buildCatalogPdfModel(items, filters);
  const coverImage = await embedPdfImage(pdfDoc, "/images/capa.png");
  const backImage = await embedPdfImage(pdfDoc, "/images/contra_capa.png");
  const productHeaderBackground = await embedPdfImage(pdfDoc, "/images/cabecalho_produtos.png");
  const imageCache = new Map();

  const cover = pdfDoc.addPage([PDF_PAGE.width, PDF_PAGE.height]);
  if (coverImage) drawImageCover(cover, coverImage, 0, 0, PDF_PAGE.width, PDF_PAGE.height);
  const coverLines = wrapPdfText(model.coverTitle, fonts.bold, 30, PDF_PAGE.width - mm(34), 4);
  coverLines.forEach((line, idx) => {
    const size = 30;
    const x = PDF_PAGE.width / 2 - textWidth(fonts.bold, line, size) / 2;
    const y = PDF_PAGE.height - mm(132) - idx * 36;
    [[-1.2, 0], [1.2, 0], [0, -1.2], [0, 1.2]].forEach(([dx, dy]) =>
      drawPdfText(cover, line, { x: x + dx, y: y + dy, size, font: fonts.bold, color: rgb(1, 1, 1) })
    );
    drawPdfText(cover, line, { x, y, size, font: fonts.bold, color: PDF_RED });
  });
  drawPdfText(cover, "CATÁLOGO 2026", { x: PDF_PAGE.width - mm(82), y: mm(112), size: 20, font: fonts.bold, color: rgb(1, 1, 1) });
  if (volumeLabel) {
    drawPdfText(cover, volumeLabel, {
      x: PDF_PAGE.width - mm(82),
      y: mm(101),
      size: 12,
      font: fonts.bold,
      color: rgb(1, 1, 1),
    });
  }

  const back = pdfDoc.addPage([PDF_PAGE.width, PDF_PAGE.height]);
  if (backImage) drawImageCover(back, backImage, 0, 0, PDF_PAGE.width, PDF_PAGE.height);

  model.indexPages.forEach((entries, idx) => {
    const page = pdfDoc.addPage([PDF_PAGE.width, PDF_PAGE.height]);
    drawPdfIndexPage(page, fonts, entries, 3 + idx, model.indexLineTitle);
  });

  for (let pageIndex = 0; pageIndex < model.productPages.length; pageIndex += 1) {
    if (onProgress && (pageIndex === 0 || (pageIndex + 1) % 5 === 0 || pageIndex === model.productPages.length - 1)) {
      onProgress(`Gerando PDF: pagina ${pageIndex + 1} de ${model.productPages.length}`);
      await yieldToUi();
    }
    const pageNo = model.firstProductPage + pageIndex;
    const page = pdfDoc.addPage([PDF_PAGE.width, PDF_PAGE.height]);
    drawPdfProductHeader(page, fonts, model.coverTitle, productHeaderBackground);
    drawPdfFooter(page, fonts, pageNo);
    const marginX = mm(10);
    const gap = mm(3);
    const gridTop = PDF_PAGE.height - mm(36);
    const gridBottom = mm(23);
    const cardW = (PDF_PAGE.width - marginX * 2 - gap) / 2;
    const cardH = (gridTop - gridBottom - gap * 2) / 3;
    for (let i = 0; i < model.productPages[pageIndex].length; i += 1) {
      const item = model.productPages[pageIndex][i];
      let image = null;
      if (item.imageSrc) {
        if (!imageCache.has(item.imageSrc)) {
          imageCache.set(
            item.imageSrc,
            await embedPdfImage(pdfDoc, item.imageSrc, {
              downsample: true,
              maxWidth: 1100,
              maxHeight: 700,
              jpegQuality: 0.84,
            })
          );
        }
        image = imageCache.get(item.imageSrc);
      }
      const col = i % 2;
      const row = Math.floor(i / 2);
      const x = marginX + col * (cardW + gap);
      const y = gridTop - (row + 1) * cardH - row * gap;
      drawPdfProductCard(page, fonts, item, image, x, y, cardW, cardH);
    }
  }

  if (onProgress) {
    onProgress("Finalizando arquivo PDF...");
    await yieldToUi();
  }
  return await pdfDoc.saveAsBase64({ dataUri: false });
}

function ensurePdfExtension(path) {
  return /\.pdf$/i.test(String(path || "")) ? path : `${path}.pdf`;
}

function pdfPartPath(path, partIndex, totalParts) {
  const pdfPath = ensurePdfExtension(path);
  if (totalParts <= 1) return pdfPath;
  const suffix = `_parte_${String(partIndex + 1).padStart(2, "0")}`;
  return pdfPath.replace(/\.pdf$/i, `${suffix}.pdf`);
}

function buildPrintParams(filters) {
  return {
    lines: filters.lines,
    groups: filters.groups,
    makes: filters.makes,
    vehicles: filters.vehicles,
    launch_only: filters.launchOnly,
    favorites_only: filters.favoritesOnly,
    limit: 5000,
  };
}

function readDetailValue(product, ...keys) {
  if (!product) return null;
  for (const key of keys) {
    const value = product?.[key];
    if (value === undefined || value === null) continue;
    const text = String(value).trim();
    if (text) return text;
  }
  return null;
}

function normalizeProductDetails(raw) {
  if (!raw) return raw;
  return {
    ...raw,
    code: readDetailValue(raw, "code") || "",
    description: readDetailValue(raw, "description") || "",
    brand: readDetailValue(raw, "brand") || "",
    application: readDetailValue(raw, "application"),
    details: readDetailValue(raw, "details"),
    ean_gtin: readDetailValue(raw, "ean_gtin", "eanGtin", "ean", "gtin"),
    altura: readDetailValue(raw, "altura"),
    largura: readDetailValue(raw, "largura"),
    comprimento: readDetailValue(raw, "comprimento"),
    similar: readDetailValue(raw, "similar"),
    images: Array.isArray(raw?.images) ? raw.images : [],
  };
}

function productDetailRows(product) {
  if (!product) return [];
  return [
    readDetailValue(product, "details") ? { label: null, value: readDetailValue(product, "details") } : null,
    readDetailValue(product, "ean_gtin", "eanGtin", "ean", "gtin")
      ? { label: "EAN/GTIN", value: readDetailValue(product, "ean_gtin", "eanGtin", "ean", "gtin") }
      : null,
    readDetailValue(product, "altura") ? { label: "Altura", value: readDetailValue(product, "altura") } : null,
    readDetailValue(product, "largura") ? { label: "Largura", value: readDetailValue(product, "largura") } : null,
    readDetailValue(product, "comprimento")
      ? { label: "Comprimento", value: readDetailValue(product, "comprimento") }
      : null,
  ].filter(Boolean);
}

function App() {
  const fingerprint = useFingerprint();
  const isDev = import.meta.env.MODE !== "production";
  const updaterRef = useRef(null);
  const settingsRef = useRef(null);

  const [ready, setReady] = useState(false);
  const [dataDir, setDataDir] = useState("");
  const [imagesDir, setImagesDir] = useState("");
  const [dbPath, setDbPath] = useState("");
  const [dbVersion, setDbVersion] = useState(0);
  const [appVersion, setAppVersion] = useState("0.0.0");
  const [configuredVersion, setConfiguredVersion] = useState("");
  const [versionInfo, setVersionInfo] = useState(null);

  const [brands, setBrands] = useState([]);
  const [makes, setMakes] = useState([]);
  const [groups, setGroups] = useState([]);
  const [vehicles, setVehicles] = useState([]);
  const [allVehicles, setAllVehicles] = useState([]);

  const [brandId, setBrandId] = useState("");
  const [brandName, setBrandName] = useState("");
  const [group, setGroup] = useState("");
  const [make, setMake] = useState("");
  const [vehicleId, setVehicleId] = useState("");
  const [codeQuery, setCodeQuery] = useState("");
  const [results, setResults] = useState([]);
  const [selected, setSelected] = useState(null);
  const [selectedImages, setSelectedImages] = useState([]);
  const [imageModal, setImageModal] = useState({ open: false, index: 0 });

  const [logoPath, setLogoPath] = useState(() => sanitizeStoredPath(localStorage.getItem("ui.logoPath"), DEFAULT_LOGO));
  const [bgPath, setBgPath] = useState(() => sanitizeStoredPath(localStorage.getItem("ui.bgPath"), DEFAULT_BACKGROUND));
  const [headerLogos, setHeaderLogos] = useState(() => parseStoredArray(localStorage.getItem("ui.headerLogos")));
  const [brandingRevision, setBrandingRevision] = useState(0);

  const loadGroupsFor = async (bid, bname) => {
    try {
      const coerced = bid === null || bid === undefined || bid === "" ? null : Number(bid);
      const g = await fetchGroups(coerced, bname || null);
      setGroups((g || []).filter(Boolean));
    } catch (e) {
      setStatusMsg(`Falha ao carregar grupos: ${e}`);
    }
  };

  const [statusMsg, setStatusMsg] = useState("");
  const [secondaryStatus, setSecondaryStatus] = useState("");
  const [syncing, setSyncing] = useState(false);
  const [rcloneRunning, setRcloneRunning] = useState(false);
  const [versionSaving, setVersionSaving] = useState(false);
  const [cleanupScheduled, setCleanupScheduled] = useState(false);

  const [updateInfo, setUpdateInfo] = useState(null);
  const [updateDismissed, setUpdateDismissed] = useState(false);
  const [updaterAvailable, setUpdaterAvailable] = useState(false);

  const [recentProducts, setRecentProducts] = useState([]);
  const [launchState, setLaunchState] = useState({ open: false, loading: false, error: "" });
  const [launchImages, setLaunchImages] = useState([]);
  const [launchCarousel, setLaunchCarousel] = useState({ open: false, index: 0, loading: false, error: "" });
  const launchCarouselShownRef = useRef(false);
  const [manifestInput, setManifestInput] = useState("");
  const [toolsMsg, setToolsMsg] = useState("");
  const [excelPath, setExcelPath] = useState("");
  const [importingSheet, setImportingSheet] = useState(false);
  const [exportPath, setExportPath] = useState("");
  const [logoInput, setLogoInput] = useState("");
  const [bgInput, setBgInput] = useState("");
  const [showSettings, setShowSettings] = useState(false);
  const [showProfileModal, setShowProfileModal] = useState(false);
  const [showPrivacyModal, setShowPrivacyModal] = useState(false);
  const [showPrintModal, setShowPrintModal] = useState(false);
  const [printLoading, setPrintLoading] = useState(false);
  const [printMsg, setPrintMsg] = useState("");
  const [printGroups, setPrintGroups] = useState([]);
  const [printVehicleSearch, setPrintVehicleSearch] = useState("");
  const [printFilters, setPrintFilters] = useState({
    lines: [],
    groups: [],
    makes: [],
    vehicles: [],
    launchOnly: false,
    favoritesOnly: false,
  });

  const [profile, setProfile] = useState(null);
  const [authLoading, setAuthLoading] = useState(true);
  const [registrationEmail, setRegistrationEmail] = useState(localStorage.getItem("registration.email") || "");
  const [authSuccess, setAuthSuccess] = useState("");
  const [authError, setAuthError] = useState("");
  const [form, setForm] = useState({ ...REG_DEFAULT, email: registrationEmail });
  const [formSubmitting, setFormSubmitting] = useState(false);
  const [sentOnce, setSentOnce] = useState(false);
  const [otpEmail, setOtpEmail] = useState("");
  const [otpCode, setOtpCode] = useState("");

  const supabaseConfigured = !!supabase;
  const applyProfileData = useCallback(
    (data) => {
      if (!data) {
        setProfile(null);
        localStorage.removeItem("profile.cached");
        return null;
      }
      setProfile(data);
      setForm((prev) => ({
        ...prev,
        person_type: data.person_type || prev.person_type,
        country: data.country || prev.country,
        state: data.state || prev.state,
        city: data.city || prev.city,
        cpf_cnpj: data.cpf_cnpj || prev.cpf_cnpj,
        full_name: data.full_name || prev.full_name,
        phone_area: data.phone_area || prev.phone_area,
        phone_number: data.phone_number || prev.phone_number,
        email: data.email || prev.email || registrationEmail,
      }));
      if (data.status === "approved") {
        localStorage.setItem("profile.cached", JSON.stringify(data));
      } else {
        localStorage.removeItem("profile.cached");
      }
      return data;
    },
    [registrationEmail]
  );
  const loadProfile = useCallback(
    async () => {
      if (!supabase) return null;
      const { data: { session }, error: sessionError } = await supabase.auth.getSession();
      if (sessionError) { applyProfileData(null); throw sessionError; }
      if (!session) return applyProfileData(null);
      const { data, error } = await supabase.rpc("get_catalog_profile", { p_fingerprint: fingerprint });
      if (error) { applyProfileData(null); throw error; }
      return applyProfileData(data);
    },
    [applyProfileData, fingerprint]
  );
  const refreshAuthStatus = useCallback(
    async ({ silent = false } = {}) => {
      if (!supabaseConfigured) return null;
      if (!silent) {
        setAuthLoading(true);
        setAuthError("");
        setAuthSuccess("");
      }
      try {
        const data = await loadProfile();
        if (!data) {
          if (!silent) setAuthError("Cadastro não localizado. Confira o e-mail e envie novamente.");
          return null;
        }
        if (!silent) {
          if (data.status !== "block" && !data.device_authorized) {
            setAuthError("Este dispositivo ainda não está cadastrado. Envie a ficha para vinculá-lo (até 2 por e-mail).");
          } else if (data.status === "approved") {
            setAuthSuccess("Cadastro aprovado. Acesso liberado.");
          } else if (data.status === "block") {
            setAuthError("Cadastro bloqueado. Entre em contato com o administrador.");
          } else {
            setAuthSuccess("Cadastro pendente. Aguarde a aprovação.");
          }
        }
        return data;
      } catch (e) {
        if (!silent) setAuthError(`Falha ao verificar o cadastro: ${e.message || e}`);
        return null;
      } finally {
        if (!silent) setAuthLoading(false);
      }
    },
    [loadProfile, supabaseConfigured, fingerprint]
  );

  useEffect(() => {
    if (!supabase) return;
    const { data: { subscription } } = supabase.auth.onAuthStateChange((event) => {
      if (event === "SIGNED_OUT") {
        applyProfileData(null);
        setSentOnce(false);
      }
    });
    return () => subscription.unsubscribe();
  }, [applyProfileData]);

  const selectedBrand = useMemo(() => brands.find((b) => String(b.id) === String(brandId)) || null, [brands, brandId]);
  const numericBrandId = useMemo(() => {
    if (brandId === null || brandId === undefined || brandId === "") return null;
    const n = Number(brandId);
    return Number.isNaN(n) ? null : n;
  }, [brandId]);

  const DEFAULT_MANIFEST_URL =
    "https://raw.githubusercontent.com/BrunoRimbanoJunior/catalogo_ips/main/manifest.json";
  const manifestUrl = useMemo(() => {
    const configured = import.meta.env.VITE_DEFAULT_MANIFEST_URL || DEFAULT_MANIFEST_URL;
    const stored = localStorage.getItem("manifestUrl");
    // Versões anteriores persistiam o asset congelado da última release. Migra
    // somente esse valor legado; URLs personalizadas continuam preservadas.
    if (stored?.includes("/releases/latest/download/manifest.json")) {
      localStorage.setItem("manifestUrl", configured);
      return configured;
    }
    return stored || configured;
  }, []);

  const blockAccess = useMemo(() => {
    if (isDev) return false; // Em desenvolvimento, não bloquear pela aprovação.
    if (authLoading) return false; // Estado inicial: a verificação da sessão e do fingerprint ainda está em andamento.
    return profile?.status !== "approved" || !profile?.device_authorized;
  }, [isDev, authLoading, profile, fingerprint]);

  const versionedDisplaySrc = useCallback(
    (path) => {
      const src = toDisplaySrc(path);
      if (!src || !brandingRevision || !src.startsWith("/images/")) return src;
      return `${src}${src.includes("?") ? "&" : "?"}v=${brandingRevision}`;
    },
    [brandingRevision]
  );

  function applyBrandingConfig(branding) {
    const nextLogo = toImageAssetPath(branding?.logo, DEFAULT_LOGO);
    const nextBg = toImageAssetPath(branding?.background, DEFAULT_BACKGROUND);
    const rawHeaders = branding?.header_logos || branding?.headerLogos || [];
    const nextHeaderLogos = normalizeHeaderLogoList(rawHeaders);

    setLogoPath(nextLogo);
    setBgPath(nextBg);
    setHeaderLogos(nextHeaderLogos);
    localStorage.setItem("ui.logoPath", nextLogo);
    localStorage.setItem("ui.bgPath", nextBg);
    localStorage.setItem("ui.headerLogos", JSON.stringify(nextHeaderLogos));
    setBrandingRevision(Date.now());
    return nextHeaderLogos;
  }

  async function loadBrandingConfig() {
    try {
      const branding = await fetch(`/images/branding.json?v=${Date.now()}`).then((r) => (r.ok ? r.json() : null));
      if (!branding) return [];
      return applyBrandingConfig(branding);
    } catch (_) {
      try {
        const branding = await refreshBrandingConfig();
        if (!branding) return [];
        return applyBrandingConfig(branding);
      } catch (_) {
        return [];
      }
    }
  }

  useEffect(() => {
    const preventContextMenu = (event) => {
      event.preventDefault();
      return false;
    };
    // Captura no topo para garantir bloqueio inclusive sobre imagens.
    window.addEventListener("contextmenu", preventContextMenu, { capture: true });
    document.addEventListener("contextmenu", preventContextMenu, { capture: true });
    return () => {
      window.removeEventListener("contextmenu", preventContextMenu, { capture: true });
      document.removeEventListener("contextmenu", preventContextMenu, { capture: true });
    };
  }, []);

  useEffect(() => {
    localStorage.setItem("registration.email", registrationEmail || "");
  }, [registrationEmail]);

  useEffect(() => {
    if (logoPath) localStorage.setItem("ui.logoPath", logoPath);
  }, [logoPath]);

  useEffect(() => {
    if (bgPath) localStorage.setItem("ui.bgPath", bgPath);
  }, [bgPath]);

  useEffect(() => {
    localStorage.setItem("ui.headerLogos", JSON.stringify(headerLogos || []));
  }, [headerLogos]);

  useEffect(() => {
    const unlisten = listen("images_downloaded", (event) => {
      const downloaded = event?.payload?.downloaded || 0;
      const errors = event?.payload?.errors || 0;
      const msg = `Imagens atualizadas (${downloaded} baixadas${errors ? `, ${errors} erros` : ""}).`;
      setSecondaryStatus(msg);
      setTimeout(() => setSecondaryStatus(""), 2000);
      if (ready && imagesDir && !launchCarouselShownRef.current) {
        loadLaunchCarousel();
      }
    });
    return () => {
      unlisten.then((fn) => fn()).catch(() => {});
    };
  }, [ready, imagesDir]);

  // Tenta usar o updater nativo do Tauri: baixa e instala sem abrir link externo.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      let localVersion = "0.0.0";
      try {
        localVersion = (await getAppVersion()) || "0.0.0";
        if (!cancelled) setAppVersion(localVersion);
      } catch (_) {
        /* ignore */
      }
      // A instalação MSIX recebe atualizações do executável pela Microsoft Store.
      // A sincronização do catálogo continua usando o manifest normalmente.
      if (IS_MICROSOFT_STORE) return;
      try {
        const updater = await import("@tauri-apps/plugin-updater");
        if (!updater?.check) return;
        const res = await updater.check();
        if (res?.available) {
          if (!cancelled) {
            updaterRef.current = res;
            setUpdateInfo({ availableVersion: res.version, downloadUrl: null, source: "tauri" });
            setUpdateDismissed(false);
            setUpdaterAvailable(true);
          }
          return;
        }
      } catch (_) {
        /* se falhar, mantemos o fluxo atual via link */
      }
      try {
        const latest = await fetchLatestRelease();
        if (!latest?.version) return;
        if (compareVersions(latest.version, localVersion) > 0) {
          const platformInfo = await getPlatformInfo();
          const downloadUrl = pickAssetForPlatform(latest.assets, platformInfo.platform, platformInfo.arch) || latest.htmlUrl;
          if (!cancelled) {
            setUpdateInfo({
              availableVersion: latest.version,
              downloadUrl,
              source: "github",
              downloadKind: downloadUrl === latest.htmlUrl ? "page" : "direct",
            });
            setUpdateDismissed(false);
            setUpdaterAvailable(false);
          }
        }
      } catch (_) {
        /* ignore */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const src = toDisplaySrc(logoPath || DEFAULT_LOGO);
    if (!src) return;
    const img = new Image();
    img.onerror = () => {
      if (logoPath !== DEFAULT_LOGO) {
        setLogoPath(DEFAULT_LOGO);
        localStorage.setItem("ui.logoPath", DEFAULT_LOGO);
      }
    };
    img.src = src;
    return () => {
      img.onerror = null;
    };
  }, [logoPath]);

  useEffect(() => {
    if (!ready || cleanupScheduled || !manifestUrl) return undefined;
    const timer = setTimeout(async () => {
      try {
        setToolsMsg("Limpando imagens obsoletas (manifest)...");
        const res = await cleanupImagesFromManifest(manifestUrl);
        setToolsMsg(`Limpeza de imagens concluida: ${res?.removed_files || res?.removedFiles || 0} removidas.`);
      } catch (e) {
        setToolsMsg(`Falha ao limpar imagens: ${e}`);
      }
    }, 15 * 1000); // auto-clean logo apos inicializar, sem travar a primeira carga
    setCleanupScheduled(true);
    return () => clearTimeout(timer);
  }, [ready, cleanupScheduled, manifestUrl]);

  useEffect(() => {
    if (!isDev) return;
    let cancelled = false;
    (async () => {
      try {
        const info = await getAppVersionConfig();
        if (cancelled) return;
        setVersionInfo(info);
        setConfiguredVersion(info?.resolved_version || "");
      } catch (e) {
        if (!cancelled) setToolsMsg(`Falha ao carregar versão configurada: ${e}`);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [isDev]);

  useEffect(() => {
    const src = toDisplaySrc(bgPath || DEFAULT_BACKGROUND);
    if (!src) return;
    const img = new Image();
    img.onerror = () => {
      if (bgPath !== DEFAULT_BACKGROUND) {
        setBgPath(DEFAULT_BACKGROUND);
        localStorage.setItem("ui.bgPath", DEFAULT_BACKGROUND);
      }
    };
    img.src = src;
    return () => {
      img.onerror = null;
    };
  }, [bgPath]);

  useEffect(() => {
    (async () => {
      setReady(false);
      try {
        const info = await initApp();
        setDataDir(info.data_dir || info.dataDir || "");
        setImagesDir(info.images_dir || "");
        setDbPath(info.db_path || "");
        setDbVersion(info.db_version || 0);
      } catch (e) {
        setStatusMsg(`Falha ao iniciar: ${e}`);
      }
      setManifestInput(manifestUrl);

      try {
        const v = await getAppVersion();
        setAppVersion(v || "0.0.0");
      } catch (_) {
        setAppVersion(import.meta.env.VITE_APP_VERSION || "0.0.0");
      }

      const loadCatalogState = async () => {
        const { brands: b, vehicles: v, makes: mk } = await loadInitialCatalog();
        setBrands(b);
        setVehicles(v);
        setAllVehicles(v);
        setMakes(mk);
        await loadGroupsFor(null, null);
      };

      try {
        await loadCatalogState();
      } catch (e) {
        setStatusMsg(`Falha ao carregar catalogos: ${e}`);
      }

      if (manifestUrl) {
        try {
          setSyncing(true);
          const res = await syncFromManifest(manifestUrl, { skipImages: true });
          setDbVersion(res?.db_version || res?.dbVersion || dbVersion);
          setStatusMsg(`Sincronizado: db v${res?.db_version || res?.dbVersion || "?"} | imgs +${res?.downloaded_images || res?.downloadedImages || 0}`);
          localStorage.setItem("manifestUrl", manifestUrl);
          if (res?.updated_db || res?.updatedDb) {
            await loadCatalogState();
          }
        } catch (e) {
          setStatusMsg(`Falha ao sincronizar: ${e}`);
          try {
            await loadCatalogState();
          } catch (_) {
            /* mantém a mensagem original de sincronização */
          }
        } finally {
          setSyncing(false);
        }

        try {
          const idxRes = await indexImagesFromManifest(manifestUrl);
          let cleanupMsg = "";
          try {
            const cleanRes = await cleanupImagesFromManifest(manifestUrl);
            const removed = cleanRes?.removed_files || cleanRes?.removedFiles || 0;
            cleanupMsg = ` Limpeza: ${removed} removidas.`;
          } catch (cleanupError) {
            cleanupMsg = ` Falha na limpeza: ${cleanupError}`;
          }
          setSecondaryStatus(`Indexados ${idxRes?.matched || 0}/${idxRes?.scanned || 0} imagens.${cleanupMsg}`);
        } catch (e) {
          setSecondaryStatus(`Falha ao indexar: ${e}`);
        }
      }

      await loadBrandingConfig();

      // Libera UI depois do DB, index e branding para evitar exibir cache antigo.
      setReady(true);
    })();
  }, [manifestUrl]);

  useEffect(() => {
    if (!supabaseConfigured) {
      setAuthLoading(false);
      return;
    }
    (async () => {
      setAuthLoading(true);
      setAuthError("");
      try {
        await loadProfile();
      } catch (e) {
        setAuthError(`Falha ao carregar o cadastro: ${e.message || e}`);
      } finally {
        setAuthLoading(false);
      }
    })();
  }, [loadProfile, supabaseConfigured]);

  useEffect(() => {
    if (!supabaseConfigured || isDev) return undefined;
    if (!registrationEmail && !sentOnce) return undefined;
    const timer = setInterval(() => {
      refreshAuthStatus({ silent: true });
    }, 60000);
    return () => clearInterval(timer);
  }, [isDev, profile?.status, refreshAuthStatus, registrationEmail, sentOnce, supabaseConfigured]);

  useEffect(() => {
    if (!showSettings) return;
    const handler = (event) => {
      if (settingsRef.current && !settingsRef.current.contains(event.target)) {
        setShowSettings(false);
      }
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [showSettings]);

  useEffect(() => {
    if (!showPrintModal) return;
    const handler = (ev) => {
      if (ev.key === "Escape") setShowPrintModal(false);
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [showPrintModal]);

  useEffect(() => {
    const handler = (ev) => {
      if (launchCarousel.open) {
        if (ev.key === "Escape") setLaunchCarousel((s) => ({ ...s, open: false }));
        if (ev.key === "ArrowRight") cycleLaunchCarousel(1);
        if (ev.key === "ArrowLeft") cycleLaunchCarousel(-1);
        return;
      }
      if (launchState.open && ev.key === "Escape") setLaunchState((s) => ({ ...s, open: false }));
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [launchState.open, launchCarousel.open, launchImages.length]);

  useEffect(() => {
    if (!ready || !imagesDir || launchCarouselShownRef.current) return;
    loadLaunchCarousel();
  }, [ready, imagesDir]);

  useEffect(() => {
    (async () => {
      try {
        const g = await loadGroups(numericBrandId, selectedBrand ? selectedBrand.name : null);
        setGroups(g || []);
      } catch (e) {
        setStatusMsg(`Falha ao carregar grupos: ${e}`);
      }
      try {
        const v = await loadVehiclesByFilters(numericBrandId, group || null, make || null);
        setVehicles(v || []);
      } catch (_) {
        /* ignore */
      }
    })();
  }, [numericBrandId, selectedBrand, group, make]);

  useEffect(() => {
    setSelected(null);
    setSelectedImages([]);
    setImageModal({ open: false, index: 0 });
    const t = setTimeout(() => {
      doSearch();
    }, 250);
    return () => clearTimeout(t);
  }, [numericBrandId, group, vehicleId, codeQuery, make]);

  async function handleUpdateClick(ev) {
    ev?.preventDefault();
    if (IS_MICROSOFT_STORE) return;
    if (updaterRef.current?.downloadAndInstall) {
      try {
        setToolsMsg("Baixando e instalando atualização...");
        await updaterRef.current.downloadAndInstall();
        setToolsMsg("Atualização aplicada. Reiniciando...");
        const process = await import("@tauri-apps/plugin-process");
        await process.relaunch();
      } catch (e) {
        setToolsMsg(`Falha ao atualizar: ${e.message || e}`);
      }
      return;
    }
    // Fallback to downloading the correct installer when the native updater is not available
    const url = updateInfo?.downloadUrl || GITHUB_RELEASES_LATEST;
    openExternal(url).catch(() => window.open(url, "_blank", "noreferrer"));
  }

  function togglePrintFilter(key, value) {
    setPrintMsg("");
    setPrintFilters((prev) => {
      const current = new Set(prev[key] || []);
      if (current.has(value)) current.delete(value);
      else current.add(value);
      const next = { ...prev, [key]: Array.from(current) };
      if (key === "lines") next.vehicles = [];
      return next;
    });
  }

  function clearPrintFilter(key) {
    setPrintMsg("");
    setPrintFilters((prev) => {
      const next = { ...prev, [key]: [] };
      if (key === "lines") next.vehicles = [];
      return next;
    });
  }

  function updatePrintFlag(key, checked) {
    setPrintMsg("");
    setPrintFilters((prev) => ({ ...prev, [key]: checked }));
  }

  async function loadPrintOptions() {
    setPrintLoading(true);
    try {
      const [{ vehicles: v, makes: mk }, g] = await Promise.all([loadInitialCatalog(), fetchGroups(null, null)]);
      setAllVehicles(v || []);
      setMakes(mk || []);
      setPrintGroups((g || []).filter(Boolean));
    } catch (e) {
      setPrintMsg(`Falha ao carregar filtros: ${e}`);
    } finally {
      setPrintLoading(false);
    }
  }

  async function openPrintFilters() {
    setPrintMsg("");
    setShowSettings(false);
    setShowPrintModal(true);
    await loadPrintOptions();
  }

  async function handleGeneratePrint() {
    setPrintLoading(true);
    setPrintMsg("Preparando catalogo para impressao...");
    try {
      const rows = await fetchPrintCatalog(buildPrintParams(printFilters));
      if (!rows || rows.length === 0) {
        setPrintMsg("Nenhum produto encontrado para os filtros selecionados.");
        return;
      }
      const picked = await saveDialog({
        defaultPath: "catalogo_ips.pdf",
        filters: [{ name: "PDF", extensions: ["pdf"] }],
      });
      if (!picked) {
        setPrintMsg("Geracao cancelada.");
        return;
      }
      const sortedRows = sortCatalogItems(rows);
      const batches = chunkArray(sortedRows, PDF_MAX_ITEMS_PER_FILE);
      const totalParts = batches.length;
      if (totalParts > 1) {
        setPrintMsg(`Selecao grande (${rows.length} itens). O PDF sera dividido em ${totalParts} partes.`);
        await yieldToUi();
      }

      const outputs = [];
      for (let partIndex = 0; partIndex < totalParts; partIndex += 1) {
        const batch = batches[partIndex];
        const volumeLabel = totalParts > 1 ? `PARTE ${partIndex + 1} DE ${totalParts}` : "";
        const items = batch.map((item) => ({
          ...item,
          imageSrc: item?.image || "",
        }));
        const outputPath = pdfPartPath(picked, partIndex, totalParts);
        setPrintMsg(totalParts > 1 ? `Gerando ${volumeLabel} (${items.length} itens)...` : "Gerando arquivo PDF...");
        let pdfBase64 = await buildCatalogPdfBase64({
          items,
          filters: printFilters,
          volumeLabel,
          onProgress: (msg) => setPrintMsg(totalParts > 1 ? `${volumeLabel}: ${msg}` : msg),
        });
        await savePdfBase64(outputPath, pdfBase64);
        pdfBase64 = "";
        outputs.push(outputPath);
        await yieldToUi();
      }
      setPrintMsg(
        totalParts > 1
          ? `PDF dividido em ${totalParts} arquivos com ${rows.length} itens. Primeiro arquivo: ${outputs[0]}`
          : `PDF gerado com ${rows.length} itens: ${outputs[0]}`
      );
    } catch (e) {
      setPrintMsg(`Falha ao gerar impressao: ${e?.message || e}`);
    } finally {
      setPrintLoading(false);
    }
  }

  async function handleGenerateExcel() {
    setPrintLoading(true);
    setPrintMsg("Preparando Excel...");
    try {
      const picked = await saveDialog({
        defaultPath: "catalogo_ips.xlsx",
        filters: [{ name: "Excel", extensions: ["xlsx"] }],
      });
      if (!picked) {
        setPrintMsg("Geracao cancelada.");
        return;
      }
      const res = await exportPrintExcel(buildPrintParams(printFilters), picked);
      if (!res?.rows) {
        setPrintMsg("Nenhum produto encontrado para os filtros selecionados.");
        return;
      }
      setPrintMsg(`Excel gerado com ${res.rows} linhas: ${res.output || picked}`);
    } catch (e) {
      setPrintMsg(`Falha ao gerar Excel: ${e?.message || e}`);
    } finally {
      setPrintLoading(false);
    }
  }

  async function submitRegistration(ev) {
    ev?.preventDefault();
    setAuthSuccess("");
    setAuthError("");
    const validation = validateRegistrationForm(form, registrationEmail);
    if (validation.error) {
      setAuthError(validation.error);
      return;
    }
    setFormSubmitting(true);
    try {
      if (!supabase) throw new Error("O serviço de autenticação não está configurado. Entre em contato com o suporte.");
      let { data: { session }, error: sessionError } = await supabase.auth.getSession();
      if (sessionError) throw sessionError;
      if (!session || session.user.email?.toLowerCase() !== validation.email) {
        if (otpEmail !== validation.email || !otpCode.trim()) {
          const { error } = await supabase.auth.signInWithOtp({ email: validation.email });
          if (error) throw error;
          setOtpEmail(validation.email);
          setOtpCode("");
          setAuthSuccess("Enviamos um código para o seu e-mail. Digite o código e confirme o cadastro.");
          return;
        }
        applyProfileData(null);
        const { data, error } = await supabase.auth.verifyOtp({ email: otpEmail, token: otpCode.trim(), type: "email" });
        if (error) throw error;
        session = data.session;
        if (!session) throw new Error("Não foi possível iniciar a sessão. Solicite um novo código.");
        setOtpEmail("");
        setOtpCode("");
      }
      const { data, error } = await supabase.rpc("register_catalog_profile", {
        p_profile: { ...form, cpf_cnpj: validation.cpfCnpj },
        p_fingerprint: fingerprint,
      });
      if (error) throw error;
      if (!data?.id) throw new Error("O servidor não retornou o cadastro salvo.");
      const resolved = data;
      if (resolved) {
        applyProfileData(resolved);
      }
      setRegistrationEmail(validation.email);
      setForm((prev) => ({ ...prev, cpf_cnpj: validation.cpfCnpj, email: validation.email }));
      if (resolved?.status !== "block" && !resolved?.device_authorized) {
        setAuthError("Este dispositivo ainda não está cadastrado. Envie a ficha para vinculá-lo (até 2 por e-mail).");
        setSentOnce(false);
      } else if (resolved?.status === "approved") {
        setAuthSuccess("Cadastro aprovado. Acesso liberado.");
        setSentOnce(false);
      } else if (resolved?.status === "block") {
        setAuthError("Cadastro bloqueado. Entre em contato com o administrador.");
        setSentOnce(true);
      } else {
        setAuthSuccess("Cadastro enviado. Aguarde a aprovação.");
        setSentOnce(true);
      }
    } catch (e) {
      setAuthError(`Falha ao salvar o cadastro: ${e.message || e}`);
    } finally {
      setFormSubmitting(false);
    }
  }

  async function doSearch() {
    if (!numericBrandId && !group && !vehicleId && !codeQuery) {
      setResults([]);
      return;
    }
    setStatusMsg("");
    try {
      const res = await searchWithFilters({
        brandId: numericBrandId,
        group,
        vehicleId,
        make,
        codeQuery,
        limit: 200,
      });
      setResults(res || []);
    } catch (e) {
      setStatusMsg(`Falha ao buscar: ${e}`);
    }
  }

  async function openDetails(productId) {
    try {
      const detail = normalizeProductDetails(await getProductDetails(productId));
      setSelected(detail);
      if (!detail?.images) {
        setSelectedImages([]);
        return;
      }
      const isLaunchAsset = (img) => {
        const lower = String(img || "").toLowerCase();
        return /(^|[\\/])lan[cç]amentos([\\/]|$)/.test(lower);
      };
      const imagesFiltered = (detail.images || []).filter((img) => !isLaunchAsset(img));
      const codeStr = detail?.code ? String(detail.code) : "";
      const listFiltered =
        codeStr && Array.isArray(imagesFiltered) && imagesFiltered.length
          ? imagesFiltered.filter((img) => {
              const lower = String(img || "").toLowerCase();
              return lower.includes(codeStr.toLowerCase());
            })
          : imagesFiltered;
      const imagesList = listFiltered && listFiltered.length ? listFiltered : imagesFiltered;
      const dedupByName = [];
      const seenNames = new Set();
      for (const img of imagesList || []) {
        const fname = String(img || "").split(/[/\\\\]/).pop();
        const key = (fname || "").toLowerCase();
        if (!key) continue;
        if (seenNames.has(key)) continue;
        seenNames.add(key);
        dedupByName.push(img);
      }
      const unique = new Set();
      const imgs = [];
      for (const img of dedupByName) {
        const normalized = normalizePath(imagesDir, img);
        try {
          const src = await loadLocalImageSrc(normalized);
          if (src && !unique.has(src)) {
            unique.add(src);
            imgs.push(src);
          }
        } catch (_) {
          // Se falhar (arquivo ausente/criptografia), apenas ignore para evitar thumbs quebradas
        }
      }
      setSelectedImages(imgs);
    } catch (e) {
      setStatusMsg(`Falha ao carregar detalhes: ${e}`);
    }
  }

  async function loadLaunches() {
    setLaunchState((s) => ({ ...s, loading: true, error: "" }));
    try {
      const items = await fetchRecentProducts();
      setRecentProducts(items || []);
      setLaunchState({ loading: false, open: true, error: "" });
    } catch (e) {
      setRecentProducts([]);
      setLaunchState({ open: false, loading: false, error: `Falha ao carregar lançamentos: ${e.message || e}` });
    }
  }

  async function loadLaunchCarousel() {
    setLaunchCarousel((s) => ({ ...s, loading: true, error: "" }));
    try {
      const files = await listLaunchImages();
      if (!files?.length) {
        setLaunchImages([]);
        setLaunchCarousel((s) => ({ ...s, loading: false, error: "Nenhuma imagem de lançamento encontrada." }));
        return;
      }

      const sources = [];
      const unique = new Set();
      for (const file of files) {
        try {
          const src = await loadLocalImageSrc(normalizePath(imagesDir, file));
          if (src && !unique.has(src)) {
            unique.add(src);
            sources.push(src);
          }
        } catch (_) {
          // Ignora arquivos ausentes ou inválidos para não exibir imagens quebradas.
        }
      }

      if (!sources.length) {
        setLaunchImages([]);
        setLaunchCarousel((s) => ({ ...s, loading: false, error: "Não foi possível abrir as imagens de lançamento." }));
        return;
      }

      launchCarouselShownRef.current = true;
      setLaunchImages(sources);
      setLaunchCarousel({ open: true, index: 0, loading: false, error: "" });
    } catch (e) {
      setLaunchImages([]);
      setLaunchCarousel({ open: false, index: 0, loading: false, error: `Falha ao carregar imagens de lançamento: ${e.message || e}` });
    }
  }

  function cycleLaunchCarousel(delta) {
    if (!launchImages.length) return;
    setLaunchCarousel((s) => ({
      ...s,
      index: (s.index + delta + launchImages.length) % launchImages.length,
    }));
  }

  async function runSync(manUrl) {
    const target = manUrl || manifestUrl;
    if (!target) return;
    setToolsMsg("");
    setSyncing(true);
    try {
      const res = await syncFromManifest(target);
      setDbVersion(res?.db_version || res?.dbVersion || dbVersion);
      localStorage.setItem("manifestUrl", target);
      setStatusMsg(`Sincronizado: db v${res?.db_version || res?.dbVersion || "?"} | imgs +${res?.downloaded_images || res?.downloadedImages || 0}`);
      const idxRes = await indexImagesFromManifest(target);
      const cleanRes = await cleanupImagesFromManifest(target);
      setToolsMsg(
        `Sync concluído. Indexados ${idxRes?.matched || 0}/${idxRes?.scanned || 0}; removidas ${cleanRes?.removed_files || cleanRes?.removedFiles || 0} imagens obsoletas.`
      );
    } catch (e) {
      setToolsMsg(`Falha ao sincronizar: ${e}`);
    } finally {
      setSyncing(false);
    }
  }

  async function runRcloneUpload() {
    setToolsMsg("Executando sincronização via rclone. O progresso aparece no terminal do dev...");
    setRcloneRunning(true);
    try {
      const res = await runRcloneSync();
      const exitCode = res?.exit_code ?? res?.exitCode;
      if (res?.ok) {
        setToolsMsg("Sincronizacao via rclone concluida.");
      } else {
        setToolsMsg(
          `Rclone finalizado com erro${exitCode !== undefined && exitCode !== null ? ` (codigo ${exitCode})` : ""}.`
        );
      }
    } catch (e) {
      setToolsMsg(`Falha ao executar rclone: ${e}`);
    } finally {
      setRcloneRunning(false);
    }
  }

  async function saveConfiguredAppVersion() {
    const nextVersion = configuredVersion.trim();
    if (!nextVersion) return;
    setVersionSaving(true);
    try {
      const info = await setAppVersionConfig(nextVersion);
      setVersionInfo(info);
      setConfiguredVersion(info?.resolved_version || nextVersion);
      setToolsMsg(
        `Versão configurada atualizada para ${info?.resolved_version || nextVersion}. O executável atual continua em ${appVersion} até rebuild/release.`
      );
    } catch (e) {
      setToolsMsg(`Falha ao salvar versão: ${e}`);
    } finally {
      setVersionSaving(false);
    }
  }

  async function runIndex(manUrl) {
    const target = manUrl || manifestUrl;
    if (!target) return;
    setToolsMsg("Indexando imagens via manifest...");
    try {
      const idxRes = await indexImagesFromManifest(target);
      const cleanRes = await cleanupImagesFromManifest(target);
      setToolsMsg(
        `Indexados ${idxRes?.matched || 0}/${idxRes?.scanned || 0} imagens. Removidas ${cleanRes?.removed_files || cleanRes?.removedFiles || 0} obsoletas.`
      );
    } catch (e) {
      setToolsMsg(`Falha ao indexar: ${e}`);
    }
  }

  async function runImportExcel() {
    if (importingSheet || syncing) return;
    setImportingSheet(true);
    try {
      const picked = await openDialog({ multiple: false, filters: [{ name: "Excel", extensions: ["xlsx", "xls"] }] });
      if (!picked || Array.isArray(picked)) return;
      setExcelPath(picked);
      setToolsMsg("Importando Excel...");
      const res = await importExcel(picked);
      setToolsMsg(`Importado: linhas ${res?.processed_rows ?? "?"}, produtos ${res?.upserted_products ?? "?"}, versão do banco ${res?.new_db_version ?? "?"}`);
      const { brands: b, vehicles: v, makes: mk } = await loadInitialCatalog();
      setBrands(b || []);
      setVehicles(v || []);
      setAllVehicles(v || []);
      setMakes(mk || []);
      setPrintGroups((await fetchGroups(null, null)) || []);
      await loadGroupsFor(null, null);
    } catch (e) {
      setToolsMsg(`Falha ao importar Excel: ${e}`);
    } finally {
      setImportingSheet(false);
    }
  }

  async function runImportGoogleSheet() {
    if (importingSheet || syncing) return;
    setImportingSheet(true);
    let imported = false;
    try {
      const picked = await saveDialog({ defaultPath: "catalog.db", filters: [{ name: "Banco SQLite", extensions: ["db"] }] });
      if (!picked) return;
      setToolsMsg("Baixando a planilha do Google e importando a primeira aba...");
      const res = await importGoogleSheet();
      imported = true;
      setExcelPath("Google — primeira aba");
      setDbVersion(res.new_db_version);
      setToolsMsg("Planilha importada. Gerando o arquivo do banco...");
      const exported = await exportDbTo(picked);
      if (!exported?.ok) throw new Error("Falha ao exportar o banco.");
      setExportPath(exported.output || picked);
      setToolsMsg(`Banco gerado: ${exported.output || picked}. Linhas: ${res.processed_rows}; produtos importados: ${res.upserted_products}; versão: ${res.new_db_version}. Pronto para publicação.`);
    } catch (e) {
      setToolsMsg(imported
        ? `A planilha foi importada, mas o arquivo não foi exportado: ${e}. Use Exportar DB para tentar novamente.`
        : `Falha ao importar a planilha do Google: ${e}`);
    } finally {
      if (imported) {
        try {
          const { brands: b, vehicles: v, makes: mk } = await loadInitialCatalog();
          setBrands(b || []);
          setVehicles(v || []);
          setAllVehicles(v || []);
          setMakes(mk || []);
          setPrintGroups((await fetchGroups(null, null)) || []);
          await loadGroupsFor(null, null);
        } catch (e) {
          setToolsMsg((message) => `${message} Não foi possível atualizar a tela: ${e}. Reabra o aplicativo.`);
        }
      }
      setImportingSheet(false);
    }
  }

  async function runExportDb() {
    try {
      const picked = await saveDialog({ defaultPath: "catalog.db" });
      if (!picked) return;
      setExportPath(picked);
      setToolsMsg("Exportando banco...");
      const res = await exportDbTo(picked);
      setToolsMsg(res?.ok ? `DB exportado: ${res.output || picked}` : "Falha ao exportar");
    } catch (e) {
      setToolsMsg(`Falha ao exportar: ${e}`);
    }
  }

  async function runSetBranding(kind) {
    try {
      const picked = await openDialog({ multiple: false, filters: [{ name: "Imagens", extensions: ["png", "jpg", "jpeg", "webp"] }] });
      if (!picked || Array.isArray(picked)) return;
      setToolsMsg(`Aplicando ${kind}...`);
      const res = await setBrandingImage(kind, picked);
      const returnedPath = kind === "logo" ? res?.logo : res?.background;
      const finalPath = returnedPath || picked;
      if (kind === "logo") {
        localStorage.setItem("ui.logoPath", finalPath);
        setLogoPath(finalPath);
        setLogoInput(finalPath);
      } else {
        localStorage.setItem("ui.bgPath", finalPath);
        setBgPath(finalPath);
        setBgInput(finalPath);
      }
      setToolsMsg(res?.ok ? `${kind} atualizado` : `Falha ao atualizar ${kind}`);
    } catch (e) {
      setToolsMsg(`Falha ao atualizar ${kind}: ${e}`);
    }
  }

  async function runSetHeaderLogos() {
    try {
      const picked = await openDialog({ multiple: true, filters: [{ name: "Imagens", extensions: ["png", "jpg", "jpeg", "webp"] }] });
      if (!picked || (Array.isArray(picked) && picked.length === 0)) return;
      const listRaw = Array.isArray(picked) ? picked : [picked];
      const unique = [];
      for (const p of listRaw) {
        const clean = sanitizeStoredPath(p);
        if (clean) {
          const normalized = toHeaderLogoPath(clean);
          if (normalized && !unique.includes(normalized)) unique.push(normalized);
        }
      }
      let finalList = unique;
      try {
        const res = await setHeaderLogosApi(listRaw);
        const returned = res?.header_logos || res?.headerLogos || [];
        if (Array.isArray(returned)) finalList = normalizeHeaderLogoList(returned);
      } catch (_) {
        /* fallback to local-only */
      }
      setHeaderLogos(finalList);
      localStorage.setItem("ui.headerLogos", JSON.stringify(finalList));
      setBrandingRevision(Date.now());
      setToolsMsg(`Logos atualizadas (${finalList.length}).`);
    } catch (e) {
      setToolsMsg(`Falha ao aplicar logos: ${e}`);
    }
  }

  async function runRefreshBrandingFromFolder() {
    try {
      setToolsMsg("Atualizando logos da pasta...");
      const list = await loadBrandingConfig();
      setToolsMsg(`Logos da pasta atualizadas (${list.length}).`);
    } catch (e) {
      setToolsMsg(`Falha ao atualizar logos da pasta: ${e}`);
    }
  }

  async function runClearHeaderLogos() {
    try {
      const res = await setHeaderLogosApi([]);
      const returned = res?.header_logos || res?.headerLogos || [];
      const finalList = normalizeHeaderLogoList(returned);
      setHeaderLogos(finalList);
      localStorage.setItem("ui.headerLogos", JSON.stringify(finalList));
      setBrandingRevision(Date.now());
      setToolsMsg("Logos do appbar limpas.");
    } catch (e) {
      setHeaderLogos([]);
      localStorage.setItem("ui.headerLogos", "[]");
      setBrandingRevision(Date.now());
      setToolsMsg(`Logos limpas apenas localmente: ${e}`);
    }
  }

  function handleHeaderLogoError(path) {
    setHeaderLogos((prev) => {
      const next = prev.filter((p) => p !== path);
      localStorage.setItem("ui.headerLogos", JSON.stringify(next));
      return next;
    });
  }

  const headerBgStyle = bgPath
    ? { backgroundImage: `url(${versionedDisplaySrc(bgPath)})`, backgroundSize: "cover", backgroundPosition: "center", backgroundRepeat: "no-repeat" }
    : undefined;

  const displayLogos = headerLogos.filter(Boolean);
  const detailRows = productDetailRows(selected);
  const configuredVersionCurrent = versionInfo?.resolved_version || "";
  const versionDirty =
    configuredVersion.trim() && (configuredVersion.trim() !== configuredVersionCurrent || versionInfo?.consistent === false);
  const versionSummaryParts = versionInfo
    ? [
        `package.json ${versionInfo.package_json_version}`,
        `Cargo.toml ${versionInfo.cargo_toml_version}`,
        `tauri.conf.json ${versionInfo.tauri_conf_version}`,
        versionInfo.tauri_conf_bundle_version ? `macOS build ${versionInfo.tauri_conf_bundle_version}` : null,
        versionInfo.cargo_lock_version ? `Cargo.lock ${versionInfo.cargo_lock_version}` : null,
        versionInfo.env_production_version ? `.env.production ${versionInfo.env_production_version}` : null,
        versionInfo.env_example_version ? `.env.example ${versionInfo.env_example_version}` : null,
        versionInfo.env_development_version ? `.env.development ${versionInfo.env_development_version}` : null,
        versionInfo.manifest_app_version ? `manifest ${versionInfo.manifest_app_version}` : null,
      ].filter(Boolean)
    : [];
  const printVehicleSource = allVehicles.length ? allVehicles : vehicles;
  const printLineOptions = useMemo(
    () => uniqueTextOptions(printVehicleSource.map((v) => v?.category), lineDisplayLabel),
    [printVehicleSource]
  );
  const printGroupOptions = useMemo(() => uniqueTextOptions((printGroups.length ? printGroups : groups) || []), [printGroups, groups]);
  const printMakeOptions = useMemo(() => uniqueTextOptions(makes || []), [makes]);
  const printVehicleOptions = useMemo(
    () => vehiclePrintOptions(printVehicleSource, printVehicleSearch, printFilters.lines),
    [printVehicleSource, printVehicleSearch, printFilters.lines]
  );

  if (!ready) {
    return (
      <main className="container" style={headerBgStyle} onContextMenu={(e) => e.preventDefault()}>
        Carregando...
      </main>
    );
  }

  return (
    <>
      <main
        className={`container ${blockAccess ? "app-blocked" : ""}`}
        style={headerBgStyle}
        onContextMenu={(e) => e.preventDefault()}
      >
        {syncing && (
          <div className="sync-overlay" role="alert" aria-live="assertive">
            <div className="sync-box">Atualizando dados, aguarde...</div>
          </div>
        )}
        <div className="appbar">
          <div className="appbar-logo">
            {logoPath ? (
              <a href="https://www.ipsbrasil.com.br" target="_blank" rel="noreferrer">
                <img className="logo brand-logo" src={versionedDisplaySrc(logoPath)} alt="Logo" />
              </a>
            ) : null}
          </div>
          <div className="appbar-title">
            <h1>Catálogo IPS</h1>
            {displayLogos.length ? (
              <div className="logo-strip" role="list">
                {displayLogos.map((src, idx) => (
                  <img
                    key={idx}
                    role="listitem"
                    className="logo-strip-item"
                    src={versionedDisplaySrc(src)}
                    alt={`Logo ${idx + 1}`}
                    onError={() => handleHeaderLogoError(src)}
                  />
                ))}
              </div>
            ) : null}
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 16 }}>
            {!IS_MICROSOFT_STORE && updateInfo && !updateDismissed && (
              <div className="update-banner">
                <span>
                  Nova versão disponível: {updateInfo.availableVersion} (atual {appVersion})
                </span>
                <button className="launch-button" style={{ padding: "6px 10px" }} onClick={(e) => handleUpdateClick(e)}>
                  {updaterAvailable ? "Atualizar agora" : updateInfo?.downloadKind === "direct" ? "Baixar atualizacao" : "Ver no GitHub"}
                </button>
                <button className="ghost" onClick={() => setUpdateDismissed(true)}>
                  Fechar
                </button>
              </div>
            )}
            <div className="social-block">
              <nav className="social-links">
                <a href="https://www.instagram.com/ipsbrasiloficial/" target="_blank" rel="noreferrer" aria-label="Instagram">
                  <svg viewBox="0 0 24 24"><path d="M7 3h10a4 4 0 014 4v10a4 4 0 01-4 4H7a4 4 0 01-4-4V7a4 4 0 014-4zm0 2a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2H7zm11.5 1a1.5 1.5 0 110 3 1.5 1.5 0 010-3zM12 8.5A3.5 3.5 0 1112 15.5 3.5 3.5 0 0112 8.5zm0 2a1.5 1.5 0 100 3 1.5 1.5 0 000-3z" /></svg>
                </a>
                <a href="https://www.youtube.com/@MKTIPS-t8t" target="_blank" rel="noreferrer" aria-label="YouTube">
                  <svg viewBox="0 0 24 24"><path d="M21.8 8s-.2-1.4-.8-2c-.7-.8-1.5-.8-1.9-.9C16.2 5 12 5 12 5h0s-4.2 0-7.1.1c-.4 0-1.3.1-1.9.9-.6.6-.8 2-.8 2S2 9.6 2 11.1v1.7C2 14.4 2.2 16 2.2 16s.2 1.4.8 2c.7.8 1.7.7 2.1.8 1.5.1 6.9.1 6.9.1s4.2 0 7.1-.1c.4 0 1.3-.1 1.9-.9.6-.6.8-2 .8-2s.2-1.6.2-3.2v-1.7c0-1.5-.2-3.1-.2-3.1zM10 14.7V8.8l5 2.9-5 3z" /></svg>
                </a>
                <a href="https://api.whatsapp.com/send/?phone=554130864388&text=Ol%C3%A1%21+Gostaria+de+mais+informa%C3%A7%C3%B5es.&type=phone_number&app_absent=0" target="_blank" rel="noreferrer" aria-label="WhatsApp">
                  <svg viewBox="0 0 24 24"><path d="M12 2a9.9 9.9 0 00-8.4 15.2L2.5 22l4.9-1.1A9.9 9.9 0 1012 2zm0 2a7.9 7.9 0 016.8 11.9 7.9 7.9 0 01-9.1 3.1l-.6-.2-2.3.5.5-2.2-.3-.6A7.9 7.9 0 0112 4zm-3.2 3.9c-.2 0-.5.1-.7.4-.2.3-.9.9-.9 2.2s.9 2.5 1.1 2.7c.1.2 1.8 2.9 4.5 4 .6.3 1.1.4 1.5.5.6.2 1.2.1 1.6.1.5-.1 1.5-.6 1.7-1.2.2-.6.2-1.1.1-1.2-.1-.1-.2-.2-.5-.4l-1.7-.8c-.3-.1-.5-.1-.7.1-.2.3-.8 1-.9 1.1-.2.2-.3.2-.6.1-.3-.1-1.2-.4-2.3-1.4-.8-.8-1.4-1.7-1.6-2-.2-.3 0-.4.1-.6l.4-.5c.1-.2.2-.3.3-.5.1-.2.1-.4 0-.5l-.8-1.9c-.2-.4-.4-.4-.6-.4z" /></svg>
                </a>
                <a href="mailto:contato@ipsbrasil.com.br" aria-label="Email">
                  <svg viewBox="0 0 24 24"><path d="M4 4h16a2 2 0 012 2v12a2 2 0 01-2 2H4a2 2 0 01-2-2V6a2 2 0 012-2zm0 2v.2l8 4.8 8-4.8V6H4zm0 3.3V18h16V9.3l-8 4.8-8-4.8z" /></svg>
                </a>
              </nav>
              <div className="app-actions">
                <button className="launch-button" onClick={() => loadLaunches(false)} disabled={launchState.loading}>
                  {launchState.loading ? "Carregando..." : "Lançamentos"}
                </button>
                <button className="print-open-button" onClick={openPrintFilters}>
                  Imprimir
                </button>
              </div>
              {launchState.error ? <span className="launch-error">{launchState.error}</span> : null}
            </div>
            <div className="settings-wrap" ref={settingsRef}>
              <button className="settings-button" onClick={() => setShowSettings((s) => !s)} aria-label="Configurações">
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M19.14 12.94a7.19 7.19 0 000-1.88l2.03-1.58a.5.5 0 00.12-.64l-1.92-3.32a.5.5 0 00-.6-.22l-2.39.96a7.17 7.17 0 00-1.63-.94l-.36-2.54a.5.5 0 00-.5-.42h-3.84a.5.5 0 00-.5.42l-.36 2.54a7.17 7.17 0 00-1.63.94l-2.39-.96a.5.5 0 00-.6.22L2.7 8.84a.5.5 0 00.12.64l2.03 1.58a7.19 7.19 0 000 1.88L2.82 14.52a.5.5 0 00-.12.64l1.92 3.32a.5.5 0 00.6.22l2.39-.96c.5.38 1.05.7 1.63.94l.36 2.54a.5.5 0 00.5.42h3.84a.5.5 0 00.5-.42l.36-2.54c.58-.24 1.13-.56 1.63-.94l2.39.96a.5.5 0 00.6-.22l1.92-3.32a.5.5 0 00-.12-.64l-2.03-1.58zM12 15.5A3.5 3.5 0 1115.5 12 3.5 3.5 0 0112 15.5z" />
                </svg>
              </button>
              {showSettings && (
                <div className="settings-menu">
                  <button
                    type="button"
                    onClick={() => {
                      setShowProfileModal(true);
                      setShowSettings(false);
                    }}
                  >
                    Meu cadastro
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setShowPrivacyModal(true);
                      setShowSettings(false);
                    }}
                  >
                    Política de Privacidade
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
        {isDev && (
          <div className="tools" style={{ width: "100%", maxWidth: 1280, margin: "0 auto" }}>
            <details>
              <summary>Ferramentas (dev)</summary>
              <div className="tools-panel" style={{ display: "grid", gridTemplateColumns: "1fr auto", gap: 8, marginTop: 8, alignItems: "center" }}>
                <input placeholder="URL do manifest" value={manifestInput} onChange={(e) => setManifestInput(e.target.value)} />
                <button disabled={syncing || importingSheet || !manifestInput} onClick={() => runSync(manifestInput)}>
                  {syncing ? "Sincronizando..." : "Sincronizar"}
                </button>
                <div style={{ gridColumn: "1 / -1", display: "flex", gap: 8 }}>
                  <button onClick={() => runIndex(manifestInput)} disabled={!manifestInput || syncing}>
                    Indexar imagens (manifest)
                  </button>
                  <button onClick={runRcloneUpload} disabled={rcloneRunning || syncing}>
                    {rcloneRunning ? "Sincronizando rclone..." : "Executar rclone"}
                  </button>
                  <button onClick={() => loadLaunches(true)} disabled={launchState.loading}>
                    Abrir lançamentos
                  </button>
                </div>
                <span style={{ gridColumn: "1 / -1", fontSize: 12, color: "#555" }}>
                  O botão acima usa o comando salvo em rclone.txt e mostra o progresso no terminal do dev.
                </span>
                <div style={{ gridColumn: "1 / -1", display: "grid", gridTemplateColumns: "1fr auto", gap: 8, alignItems: "center" }}>
                  <input
                    placeholder="Versão da próxima build"
                    value={configuredVersion}
                    onChange={(e) => setConfiguredVersion(e.target.value)}
                  />
                  <button onClick={saveConfiguredAppVersion} disabled={versionSaving || !configuredVersion.trim() || !versionDirty}>
                    {versionSaving ? "Salvando versão..." : "Salvar versão"}
                  </button>
                  <span style={{ gridColumn: "1 / -1", fontSize: 12, color: "#555" }}>
                    Executavel atual: {appVersion} | Configurada: {configuredVersionCurrent || "?"}{" "}
                    {versionInfo?.consistent ? "(arquivos sincronizados)" : "(arquivos com versões diferentes)"}
                  </span>
                  {versionInfo ? (
                    <span style={{ gridColumn: "1 / -1", fontSize: 12, color: "#555" }}>
                      {versionSummaryParts.join(" | ")}
                    </span>
                  ) : null}
                </div>
                <div style={{ gridColumn: "1 / -1", display: "flex", gap: 8, flexWrap: "wrap" }}>
                  <button onClick={runImportExcel} disabled={importingSheet || syncing}>Importar Excel</button>
                  <button onClick={runImportGoogleSheet} disabled={importingSheet || syncing}>
                    {importingSheet ? "Importando..." : "Importar do Google e gerar DB"}
                  </button>
                  {excelPath ? <span style={{ fontSize: 12, color: "#555" }}>Último: {excelPath}</span> : null}
                  <button onClick={runExportDb} disabled={importingSheet || syncing}>Exportar DB</button>
                  {exportPath ? <span style={{ fontSize: 12, color: "#555" }}>Último: {exportPath}</span> : null}
                  <button onClick={() => runSetBranding("logo")}>Aplicar logo</button>
                  {logoInput ? <span style={{ fontSize: 12, color: "#555" }}>Atual: {logoInput}</span> : null}
                  <button onClick={() => runSetBranding("background")}>Aplicar fundo</button>
                  {bgInput ? <span style={{ fontSize: 12, color: "#555" }}>Atual: {bgInput}</span> : null}
                  <button onClick={runSetHeaderLogos}>Carregar logos (appbar)</button>
                  <button onClick={runRefreshBrandingFromFolder}>Atualizar logos da pasta</button>
                  <button onClick={runClearHeaderLogos}>Limpar logos (appbar)</button>
                  {headerLogos.length ? <span style={{ fontSize: 12, color: "#555" }}>Ativas: {headerLogos.length}</span> : null}
                </div>
                {toolsMsg && <span style={{ gridColumn: "1 / -1", fontSize: 12, color: "#444" }}>{toolsMsg}</span>}
                {import.meta.env.DEV && (
                  <Suspense fallback={<span>Carregando atendimento...</span>}>
                    <AdminUsersPanel />
                  </Suspense>
                )}
              </div>
            </details>
          </div>
        )}

        {isDev && (statusMsg || secondaryStatus || syncing) && (
          <div className="statusbar">
            <div className="small">{syncing ? "Sincronizando... " : ""}{statusMsg}</div>
            {secondaryStatus ? <div className="small">{secondaryStatus}</div> : null}
            <button style={{ marginLeft: 8, marginTop: 6, padding: "2px 6px", borderRadius: 6, border: 0, cursor: "pointer" }} onClick={() => { setStatusMsg(""); setSecondaryStatus(""); }}>
              X
            </button>
          </div>
        )}

        <div className="layout">
          <aside className="sidebar">
            <h3>Fabricantes</h3>
                        <div className="chips">
              <div className={`chip ${!brandId ? "active" : ""}`} onClick={() => { setBrandId(""); setBrandName(""); setGroup(""); setMake(""); setVehicleId(""); loadGroupsFor(null, null); }}>
                Todos
              </div>
              {brands.map((b) => (
                <div
                  key={b.id}
                  className={`chip ${String(brandId) === String(b.id) ? "active" : ""}`}
                  onClick={() => {
                    if (String(brandId) === String(b.id)) {
                      setBrandId("");
                      setBrandName("");
                      setGroup("");
                      setMake("");
                      setVehicleId("");
                      loadGroupsFor(null, null);
                    } else {
                      setBrandId(b.id);
                      setBrandName(b.name || "");
                      setGroup("");
                      setMake("");
                      setVehicleId("");
                      loadGroupsFor(b.id, b.name);
                    }
                  }}
                >
                  <div className="chip-row">
                    <span>{b.name}</span>
                    {String(brandId) === String(b.id) ? <span className="chip-chevron">v</span> : null}
                  </div>
                  {String(brandId) === String(b.id) && groups.length ? (
                    <div className="chip-groups">
                      <button
                        type="button"
                        className={`chip-group-item ${!group ? "selected" : ""}`}
                        onClick={(e) => { e.stopPropagation(); setGroup(""); }}
                      >
                        Todos
                      </button>
                      {groups.map((g) => (
                        <button
                          type="button"
                          key={g}
                          className={`chip-group-item ${group === g ? "selected" : ""}`}
                          onClick={(e) => { e.stopPropagation(); setGroup(g); }}
                        >
                          {g}
                        </button>
                      ))}
                    </div>
                  ) : null}
                </div>
              ))}
            </div>
          </aside>

          <section className="panel">
            <div className="filters" style={{ flexWrap: "wrap" }}>
              <input className="filter-code" placeholder="Pesquisar por descrição, código, veículo ou ano" value={codeQuery} onChange={(e) => setCodeQuery(e.target.value)} />
              <select value={group} onChange={(e) => { setGroup(e.target.value); setVehicleId(""); }}>
                <option value="">Grupo (todos)</option>
                {groups.map((g) => (
                  <option key={g} value={g}>
                    {g}
                  </option>
                ))}
              </select>
              <select value={make} onChange={(e) => { setMake(e.target.value); setVehicleId(""); }}>
                <option value="">Montadora (todas)</option>
                {makes.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </select>
              <select value={vehicleId} onChange={(e) => setVehicleId(e.target.value)}>
                <option value="">Veiculo (todos)</option>
                {(() => {
                  const seen = new Set();
                  const opts = [];
                  for (const v of vehicles) {
                    const label = vehicleLabel(v.name);
                    if (!label) continue;
                    const key = label.toUpperCase();
                    if (seen.has(key)) continue;
                    seen.add(key);
                    opts.push([label, v.id]);
                  }
                  return opts.map(([label, id]) => (
                    <option key={id} value={id}>
                      {label}
                    </option>
                  ));
                })()}
              </select>
              <button onClick={doSearch}>Pesquisar</button>
            </div>
            <h3 style={{ marginTop: 0 }}>Resultados</h3>
            {results.length === 0 ? (
              <p className="auth-muted small">Use os filtros para buscar produtos.</p>
            ) : (
              <ul className="list">
                {results.map((p) => (
                  <li key={p.id} onClick={() => openDetails(p.id)} className="item">
                    <div style={{ display: "flex", flexDirection: "column", gap: 4, width: "100%" }}>
                      <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                        <span className="code">{p.code}</span>
                        <span className="desc">{p.description}</span>
                      </div>
                      {p.vehicles ? (
                        <div style={{ opacity: 0.9 }}>
                          <strong>Aplicacoes:</strong> {p.vehicles}
                        </div>
                      ) : null}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="panel">
            <h3 style={{ marginTop: 0 }}>Detalhes</h3>
            {!selected && <p>Selecione um produto</p>}
            {selected && (
              <div className="details-wrap">
                <p>
                  <b>{selected.code}</b> - {selected.description}
                  <br />
                </p>
                <div className="sep" />
                <div className="brand">
                  <div className="subtitle">Marca:</div>
                  <div className="brand-list">{selected.brand}</div>
                </div>
                <div className="sep" />
                {selected.application && (
                  <div className="compat">
                    <div className="subtitle">Compativel com:</div>
                    <div className="compat-list">{selected.application}</div>
                  </div>
                )}
                {detailRows.length > 0 ? (
                  <>
                    <div className="sep" />
                    <div>
                      <div className="subtitle">Detalhes:</div>
                      <div className="details-text">
                        {detailRows.map((row, idx) => (
                          <div key={`${row.label || "texto"}-${idx}`}>
                            {row.label ? <strong>{row.label}:</strong> : null}
                            {row.label ? " " : ""}
                            {row.value}
                          </div>
                        ))}
                      </div>
                    </div>
                  </>
                ) : null}
                {selected.similar ? (
                  <>
                    <div className="sep" />
                    <div className="similar">
                      <div className="subtitle">Similares:</div>
                      <div className="details-text">{selected.similar}</div>
                    </div>
                  </>
                ) : null}
                <div className="grid">
                  {selectedImages.map((src, idx) => (
                    <img key={idx} src={src} alt="produto" className="thumb" onClick={() => setImageModal({ open: true, index: idx })} />
                  ))}
                </div>
              </div>
            )}
          </section>
        </div>
      </main>

      {showProfileModal && (
        <div className="config-backdrop" onClick={() => setShowProfileModal(false)}>
          <div className="config-modal" onClick={(e) => e.stopPropagation()}>
            <div className="config-header">
              <h3>Meu cadastro</h3>
              <button className="config-close" onClick={() => setShowProfileModal(false)} aria-label="Fechar">
                X
              </button>
            </div>
            {supabaseConfigured ? (
              <form className="auth-grid" onSubmit={submitRegistration}>
                <div className="auth-radio">
                  <label>
                    <input type="radio" name="personTypeConfig" checked={form.person_type === "pj"} onChange={() => setForm((s) => ({ ...s, person_type: "pj" }))} /> Pessoa jurídica
                  </label>
                  <label>
                    <input type="radio" name="personTypeConfig" checked={form.person_type === "pf"} onChange={() => setForm((s) => ({ ...s, person_type: "pf" }))} /> Pessoa física
                  </label>
                </div>

                <label className="auth-field wide">
                  Nome ou razão social
                  <input value={form.full_name} onChange={(e) => setForm((s) => ({ ...s, full_name: e.target.value }))} placeholder="Nome completo ou razão social" />
                </label>
                <label className="auth-field wide">
                  CPF/CNPJ
                  <input inputMode="numeric" value={form.cpf_cnpj} onChange={(e) => setForm((s) => ({ ...s, cpf_cnpj: e.target.value }))} placeholder={form.person_type === "pj" ? "00.000.000/0000-00" : "000.000.000-00"} />
                </label>

                <label className="auth-field">
                  País
                  <input value={form.country} onChange={(e) => setForm((s) => ({ ...s, country: e.target.value }))} placeholder="Brasil" />
                </label>
                <label className="auth-field">
                  Estado
                  <input value={form.state} onChange={(e) => setForm((s) => ({ ...s, state: e.target.value }))} placeholder="UF" />
                </label>
                <label className="auth-field">
                  Cidade
                  <input value={form.city} onChange={(e) => setForm((s) => ({ ...s, city: e.target.value }))} placeholder="Nome da cidade" />
                </label>

                <div className="auth-row-compact">
                  <label className="auth-field">
                    DDD
                    <input value={form.phone_area} onChange={(e) => setForm((s) => ({ ...s, phone_area: e.target.value }))} placeholder="41" />
                  </label>
                  <label className="auth-field">
                    Telefone
                    <input value={form.phone_number} onChange={(e) => setForm((s) => ({ ...s, phone_number: e.target.value }))} placeholder="999999999" />
                  </label>
                </div>

                <label className="auth-field wide">
                  E-mail
                  <input type="email" inputMode="email" autoCapitalize="none" value={form.email || registrationEmail} onChange={(e) => setForm((s) => ({ ...s, email: e.target.value }))} placeholder="usuario@empresa.com" />
                </label>

                {otpEmail && (
                  <>
                    <label className="auth-field wide">
                      Código enviado para {otpEmail}
                      <input inputMode="numeric" autoComplete="one-time-code" value={otpCode} onChange={(e) => setOtpCode(e.target.value)} placeholder="Digite o código de validação" />
                    </label>
                    <div className="auth-otp-actions">
                      <button type="button" disabled={formSubmitting} onClick={() => { setOtpEmail(""); setOtpCode(""); setAuthSuccess("Envie o formulário novamente para solicitar um novo código."); }}>Solicitar novo código</button>
                      <button className="auth-finalize" type="submit" disabled={formSubmitting || !otpCode.trim()}>
                        {formSubmitting ? "Processando..." : "Confirmar cadastro"}
                      </button>
                    </div>
                  </>
                )}
                <div className="auth-meta">
                  <span>Código do cadastro: {profile?.id || "aguardando..."}</span>
                  <span>Este dispositivo: {fingerprint} | Dispositivos cadastrados: {profile?.device_count ?? 0}/2</span>
                </div>

                {!otpEmail && (
                  <button type="submit" disabled={formSubmitting}>
                    {formSubmitting ? "Processando..." : "Salvar dados"}
                  </button>
                )}
                {authSuccess && <div className="auth-success">{authSuccess}</div>}
                {authError && <div className="auth-error">{authError}</div>}
              </form>
            ) : (
              <div className="auth-alert">Este instalador está sem a configuração de acesso. Solicite ao suporte uma versão corrigida do aplicativo.</div>
            )}
          </div>
        </div>
      )}

      {showPrivacyModal && (
        <div className="config-backdrop" onClick={() => setShowPrivacyModal(false)}>
          <div className="config-modal" onClick={(e) => e.stopPropagation()}>
            <div className="config-header">
              <h3>Política de Privacidade / LGPD</h3>
              <button className="config-close" onClick={() => setShowPrivacyModal(false)} aria-label="Fechar">
                X
              </button>
            </div>
            <div className="privacy-body">
              <p>Para continuar utilizando esse Catálogo é necessário concordar com a Política de Privacidade.</p>
              <p>Você já se cadastrou nesse Catálogo e pode consultar, alterar ou excluir o seu Cadastro a qualquer momento, através do botão Configurações.</p>
              <p>Informamos que coletamos dados ref. à utilização do catálogo para fins estatísticos e melhoria desse produto.</p>
              <p>
                Para saber mais, verifique a nossa{" "}
                <button className="privacy-link" onClick={() => openExternal("http://ipsbrasil.com.br/politica_privacidade/")}>
                  Política de Privacidade
                </button>
                .
              </p>
            </div>
          </div>
        </div>
      )}

      {showPrintModal && (
        <div className="config-backdrop print-backdrop" onClick={() => setShowPrintModal(false)}>
          <div className="config-modal print-modal" onClick={(e) => e.stopPropagation()}>
            <div className="config-header print-modal-header">
              <div>
                <p className="auth-kicker">Impressão</p>
                <h3>Gerador de Impressão</h3>
              </div>
              <button className="config-close" onClick={() => setShowPrintModal(false)} aria-label="Fechar">
                X
              </button>
            </div>

            <div className="print-divider" aria-hidden="true">
              <span />
              <div className="print-divider-icon">
                <svg viewBox="0 0 24 24">
                  <path d="M4 5.5C5.7 4.7 7.4 4.3 9.2 4.3c1.3 0 2.3.2 2.8.7.5-.5 1.5-.7 2.8-.7 1.8 0 3.5.4 5.2 1.2v13.4c-1.7-.8-3.4-1.2-5.2-1.2-1.3 0-2.3.2-2.8.7-.5-.5-1.5-.7-2.8-.7-1.8 0-3.5.4-5.2 1.2V5.5Zm7 1.2c-.3-.3-.9-.4-1.8-.4-1.1 0-2.2.2-3.2.5v9.5c1-.3 2.1-.5 3.2-.5.7 0 1.3.1 1.8.3V6.7Zm2 9.4c.5-.2 1.1-.3 1.8-.3 1.1 0 2.2.2 3.2.5V6.8c-1-.3-2.1-.5-3.2-.5-.9 0-1.5.1-1.8.4v9.4Z" />
                </svg>
              </div>
              <span />
            </div>

            {printLoading ? <div className="auth-wait">Carregando filtros...</div> : null}

            <div className="print-grid">
              <PrintFilterList
                title="Linhas de Veiculos"
                options={printLineOptions}
                selected={printFilters.lines}
                onToggle={(value) => togglePrintFilter("lines", value)}
                onClear={() => clearPrintFilter("lines")}
                emptyText="Nenhuma linha encontrada."
              />
              <PrintFilterList
                title="Grupos"
                options={printGroupOptions}
                selected={printFilters.groups}
                onToggle={(value) => togglePrintFilter("groups", value)}
                onClear={() => clearPrintFilter("groups")}
                emptyText="Nenhum grupo encontrado."
              />
              <PrintFilterList
                title="Montadoras"
                options={printMakeOptions}
                selected={printFilters.makes}
                onToggle={(value) => togglePrintFilter("makes", value)}
                onClear={() => clearPrintFilter("makes")}
                emptyText="Nenhuma montadora encontrada."
              />
              <PrintFilterList
                title="Veiculos"
                options={printVehicleOptions}
                selected={printFilters.vehicles}
                onToggle={(value) => togglePrintFilter("vehicles", value)}
                onClear={() => clearPrintFilter("vehicles")}
                emptyText="Nenhum veículo encontrado."
              >
                <div className="print-search-row">
                  <span className="print-search-icon" aria-hidden="true">
                    <svg viewBox="0 0 24 24">
                      <path d="M10.5 4a6.5 6.5 0 0 1 5.13 10.5l4.44 4.43-1.42 1.42-4.43-4.44A6.5 6.5 0 1 1 10.5 4Zm0 2a4.5 4.5 0 1 0 0 9 4.5 4.5 0 0 0 0-9Z" />
                    </svg>
                  </span>
                  <input value={printVehicleSearch} onChange={(e) => setPrintVehicleSearch(e.target.value)} />
                  <button type="button" onClick={() => setPrintVehicleSearch("")}>
                    Limpar
                  </button>
                </div>
              </PrintFilterList>
            </div>

            <div className="print-footer">
              <div className="print-flags">
                <label className="print-flag">
                  <input
                    type="checkbox"
                    checked={printFilters.launchOnly}
                    onChange={(e) => updatePrintFlag("launchOnly", e.target.checked)}
                  />
                  <span>Lancamento</span>
                </label>
                <label className="print-flag">
                  <input
                    type="checkbox"
                    checked={printFilters.favoritesOnly}
                    onChange={(e) => updatePrintFlag("favoritesOnly", e.target.checked)}
                  />
                  <span>Imprime Itens Favoritos</span>
                </label>
              </div>
              <div className="print-actions">
                <button className="print-submit print-submit-secondary" type="button" onClick={handleGenerateExcel} disabled={printLoading}>
                  {printLoading ? "Preparando..." : "Gerar Excel"}
                </button>
                <button className="print-submit" type="button" onClick={handleGeneratePrint} disabled={printLoading}>
                  {printLoading ? "Preparando..." : "Imprimir (Gerar PDF)"}
                </button>
              </div>
            </div>
            {printMsg ? <div className="print-message">{printMsg}</div> : null}
          </div>
        </div>
      )}

      {imageModal.open && selectedImages.length > 0 && (
        <div className="modal-backdrop" onClick={() => setImageModal({ open: false, index: 0 })}>
          <button className="modal-close" aria-label="Fechar" title="Fechar" onClick={(e) => { e.stopPropagation(); setImageModal({ open: false, index: 0 }); }}>
            X
          </button>
          <img className="modal-image" src={selectedImages[imageModal.index]} alt="preview" onClick={(e) => { e.stopPropagation(); setImageModal((s) => ({ open: true, index: (s.index + 1) % selectedImages.length })); }} />
        </div>
      )}

      {launchCarousel.open && launchImages.length > 0 && (
        <div className="launch-modal" onClick={() => setLaunchCarousel((s) => ({ ...s, open: false }))}>
          <div className="launch-modal-body" onClick={(e) => e.stopPropagation()}>
            <button className="launch-close" onClick={() => setLaunchCarousel((s) => ({ ...s, open: false }))}>
              X
            </button>
            <div className="launch-carousel">
              <button className="launch-arrow" onClick={() => cycleLaunchCarousel(-1)} aria-label="Anterior">
                &lt;
              </button>
              <img src={launchImages[launchCarousel.index]} alt="lançamento" />
              <button className="launch-arrow" onClick={() => cycleLaunchCarousel(1)} aria-label="Próximo">
                &gt;
              </button>
            </div>
            <div className="launch-counter">{launchCarousel.index + 1} / {launchImages.length}</div>
          </div>
        </div>
      )}

      {launchState.open && (
        <div className="launch-modal" onClick={() => setLaunchState((s) => ({ ...s, open: false }))}>
          <div className="launch-modal-body" onClick={(e) => e.stopPropagation()}>
            <button className="launch-close" onClick={() => setLaunchState((s) => ({ ...s, open: false }))}>
              X
            </button>
            <h2 className="launch-title">Últimos lançamentos</h2>
            <div className="launch-table-wrap">
              <table className="launch-table">
                <thead>
                  <tr><th>CÓDIGO</th><th>DESCRIÇÃO</th><th>APLICAÇÃO</th><th>DATA</th></tr>
                </thead>
                <tbody>
                  {recentProducts.map((item) => (
                    <tr key={item.code}>
                      <td>{item.code}</td>
                      <td>{item.description}</td>
                      <td>{item.application || "—"}</td>
                      <td>{item.created_at ? new Date(`${item.created_at.replace(" ", "T")}Z`).toLocaleDateString("pt-BR") : "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {recentProducts.length === 0 ? <p className="launch-empty">Nenhum produto cadastrado.</p> : null}
            </div>
          </div>
        </div>
      )}

      {blockAccess && (
        <div className="auth-backdrop">
          <div className="auth-modal">
            <div className="auth-header">
              <div>
                <p className="auth-kicker">Acesso restrito</p>
                <h2>Meu cadastro</h2>
                <p className="auth-muted">Preencha seus dados e confirme seu e-mail para solicitar acesso ao catálogo.</p>
                <p className="auth-status">Situação do cadastro: {PROFILE_STATUS_LABELS[profile?.status] || (profile ? "Em análise" : "Não enviado")}</p>
              </div>
              <div className="auth-brand">Catálogo IPS</div>
            </div>

            {supabaseConfigured ? (
              <>
                <section className="auth-section">
                  <h3>Ficha de cadastro</h3>
                  <p className="auth-muted">Confira os dados abaixo antes de enviar o cadastro.</p>

                  {sentOnce ? (
                    <div className="auth-wait">
                      <p><strong>Cadastro enviado.</strong> Aguarde a aprovação da equipe.</p>
                      <p className="auth-muted small">Se precisar corrigir seus dados, entre em contato com o suporte.</p>
                      <button type="button" onClick={() => refreshAuthStatus()} disabled={authLoading}>
                        {authLoading ? "Verificando..." : "Verificar aprovação"}
                      </button>
                    </div>
                  ) : (
                    <form className="auth-grid" onSubmit={submitRegistration}>
                      <div className="auth-radio">
                        <label>
                          <input type="radio" name="personType" checked={form.person_type === "pj"} onChange={() => setForm((s) => ({ ...s, person_type: "pj" }))} /> Pessoa jurídica
                        </label>
                        <label>
                          <input type="radio" name="personType" checked={form.person_type === "pf"} onChange={() => setForm((s) => ({ ...s, person_type: "pf" }))} /> Pessoa física
                        </label>
                      </div>

                      <label className="auth-field wide">
                        Nome ou razão social
                        <input value={form.full_name} onChange={(e) => setForm((s) => ({ ...s, full_name: e.target.value }))} placeholder="Nome completo ou razão social" />
                      </label>
                      <label className="auth-field wide">
                        CPF/CNPJ
                        <input inputMode="numeric" value={form.cpf_cnpj} onChange={(e) => setForm((s) => ({ ...s, cpf_cnpj: e.target.value }))} placeholder={form.person_type === "pj" ? "00.000.000/0000-00" : "000.000.000-00"} />
                      </label>

                      <label className="auth-field">
                        País
                        <input value={form.country} onChange={(e) => setForm((s) => ({ ...s, country: e.target.value }))} placeholder="Brasil" />
                      </label>
                      <label className="auth-field">
                        Estado
                        <input value={form.state} onChange={(e) => setForm((s) => ({ ...s, state: e.target.value }))} placeholder="UF" />
                      </label>
                      <label className="auth-field">
                        Cidade
                        <input value={form.city} onChange={(e) => setForm((s) => ({ ...s, city: e.target.value }))} placeholder="Nome da cidade" />
                      </label>

                      <div className="auth-row-compact">
                        <label className="auth-field">
                          DDD
                          <input value={form.phone_area} onChange={(e) => setForm((s) => ({ ...s, phone_area: e.target.value }))} placeholder="41" />
                        </label>
                        <label className="auth-field">
                          Telefone
                          <input value={form.phone_number} onChange={(e) => setForm((s) => ({ ...s, phone_number: e.target.value }))} placeholder="999999999" />
                        </label>
                      </div>

                      <label className="auth-field wide">
                        E-mail
                        <input type="email" inputMode="email" autoCapitalize="none" value={form.email || registrationEmail} onChange={(e) => setForm((s) => ({ ...s, email: e.target.value }))} placeholder="usuario@empresa.com" />
                      </label>

                      {otpEmail && (
                        <>
                          <label className="auth-field wide">
                            Código enviado para {otpEmail}
                            <input inputMode="numeric" autoComplete="one-time-code" value={otpCode} onChange={(e) => setOtpCode(e.target.value)} placeholder="Digite o código de validação" />
                          </label>
                          <div className="auth-otp-actions">
                            <button type="button" disabled={formSubmitting} onClick={() => { setOtpEmail(""); setOtpCode(""); setAuthSuccess("Envie o formulário novamente para solicitar um novo código."); }}>Solicitar novo código</button>
                            <button className="auth-finalize" type="submit" disabled={formSubmitting || !otpCode.trim()}>
                              {formSubmitting ? "Processando..." : "Confirmar cadastro"}
                            </button>
                          </div>
                        </>
                      )}
                      <div className="auth-meta">
                        <span>Código do cadastro: {profile?.id || "aguardando..."}</span>
                        <span>Este dispositivo: {fingerprint} | Dispositivos cadastrados: {profile?.device_count ?? 0}/2</span>
                      </div>

                      {!otpEmail && (
                        <button type="submit" disabled={formSubmitting}>
                          {formSubmitting ? "Processando..." : "Enviar cadastro"}
                        </button>
                      )}
                      <p className="auth-muted small">Confirme seu e-mail para concluir o cadastro. Você pode cadastrar até dois dispositivos por conta. Se precisar substituir um dispositivo, entre em contato com o suporte.</p>
                    </form>
                  )}
                </section>

                {authSuccess && <div className="auth-success">{authSuccess}</div>}
                {authError && <div className="auth-error">{authError}</div>}
              </>
            ) : (
              <div className="auth-alert">Este instalador está sem a configuração de acesso. Solicite ao suporte uma versão corrigida do aplicativo.</div>
            )}
          </div>
        </div>
      )}
    </>
  );
}

export default App;
