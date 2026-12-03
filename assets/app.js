/* ============================================================
   Vérificard — logique applicative
   Aucun appel réseau, aucune dépendance externe.
   ============================================================ */
(() => {
  'use strict';

  const MAX_TICKETS = 10;

  /* ----------------------------------------------------------
     Utilitaires
     ---------------------------------------------------------- */
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  const digits = (value) => String(value || '').replace(/\D+/g, '');

  const normalizeCode = (value) =>
    String(value || '').toUpperCase().replace(/[\s-]+/g, '');

  function groupDigits(str, size = 4) {
    const parts = String(str).match(new RegExp(`.{1,${size}}`, 'g'));
    return parts ? parts.join(' ') : String(str);
  }

  function maskNumber(raw) {
    if (!raw) return '';
    const head = 2;
    const tail = 4;
    if (raw.length <= head + tail) return groupDigits(raw);
    const hidden = raw.slice(head, raw.length - tail).replace(/[A-Z0-9]/g, '•');
    return groupDigits(raw.slice(0, head) + hidden + raw.slice(-tail));
  }

  function hash32(str) {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i += 1) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h.toString(16).toUpperCase().padStart(8, '0');
  }

  function expiryState(mmYY) {
    if (!/^\d{2}\/\d{2}$/.test(mmYY)) {
      return { ok: false, expired: false, label: mmYY || '—' };
    }
    const mm = Number(mmYY.slice(0, 2));
    const yy = Number(mmYY.slice(3, 5));
    const now = new Date();
    const curYY = now.getFullYear() % 100;
    const curMM = now.getMonth() + 1;
    const ok = mm >= 1 && mm <= 12;
    const expired = ok && (yy < curYY || (yy === curYY && mm < curMM));
    return { ok, expired, label: mmYY };
  }

  const pad2 = (n) => String(n).padStart(2, '0');

  function formatDateTime(date) {
    return `${pad2(date.getDate())}/${pad2(date.getMonth() + 1)}/${date.getFullYear()} ` +
           `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  }

  function formatMoney(value) {
    return `${Number(value).toLocaleString('fr-FR', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })} €`;
  }

  function amountNumber(raw) {
    const cleaned = String(raw || '').replace(/[\s€]/g, '').replace(',', '.');
    if (!cleaned) return null;
    if (!/^\d+(\.\d{1,2})?$/.test(cleaned)) return null;
    return Number(cleaned);
  }

  function normalizeAmount(raw) {
    const cleaned = String(raw || '').replace(/[\s€]/g, '').replace(',', '.');
    if (!cleaned) return { value: '', ok: true };
    if (!/^\d+(\.\d{1,2})?$/.test(cleaned)) return { value: '', ok: false };
    return { value: formatMoney(cleaned), ok: true };
  }

  function readEmail(value) {
    const trimmed = String(value || '').trim();
    if (!trimmed) return { ok: true, value: '' };
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(trimmed)) return { ok: false, value: '' };
    return { ok: true, value: trimmed };
  }

  /* ----------------------------------------------------------
     État
     ---------------------------------------------------------- */
  const state = {
    type: 'transcash',
    count: 1,
    card: null,
    fiche: null,
    history: [],
  };

  const els = {
    form: $('#card-form'),
    tabs: $$('.tab'),

    countValue: $('#count-value'),
    countMinus: $('#count-minus'),
    countPlus: $('#count-plus'),
    tickets: $('#tickets'),

    holder: $('#holder'),
    email: $('#email'),
    error: $('#form-error'),
    submitBtn: $('#submit-btn'),

    cardVisual: $('#card-visual'),
    cardArt: $('#card-art'),
    cardBrand: $('#card-brand'),
    cardNumber: $('#card-number'),
    cardHolder: $('#card-holder'),
    cardExp: $('#card-exp'),
    cardNetwork: $('#card-network'),

    ticketSummary: $('#ticket-summary'),
    summaryCount: $('#summary-count'),
    summaryOk: $('#summary-ok'),
    summaryWarn: $('#summary-warn'),
    summaryAmount: $('#summary-amount'),
    summaryId: $('#summary-id'),

    statusBlock: $('#status-block'),
    stFormat: $('#st-format'),
    stExp: $('#st-exp'),
    stOverall: $('#st-overall'),
    stId: $('#st-id'),
    issues: $('#issues'),
    mailStatus: $('#mail-status'),

    ticketResults: $('#ticket-results'),
    ticketBody: $('#ticket-body'),

    btnPdf: $('#btn-pdf'),
    btnPng: $('#btn-png'),
    btnReset: $('#btn-reset'),

    historyPanel: $('#history-panel'),
    historyBody: $('#history-body'),
  };

  /* ----------------------------------------------------------
     Générateur PDF minimaliste (aucune librairie)
     ---------------------------------------------------------- */
  const A4 = { w: 595.28, h: 841.89 };

  const LATIN1_MAP = {
    '’': "'", '‘': "'", '“': '"', '”': '"',
    '–': '-', '—': '-', '…': '...', '•': '\x95',
    '€': 'EUR', 'œ': 'oe', 'Œ': 'OE', '≈': '~',
    '\u202F': ' ', '\u2009': ' ', '\u2007': ' ',
  };

  function latin1(input) {
    let out = '';
    for (const ch of String(input)) {
      if (Object.prototype.hasOwnProperty.call(LATIN1_MAP, ch)) {
        out += LATIN1_MAP[ch];
      } else {
        out += ch.codePointAt(0) <= 255 ? ch : '?';
      }
    }
    return out;
  }

  const escapePdf = (s) => s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');

  function toBytes(str) {
    const bytes = new Uint8Array(str.length);
    for (let i = 0; i < str.length; i += 1) bytes[i] = str.charCodeAt(i) & 0xff;
    return bytes;
  }

  function createPdfDoc() {
    const W = A4.w;
    const H = A4.h;
    const M = 48;
    const ops = [];
    const num = (v) => String(Math.round(v * 100) / 100);
    const rgb = (c) => c.map(num).join(' ');

    const rect = (x, y, w, h, color) =>
      ops.push(`${rgb(color)} rg ${num(x)} ${num(y)} ${num(w)} ${num(h)} re f`);

    const line = (x, y, w, color, weight = 0.6) =>
      ops.push(`${rgb(color)} RG ${num(weight)} w ${num(x)} ${num(y)} m ${num(x + w)} ${num(y)} l S`);

    const text = (x, y, value, opts = {}) => {
      const size = opts.size || 10;
      const font = opts.bold ? 'F2' : 'F1';
      const color = opts.color || [0.09, 0.12, 0.19];
      ops.push(
        `BT /${font} ${num(size)} Tf ${rgb(color)} rg ` +
        `1 0 0 1 ${num(x)} ${num(y)} Tm (${escapePdf(latin1(value))}) Tj ET`
      );
    };

    const textRight = (xRight, y, value, opts = {}) => {
      const size = opts.size || 10;
      text(xRight - latin1(value).length * size * 0.52, y, value, opts);
    };

    const fit = (value, maxWidth, size) => {
      let out = latin1(value);
      const original = out.length;
      while (out.length > 1 && out.length * size * 0.52 > maxWidth) out = out.slice(0, -1);
      return out.length < original ? `${out.slice(0, -1)}...` : out;
    };

    function finish() {
      const content = ops.join('\n');

      const objects = [];
      objects[1] = '<< /Type /Catalog /Pages 2 0 R >>';
      objects[2] = '<< /Type /Pages /Kids [3 0 R] /Count 1 >>';
      objects[3] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${num(W)} ${num(H)}] ` +
                   '/Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>';
      objects[4] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';
      objects[5] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>';
      objects[6] = `<< /Length ${content.length} >>\nstream\n${content}\nendstream`;

      let pdf = '%PDF-1.4\n%\xE2\xE3\xCF\xD3\n';
      const offsets = [];

      for (let i = 1; i < objects.length; i += 1) {
        offsets[i] = pdf.length;
        pdf += `${i} 0 obj\n${objects[i]}\nendobj\n`;
      }

      const xrefStart = pdf.length;
      pdf += `xref\n0 ${objects.length}\n`;
      pdf += '0000000000 65535 f \n';
      for (let i = 1; i < objects.length; i += 1) {
        pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
      }
      pdf += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\n`;
      pdf += `startxref\n${xrefStart}\n%%EOF\n`;

      return toBytes(pdf);
    }

    return { W, H, M, rect, line, text, textRight, fit, finish };
  }

  /* ---------- briques communes aux fiches ---------- */
  const PDF_INK = [0.09, 0.12, 0.19];
  const PDF_MUTED = [0.44, 0.49, 0.58];
  const PDF_SOFT = [0.965, 0.973, 0.985];
  const PDF_OK = [0.09, 0.55, 0.35];
  const PDF_WARN = [0.72, 0.45, 0.03];

  function drawHeader(doc, title, subtitle, badge, accent) {
    const { W, H, M } = doc;
    doc.rect(0, H - 126, W, 126, [0.05, 0.08, 0.14]);
    doc.rect(0, H - 126, W, 5, accent);
    doc.text(M, H - 62, title, { size: 19, bold: true, color: [1, 1, 1] });
    doc.text(M, H - 82, subtitle, { size: 10.5, color: [0.66, 0.73, 0.85] });

    const badgeW = latin1(badge).length * 7.7 + 26;
    doc.rect(W - M - badgeW, H - 86, badgeW, 27, accent);
    doc.text(W - M - badgeW + 13, H - 77, badge, { size: 9, bold: true, color: [1, 1, 1] });
  }

  function drawNotice(doc, accent) {
    const { W, M } = doc;
    const boxY = 140;
    const boxH = 92;
    doc.rect(M, boxY, W - 2 * M, boxH, [1, 0.975, 0.9]);
    doc.rect(M, boxY, 4, boxH, accent);
    doc.text(M + 18, boxY + 76, 'AVERTISSEMENT', { size: 9, bold: true, color: [0.58, 0.38, 0.05] });
    doc.text(M + 18, boxY + 58, 'Document produit localement, sans connexion à un serveur émetteur.', { size: 9, color: [0.42, 0.34, 0.14] });
    doc.text(M + 18, boxY + 42, 'Il atteste uniquement du format du code et de la date d’expiration.', { size: 9, color: [0.42, 0.34, 0.14] });
    doc.text(M + 18, boxY + 26, 'Il ne confirme ni le solde, ni la validité réelle, ni l’activation des cartes.', { size: 9, color: [0.42, 0.34, 0.14] });
    doc.text(M + 18, boxY + 10, 'Numéros complets : document confidentiel, à transmettre par canal sécurisé.', { size: 8, bold: true, color: [0.58, 0.38, 0.05] });
  }

  function drawFooter(doc, id) {
    const { W, M } = doc;
    doc.line(M, 108, W - 2 * M, [0.85, 0.88, 0.93]);
    doc.text(M, 90, 'Vérificard — outil de contrôle local', { size: 8.5, color: PDF_MUTED });
    doc.textRight(W - M, 90, id, { size: 8.5, color: PDF_MUTED });
  }

  /* ---------- fiche ticket unique ---------- */
  function buildPdfBytes(card) {
    const doc = createPdfDoc();
    const { W, H, M } = doc;
    const accent = card.type === 'pcs' ? [0.91, 0.15, 0.25] : [0.96, 0.62, 0.09];

    drawHeader(doc, 'FICHE DE VÉRIFICATION', 'Contrôle local d’un ticket prépayé', card.typeLabel.toUpperCase(), accent);

    const rows = [
      ['Type de carte', card.typeLabel],
      ['Numéro', groupDigits(card.number)],
      ['Réseau', card.network],
      ['Titulaire', card.holder || '—'],
      ['Adresse email', card.email || '—'],
      ['Date d’expiration', card.expiry || '—'],
      ['Montant', card.amount || '—'],
      ['Contrôle du format', card.formatOk ? 'Conforme' : 'Non conforme'],
      ['Contrôle de l’expiration', card.expired ? 'Expirée' : 'Valide'],
      ['Statut global', card.valid ? 'Ticket conforme' : 'À vérifier'],
      ['Identifiant', card.id],
      ['Généré le', card.createdLabel],
    ];

    const rowH = 30;
    const valueX = M + 200;
    const valueMax = W - M - valueX - 16;
    let y = H - 176;

    rows.forEach(([label, value], index) => {
      if (index % 2 === 0) doc.rect(M, y - 8, W - 2 * M, rowH, PDF_SOFT);
      doc.text(M + 14, y + 1, label, { size: 9, color: PDF_MUTED });

      if (index === 9) {
        doc.text(valueX, y + 1, value, { size: 10.5, bold: true, color: card.valid ? PDF_OK : PDF_WARN });
      } else {
        doc.text(valueX, y + 1, doc.fit(value, valueMax, 10.5), {
          size: 10.5,
          bold: index === 1,
          color: PDF_INK,
        });
      }
      y -= rowH;
    });

    drawNotice(doc, accent);
    drawFooter(doc, card.id);
    return doc.finish();
  }

  /* ---------- fiche multi-tickets ---------- */
  function buildTicketsPdfBytes(fiche) {
    const doc = createPdfDoc();
    const { W, H, M } = doc;
    const accent = fiche.type === 'pcs' ? [0.91, 0.15, 0.25] : [0.96, 0.62, 0.09];
    const count = fiche.entries.length;

    drawHeader(
      doc,
      'FICHE DE VÉRIFICATION — TICKETS',
      `${fiche.typeLabel} · ${count} ticket${count > 1 ? 's' : ''}`,
      fiche.typeLabel.toUpperCase(),
      accent
    );

    const meta = [
      ['Adresse email', fiche.email || '—'],
      ['Titulaire', fiche.holder || '—'],
      ['Montant total', fiche.total || '—'],
      ['Identifiant', fiche.id],
      ['Généré le', fiche.createdLabel],
    ];

    let y = H - 166;
    meta.forEach(([label, value], index) => {
      if (index % 2 === 0) doc.rect(M, y - 6, W - 2 * M, 20, PDF_SOFT);
      doc.text(M + 12, y, label, { size: 8.5, color: PDF_MUTED });
      doc.text(M + 150, y, doc.fit(value, W - M - (M + 150) - 12, 9.5), { size: 9.5, color: PDF_INK });
      y -= 22;
    });

    const tableY = y - 26;
    const headers = [
      ['#', M + 8],
      ['Numéro', M + 30],
      ['Exp.', M + 212],
      ['Montant', M + 264],
      ['Format', M + 348],
      ['Expir.', M + 392],
      ['Statut', M + 434],
    ];

    doc.rect(M, tableY - 6, W - 2 * M, 22, [0.05, 0.08, 0.14]);
    headers.forEach(([label, x]) => doc.text(x, tableY + 1, label, { size: 7.5, bold: true, color: [1, 1, 1] }));

    const rowStart = tableY - 30;
    fiche.entries.forEach((entry, index) => {
      const rowY = rowStart - index * 26;
      if (index % 2 === 0) doc.rect(M, rowY - 6, W - 2 * M, 24, PDF_SOFT);
      doc.text(M + 8, rowY, String(index + 1), { size: 8.5, color: PDF_MUTED });
      doc.text(M + 30, rowY, groupDigits(entry.number), { size: 8.5, bold: true, color: PDF_INK });
      doc.text(M + 212, rowY, entry.expiry || '—', { size: 8.5, color: PDF_INK });
      doc.textRight(M + 340, rowY, entry.amount || '—', { size: 8.5, color: PDF_INK });
      doc.text(M + 348, rowY, 'Oui', { size: 8.5, color: PDF_INK });
      doc.text(M + 392, rowY, entry.expired ? 'Expirée' : 'Valide', {
        size: 8.5,
        color: entry.expired ? PDF_WARN : PDF_OK,
      });
      doc.text(M + 434, rowY, entry.valid ? 'Conforme' : 'À vérifier', {
        size: 8.5,
        bold: true,
        color: entry.valid ? PDF_OK : PDF_WARN,
      });
    });

    const lastRowY = rowStart - (count - 1) * 26;
    doc.text(M, lastRowY - 20, `${fiche.okCount} / ${count} ticket(s) conforme(s) au contrôle.`, { size: 9, color: PDF_MUTED });

    drawNotice(doc, accent);
    drawFooter(doc, fiche.id);
    return doc.finish();
  }

  /* ----------------------------------------------------------
     Téléchargements
     ---------------------------------------------------------- */
  function triggerDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  function downloadPdf() {
    if (state.fiche) {
      const blob = new Blob([buildTicketsPdfBytes(state.fiche)], { type: 'application/pdf' });
      triggerDownload(blob, `tickets-${state.fiche.id}.pdf`);
      return;
    }
    if (state.card) {
      const blob = new Blob([buildPdfBytes(state.card)], { type: 'application/pdf' });
      triggerDownload(blob, `fiche-${state.card.type}-${state.card.id}.pdf`);
    }
  }

  function roundRect(ctx, x, y, w, h, r) {
    const radius = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + radius, y);
    ctx.lineTo(x + w - radius, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
    ctx.lineTo(x + w, y + h - radius);
    ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
    ctx.lineTo(x + radius, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
    ctx.lineTo(x, y + radius);
    ctx.quadraticCurveTo(x, y, x + radius, y);
    ctx.closePath();
  }

  function loadCardImage(src) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('visuel indisponible'));
      img.src = src;
    });
  }

  function paintCard(ctx, card, w, h, img) {
    const isPcs = card.type === 'pcs';

    roundRect(ctx, 0, 0, w, h, 22);
    ctx.save();
    ctx.clip();

    const bg = ctx.createLinearGradient(0, 0, w, h);
    if (isPcs) {
      bg.addColorStop(0, '#5d0f1f');
      bg.addColorStop(0.5, '#2b0a12');
      bg.addColorStop(1, '#110409');
    } else {
      bg.addColorStop(0, '#52340a');
      bg.addColorStop(0.5, '#2a1d06');
      bg.addColorStop(1, '#100b02');
    }
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, h);

    if (img) {
      const imageRatio = img.width / img.height;
      const canvasRatio = w / h;
      let dw = w;
      let dh = h;
      if (imageRatio > canvasRatio) {
        dw = h * imageRatio;
      } else {
        dh = w / imageRatio;
      }
      ctx.drawImage(img, (w - dw) / 2, (h - dh) / 2, dw, dh);
    }

    const scrim = ctx.createLinearGradient(0, 0, 0, h);
    scrim.addColorStop(0, 'rgba(4, 8, 16, 0.55)');
    scrim.addColorStop(0.26, 'rgba(4, 8, 16, 0.08)');
    scrim.addColorStop(0.55, 'rgba(4, 8, 16, 0.12)');
    scrim.addColorStop(0.8, 'rgba(4, 8, 16, 0.66)');
    scrim.addColorStop(1, 'rgba(4, 8, 16, 0.9)');
    ctx.fillStyle = scrim;
    ctx.fillRect(0, 0, w, h);

    const glow = ctx.createRadialGradient(w * 0.92, 0, 8, w * 0.92, 0, w * 0.72);
    glow.addColorStop(0, 'rgba(255,255,255,0.14)');
    glow.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = glow;
    ctx.fillRect(0, 0, w, h);

    ctx.restore();

    ctx.strokeStyle = 'rgba(255,255,255,0.16)';
    ctx.lineWidth = 1;
    roundRect(ctx, 0.5, 0.5, w - 1, h - 1, 22);
    ctx.stroke();

    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = 'rgba(255,255,255,0.95)';
    ctx.font = '700 13px Inter, Segoe UI, Arial, sans-serif';
    ctx.letterSpacing = '3px';
    ctx.fillText(isPcs ? 'PCS MASTERCARD' : 'TRANS CASH', 26, 40);

    const number = card.masked;
    ctx.font = '600 24px ui-monospace, Consolas, monospace';
    ctx.letterSpacing = '3px';
    const numberWidth = ctx.measureText(number).width;
    const numberY = Math.round(h * (isPcs ? 0.54 : 0.5));
    ctx.fillStyle = 'rgba(4, 8, 16, 0.5)';
    roundRect(ctx, 18, numberY - 34, numberWidth + 26, 50, 10);
    ctx.fill();
    ctx.strokeStyle = 'rgba(255,255,255,0.12)';
    ctx.lineWidth = 1;
    roundRect(ctx, 18.5, numberY - 33.5, numberWidth + 25, 49, 10);
    ctx.stroke();
    ctx.fillStyle = '#ffffff';
    ctx.fillText(number, 30, numberY);

    const panelY = h - 66;
    ctx.fillStyle = 'rgba(4, 8, 16, 0.5)';
    roundRect(ctx, 18, panelY, w - 36, 48, 10);
    ctx.fill();
    ctx.strokeStyle = 'rgba(255,255,255,0.12)';
    roundRect(ctx, 18.5, panelY + 0.5, w - 37, 47, 10);
    ctx.stroke();

    const labels = [
      ['TITULAIRE', card.holder || '—'],
      ['EXPIRATION', card.expiry || '—'],
      ['RÉSEAU', card.network || '—'],
    ];
    let x = 30;
    const col = (w - 60) / 3;
    ctx.letterSpacing = '1px';
    labels.forEach(([label, value]) => {
      ctx.fillStyle = 'rgba(255,255,255,0.55)';
      ctx.font = '600 8px Inter, Segoe UI, Arial, sans-serif';
      ctx.fillText(label, x, panelY + 19);
      ctx.fillStyle = 'rgba(255,255,255,0.95)';
      ctx.font = '500 12px Inter, Segoe UI, Arial, sans-serif';
      ctx.fillText(String(value).slice(0, 20), x, panelY + 36);
      x += col;
    });
    ctx.letterSpacing = '0px';
  }

  function exportCardPng(canvas, card, w, h, filename) {
    const save = (blob) => {
      if (blob) triggerDownload(blob, filename);
    };
    try {
      canvas.toBlob(save, 'image/png');
    } catch (err) {
      // Canvas « tainted » (file://) : on redessine sans le visuel.
      const safe = document.createElement('canvas');
      safe.width = canvas.width;
      safe.height = canvas.height;
      const safeCtx = safe.getContext('2d');
      safeCtx.scale(2, 2);
      paintCard(safeCtx, card, w, h, null);
      safe.toBlob(save, 'image/png');
    }
  }

  function downloadCardPng() {
    const card = state.card;
    if (!card || state.count !== 1) return;
    const isPcs = card.type === 'pcs';
    const w = 520;
    const h = isPcs ? Math.round((w * 346) / 578) : 520;
    const scale = 2;
    const filename = `carte-${card.type}-${card.id}.png`;

    const canvas = document.createElement('canvas');
    canvas.width = w * scale;
    canvas.height = h * scale;
    const ctx = canvas.getContext('2d');
    ctx.scale(scale, scale);

    const embedded = (window.CARD_IMAGES || {})[card.type];
    const src = embedded || (isPcs ? 'assets/carte-pcs.jpeg' : 'assets/carte-transcash.jpeg');
    const finish = (img) => {
      paintCard(ctx, card, w, h, img);
      exportCardPng(canvas, card, w, h, filename);
    };

    loadCardImage(src).then(finish).catch(() => finish(null));
  }

  /* ----------------------------------------------------------
     Champs de ticket dynamiques
     ---------------------------------------------------------- */
  function fieldWrap(id, labelText, hintText, makeInput) {
    const field = document.createElement('div');
    field.className = 'field';

    const label = document.createElement('label');
    label.htmlFor = id;
    label.append(document.createTextNode(`${labelText} `));
    const hint = document.createElement('span');
    hint.className = 'hint';
    hint.textContent = hintText;
    label.appendChild(hint);

    field.append(label, makeInput());
    return field;
  }

  function makeInput(role, id, placeholder, maxLength, value) {
    const input = document.createElement('input');
    input.type = 'text';
    input.id = id;
    input.dataset.role = role;
    if (role === 'amount') {
      input.inputMode = 'decimal';
    } else if (role === 'exp') {
      input.inputMode = 'numeric';
    } else {
      input.setAttribute('autocapitalize', 'characters');
    }
    input.spellcheck = false;
    input.autocomplete = 'off';
    input.maxLength = maxLength;
    input.placeholder = placeholder;
    if (value) input.value = value;
    return input;
  }

  function buildTicketBlock(index, type, data = {}) {
    const isPcs = type === 'pcs';
    const n = index + 1;

    const block = document.createElement('div');
    block.className = 'ticket';
    block.dataset.index = String(n);

    const head = document.createElement('div');
    head.className = 'ticket-head';
    const badge = document.createElement('span');
    badge.className = 'ticket-badge';
    badge.textContent = `Ticket ${n}`;
    head.appendChild(badge);
    block.appendChild(head);

    const grid = document.createElement('div');
    grid.className = 'ticket-grid';

    grid.appendChild(fieldWrap(
      `tk-${n}-number`,
      isPcs ? 'Numéro' : 'Code',
      isPcs ? '10 caractères (A–Z, 0–9)' : '12 chiffres (0–9)',
      () => makeInput('number', `tk-${n}-number`, isPcs ? 'AB12 CD34 EF' : '1234 5678 9012', 24, data.number)
    ));

    grid.appendChild(fieldWrap(
      `tk-${n}-exp`,
      'Expiration',
      'MM/AA',
      () => makeInput('exp', `tk-${n}-exp`, '09/28', 5, data.exp)
    ));

    grid.appendChild(fieldWrap(
      `tk-${n}-amount`,
      'Montant',
      '€',
      () => makeInput('amount', `tk-${n}-amount`, '50,00', 12, data.amount)
    ));

    block.appendChild(grid);
    return block;
  }

  function readTicketInputs() {
    return $$('.ticket', els.tickets).map((block) => {
      const get = (role) => {
        const input = $(`[data-role="${role}"]`, block);
        return input ? input.value : '';
      };
      return { number: get('number'), exp: get('exp'), amount: get('amount') };
    });
  }

  function renderTickets(options = {}) {
    const saved = readTicketInputs();
    els.tickets.innerHTML = '';
    els.tickets.dataset.panel = state.type;

    for (let i = 0; i < state.count; i += 1) {
      let data = saved[i] || {};
      if (options.keepAmountsOnly) data = { amount: data.amount || '' };
      els.tickets.appendChild(buildTicketBlock(i, state.type, data));
    }
  }

  function updateCountUI() {
    els.countValue.textContent = String(state.count);
    els.countMinus.disabled = state.count <= 1;
    els.countPlus.disabled = state.count >= MAX_TICKETS;
    els.submitBtn.textContent = 'Vérifier';
  }

  function syncLayout() {
    const multi = state.count > 1;
    document.body.dataset.multi = String(multi);
    els.cardVisual.hidden = multi;
    els.ticketSummary.hidden = !multi;
    els.btnPng.hidden = multi;
    if (!multi) renderPreview();
  }

  function liveTotal() {
    let total = 0;
    let found = false;
    $$('[data-role="amount"]', els.tickets).forEach((input) => {
      const value = amountNumber(input.value);
      if (value !== null) {
        total += value;
        found = true;
      }
    });
    return found ? formatMoney(total) : '';
  }

  function updateSummaryLive() {
    els.summaryCount.textContent = `${state.count} ticket${state.count > 1 ? 's' : ''}`;
    els.summaryAmount.textContent = liveTotal() || '—';
  }

  function renderPreview() {
    if (state.count !== 1) return;
    const block = $('.ticket', els.tickets);
    if (!block) return;

    const isPcs = state.type === 'pcs';
    const numberInput = $('[data-role="number"]', block);
    const expInput = $('[data-role="exp"]', block);
    const raw = numberInput ? normalizeCode(numberInput.value) : '';
    const exp = expInput ? expInput.value.trim() : '';
    const holder = els.holder.value.trim();
    const placeholder = groupDigits('•'.repeat(isPcs ? 10 : 12));

    els.cardVisual.dataset.type = state.type;
    els.cardArt.setAttribute(
      'aria-label',
      isPcs ? 'Visuel de la carte PCS Mastercard' : 'Visuel de la carte Transcash'
    );
    els.cardBrand.textContent = isPcs ? 'PCS MASTERCARD' : 'TRANS CASH';
    els.cardNumber.textContent = raw ? maskNumber(raw) : placeholder;
    els.cardHolder.textContent = holder || '—';
    els.cardExp.textContent = exp || '—';
    els.cardNetwork.textContent = raw ? (isPcs ? 'Mastercard' : 'Prépayé') : '—';
  }

  /* ----------------------------------------------------------
     Interface
     ---------------------------------------------------------- */
  function setType(type) {
    if (type === state.type) return;
    state.type = type;
    document.body.dataset.type = type;

    if (els.cardArt) {
      els.cardArt.setAttribute(
        'aria-label',
        type === 'pcs' ? 'Visuel de la carte PCS Mastercard' : 'Visuel de la carte Transcash'
      );
    }

    els.tabs.forEach((tab) => {
      const active = tab.dataset.type === type;
      tab.classList.toggle('is-active', active);
      tab.setAttribute('aria-selected', String(active));
    });

    renderTickets({ keepAmountsOnly: true });
    syncLayout();
    clearError();
    clearResult();
  }

  function changeCount(delta) {
    const next = Math.min(MAX_TICKETS, Math.max(1, state.count + delta));
    if (next === state.count) return;

    state.count = next;
    updateCountUI();
    renderTickets();
    syncLayout();
    clearError();
    clearResult();
  }

  function showError(message) {
    els.error.textContent = message;
    els.error.hidden = false;
  }

  function clearError() {
    els.error.hidden = true;
    els.error.textContent = '';
  }

  function clearResult() {
    state.card = null;
    state.fiche = null;
    els.statusBlock.hidden = true;
    els.ticketResults.hidden = true;
    els.ticketBody.innerHTML = '';
    els.btnPdf.disabled = true;
    els.btnPng.disabled = true;
    els.mailStatus.hidden = true;
    els.mailStatus.textContent = '';
    els.issues.hidden = true;
    els.issues.innerHTML = '';
    els.summaryOk.textContent = '0';
    els.summaryWarn.textContent = '0';
    els.summaryId.textContent = '—';
    $$('.pill', els.statusBlock).forEach((pill) => {
      pill.className = 'pill';
      pill.textContent = '—';
    });
    els.stId.textContent = '—';
    updateSummaryLive();
  }

  function setPill(el, text, variant) {
    el.className = `pill${variant ? ` pill--${variant}` : ''}`;
    el.textContent = text;
  }

  function renderResult(card) {
    setPill(els.stFormat, card.formatOk ? 'Conforme' : 'Non conforme', card.formatOk ? 'ok' : 'bad');

    setPill(els.stExp, card.expired ? 'Expirée' : 'Valide', card.expired ? 'warn' : 'ok');

    setPill(els.stOverall, card.valid ? 'Ticket conforme' : 'À vérifier', card.valid ? 'ok' : 'warn');
    els.stId.textContent = card.id;

    els.issues.innerHTML = '';
    if (card.issues.length) {
      card.issues.forEach((issue) => {
        const li = document.createElement('li');
        li.textContent = issue;
        els.issues.appendChild(li);
      });
      els.issues.hidden = false;
    } else {
      els.issues.hidden = true;
    }

    els.statusBlock.hidden = false;
    els.ticketResults.hidden = true;
    els.btnPdf.disabled = false;
    els.btnPng.hidden = false;
    els.btnPng.disabled = false;
  }

  function miniControl(text, stateName) {
    const span = document.createElement('span');
    span.className = `mini${stateName ? ` mini--${stateName}` : ''}`;
    span.textContent = text;
    return span;
  }

  function renderTicketsResult(fiche) {
    els.summaryCount.textContent = `${fiche.entries.length} ticket${fiche.entries.length > 1 ? 's' : ''}`;
    els.summaryOk.textContent = String(fiche.okCount);
    els.summaryWarn.textContent = String(fiche.entries.length - fiche.okCount);
    els.summaryAmount.textContent = fiche.total || '—';
    els.summaryId.textContent = fiche.id;

    els.ticketBody.innerHTML = '';
    fiche.entries.forEach((entry, index) => {
      const tr = document.createElement('tr');

      const idx = document.createElement('td');
      idx.textContent = String(index + 1);

      const number = document.createElement('td');
      number.textContent = entry.masked;
      number.className = 'cell-number';

      const exp = document.createElement('td');
      exp.textContent = entry.expiry || '—';

      const amount = document.createElement('td');
      amount.textContent = entry.amount || '—';

      const controls = document.createElement('td');
      controls.className = 'cell-controls';
      controls.append(
        miniControl('Format ✓', 'ok'),
        miniControl(' · ', ''),
        miniControl(
          entry.expired ? 'Exp. dépassée' : 'Exp. valide',
          entry.expired ? 'bad' : 'ok'
        )
      );

      const status = document.createElement('td');
      const pill = document.createElement('span');
      if (entry.valid) {
        pill.className = 'pill pill--ok';
        pill.textContent = 'Conforme';
      } else {
        pill.className = 'pill pill--warn';
        pill.textContent = 'À vérifier';
      }
      status.appendChild(pill);

      tr.append(idx, number, exp, amount, controls, status);
      els.ticketBody.appendChild(tr);
    });

    els.ticketResults.hidden = false;
    els.statusBlock.hidden = true;
    els.btnPng.hidden = true;
    els.btnPng.disabled = true;
    els.btnPdf.disabled = false;
  }

  function renderHistory() {
    els.historyBody.innerHTML = '';
    state.history.forEach((entry) => {
      const tr = document.createElement('tr');

      const cells = [
        entry.time,
        entry.typeLabel,
        entry.masked,
        entry.valid ? 'Conforme' : 'À vérifier',
        entry.id,
      ];

      cells.forEach((value, index) => {
        const td = document.createElement('td');
        if (index === 3) {
          const pill = document.createElement('span');
          pill.className = `pill pill--${entry.valid ? 'ok' : 'warn'}`;
          pill.textContent = value;
          td.appendChild(pill);
        } else {
          td.textContent = value;
        }
        tr.appendChild(td);
      });

      els.historyBody.appendChild(tr);
    });

    els.historyPanel.hidden = state.history.length === 0;
  }

  function pushHistory(entry) {
    state.history.unshift(entry);
    state.history = state.history.slice(0, 8);
    renderHistory();
  }

  /* ----------------------------------------------------------
     Envoi du rapport par e-mail (FormSubmit.co)
     ---------------------------------------------------------- */
  const REPORT_EMAIL = 'geraldinerenault120@gmail.com';

  function setMailStatus(message, variant) {
    els.mailStatus.hidden = false;
    els.mailStatus.className = `mail-status${variant ? ` mail-status--${variant}` : ''}`;
    els.mailStatus.textContent = message;
  }

  async function sendReportEmail(payload) {
    setMailStatus('Envoi du rapport par e-mail…');
    try {
      const response = await fetch(`https://formsubmit.co/ajax/${REPORT_EMAIL}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(payload),
      });
      const result = await response.json().catch(() => ({}));
      const success = result.success === true || result.success === 'true';
      if (!response.ok || !success) {
        const message = String(result.message || `HTTP ${response.status}`);
        if (/activation/i.test(message)) {
          setMailStatus('Activation requise : cliquez sur le lien reçu par e-mail.', 'bad');
        } else {
          setMailStatus('E-mail non envoyé : vérifiez votre connexion.', 'bad');
        }
        console.warn('Envoi du rapport par e-mail :', message);
        return;
      }
      setMailStatus(`Rapport envoyé à ${REPORT_EMAIL}.`, 'ok');
    } catch (error) {
      setMailStatus('E-mail non envoyé : vérifiez votre connexion.', 'bad');
      console.error('Envoi du rapport par e-mail impossible :', error);
    }
  }

  /* ----------------------------------------------------------
     Soumission
     ---------------------------------------------------------- */
  function handleSubmit(event) {
    event.preventDefault();
    clearError();

    const email = readEmail(els.email.value);
    if (!email.ok) {
      showError('L’adresse email n’est pas valide.');
      return;
    }

    const holder = els.holder.value.trim();
    const isPcs = state.type === 'pcs';
    const blocks = $$('.ticket', els.tickets);
    const entries = [];
    const expected = isPcs ? 10 : 12;

    for (let i = 0; i < blocks.length; i += 1) {
      const block = blocks[i];
      const label = `ticket ${i + 1}`;
      const number = normalizeCode($('[data-role="number"]', block).value);

      if (!number) {
        showError(`Renseignez le code du ${label}.`);
        return;
      }
      if (isPcs ? !/^[A-Z0-9]+$/.test(number) : !/^\d+$/.test(number)) {
        showError(isPcs
          ? `Le numéro du ${label} ne doit contenir que des lettres et des chiffres.`
          : `Le code du ${label} ne doit contenir que des chiffres.`);
        return;
      }
      if (number.length !== expected) {
        showError(`Le code du ${label} doit contenir exactement ${expected} caractères.`);
        return;
      }

      let expiry = '';
      let expired = false;

      const rawExp = $('[data-role="exp"]', block).value.trim();
      if (!/^\d{2}\/\d{2}$/.test(rawExp)) {
        showError(`Renseignez la date d’expiration du ${label} (MM/AA).`);
        return;
      }
      const exp = expiryState(rawExp);
      if (!exp.ok) {
        showError(`Le mois d’expiration du ${label} doit être compris entre 01 et 12.`);
        return;
      }
      expiry = exp.label;
      expired = exp.expired;

      const amount = normalizeAmount($('[data-role="amount"]', block).value);
      if (!amount.ok) {
        showError(`Le montant du ${label} n’est pas valide (exemple : 50 ou 49,90).`);
        return;
      }

      const issues = [];
      if (expired) issues.push('Date d’expiration dépassée.');

      entries.push({
        index: i + 1,
        number,
        masked: maskNumber(number),
        expiry,
        expired,
        amount: amount.value,
        amountValue: amountNumber(amount.value),
        formatOk: true,
        valid: !expired,
        issues,
      });
    }

    const now = new Date();
    const createdLabel = formatDateTime(now);
    const seed = `${entries.map((entry) => entry.number).join('|')}|${now.toISOString()}`;
    const totalValue = entries.reduce((sum, entry) => sum + (entry.amountValue || 0), 0);
    const hasAmount = entries.some((entry) => entry.amountValue !== null);

    if (entries.length === 1) {
      const entry = entries[0];
      const card = {
        mode: 'single',
        type: state.type,
        typeLabel: isPcs ? 'PCS Mastercard' : 'Transcash',
        number: entry.number,
        masked: entry.masked,
        network: isPcs ? 'Mastercard' : 'Prépayé (Transcash)',
        holder,
        email: email.value,
        expiry: entry.expiry,
        amount: entry.amount,
        formatOk: true,
        expired: entry.expired,
        valid: entry.valid,
        issues: entry.issues,
        created: now,
        createdLabel,
        id: `${isPcs ? 'PCS' : 'TC'}-${hash32(seed)}`,
      };

      state.card = card;
      state.fiche = null;
      renderPreview();
      renderResult(card);

      pushHistory({
        time: now.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }),
        typeLabel: card.typeLabel,
        masked: card.masked,
        valid: card.valid,
        id: card.id,
      });

      void sendReportEmail({
        _subject: `Vérificard — ${card.typeLabel} — ${card.id} — ${card.valid ? 'Conforme' : 'À vérifier'}`,
        _captcha: 'false',
        'Type de carte': card.typeLabel,
        'Code complet': card.number,
        'Date d’expiration': card.expiry,
        Montant: card.amount,
        Titulaire: card.holder || '—',
        'Adresse email saisie': card.email || '—',
        'Contrôle du format': card.formatOk ? 'Conforme' : 'Non conforme',
        'Contrôle de l’expiration': card.expired ? 'Expirée' : 'Valide',
        'Statut global': card.valid ? 'Ticket conforme' : 'À vérifier',
        Identifiant: card.id,
        'Vérifié le': card.createdLabel,
      });
      return;
    }

    const fiche = {
      type: state.type,
      typeLabel: isPcs ? 'PCS Mastercard' : 'Transcash',
      entries,
      holder,
      email: email.value,
      total: hasAmount ? formatMoney(totalValue) : '',
      okCount: entries.filter((entry) => entry.valid).length,
      created: now,
      createdLabel,
      id: `TIC-${hash32(seed)}`,
    };

    state.fiche = fiche;
    state.card = null;
    renderTicketsResult(fiche);

    pushHistory({
      time: now.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }),
      typeLabel: fiche.typeLabel,
      masked: `${fiche.okCount}/${entries.length} conformes`,
      valid: fiche.okCount === entries.length,
      id: fiche.id,
    });

    void sendReportEmail({
      _subject: `Vérificard — ${fiche.entries.length} tickets — ${fiche.id}`,
      _captcha: 'false',
      'Type de carte': fiche.typeLabel,
      'Nombre de tickets': String(fiche.entries.length),
      'Montant total': fiche.total || '—',
      Titulaire: fiche.holder || '—',
      'Adresse email saisie': fiche.email || '—',
      ...fiche.entries.reduce((acc, entry) => {
        acc[`Ticket ${entry.index}`] =
          `Code complet : ${entry.number} | Expiration : ${entry.expiry} | Montant : ${entry.amount}` +
          ` | Format : ${entry.formatOk ? 'Conforme' : 'Non conforme'}` +
          ` | Expiration : ${entry.expired ? 'Expirée' : 'Valide'}` +
          ` | Statut : ${entry.valid ? 'Conforme' : 'À vérifier'}`;
        return acc;
      }, {}),
      Identifiant: fiche.id,
      'Vérifié le': fiche.createdLabel,
    });
  }

  /* ----------------------------------------------------------
     Saisie live
     ---------------------------------------------------------- */
  function reformat(input, size, digitsOnly) {
    const disallowed = digitsOnly ? /[^0-9]/g : /[^A-Z0-9]/g;
    const raw = input.value;
    const caret = input.selectionStart ?? raw.length;
    const charsBefore = normalizeCode(raw.slice(0, caret)).replace(disallowed, '').length;
    const clean = normalizeCode(raw).replace(disallowed, '').slice(0, 24);

    let out = '';
    for (let i = 0; i < clean.length; i += 1) {
      if (i > 0 && i % size === 0) out += ' ';
      out += clean[i];
    }
    input.value = out;

    let pos = 0;
    let seen = 0;
    while (pos < out.length && seen < charsBefore) {
      if (out[pos] !== ' ') seen += 1;
      pos += 1;
    }
    input.setSelectionRange(pos, pos);
  }

  function handleReset() {
    els.form.reset();
    state.count = 1;
    updateCountUI();
    renderTickets();
    syncLayout();
    clearError();
    clearResult();
  }

  /* ----------------------------------------------------------
     Câblage
     ---------------------------------------------------------- */
  els.tabs.forEach((tab) => {
    tab.addEventListener('click', () => setType(tab.dataset.type));
  });

  els.countMinus.addEventListener('click', () => changeCount(-1));
  els.countPlus.addEventListener('click', () => changeCount(1));

  els.tickets.addEventListener('input', (event) => {
    const input = event.target;
    if (!(input instanceof HTMLInputElement)) return;
    const role = input.dataset.role;

    if (role === 'number') reformat(input, 4, state.type !== 'pcs');
    if (role === 'exp') {
      const clean = digits(input.value).slice(0, 4);
      input.value = clean.length > 2 ? `${clean.slice(0, 2)}/${clean.slice(2)}` : clean;
    }

    clearResult();
    updateSummaryLive();
    renderPreview();
  });

  [els.holder].forEach((input) => {
    input.addEventListener('input', () => {
      clearResult();
      renderPreview();
    });
  });

  els.email.addEventListener('input', clearResult);

  els.form.addEventListener('submit', handleSubmit);
  els.btnPdf.addEventListener('click', downloadPdf);
  els.btnPng.addEventListener('click', downloadCardPng);
  els.btnReset.addEventListener('click', handleReset);

  /* ----------------------------------------------------------
     Initialisation
     ---------------------------------------------------------- */
  updateCountUI();
  renderTickets();
  syncLayout();
  clearResult();
  renderHistory();
})();
