'use strict';

const MAX_IMAGE_BYTES = 160 * 1024;
const MAX_IMAGE_SIDE = 1280;
const MAX_LONG_IMAGE_HEIGHT = 4096;
const MAX_DOCUMENT_SIDE = 16_384;
const MAX_DOCUMENT_PIXELS = 24_000_000;
const MIN_VIEWPORT_SIDE = 320;
const MAX_VIEWPORT_WIDTH = 1920;
const MAX_VIEWPORT_HEIGHT = 1600;
const DEFAULT_IMAGE_BYTES = 96 * 1024;
const DEFAULT_IMAGE_SIDE = 768;
const SCREENSHOT_TIMEOUT_MS = 3000;
const PARKED_COPY_TIMEOUT_MS = 600;

function captureError(code, message) {
  return Object.assign(Error(message), { code });
}

function bounded(value, fallback, min, max, label) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) {
    throw captureError('capture_invalid', `${label} must be an integer from ${min} to ${max}`);
  }
  return value;
}

function clipToViewport(rect, viewport) {
  const width = viewport?.width ?? viewport?.clientWidth;
  const height = viewport?.height ?? viewport?.clientHeight;
  if (!rect || ![rect.x, rect.y, rect.width, rect.height, width, height].every(Number.isFinite) ||
      rect.width <= 0 || rect.height <= 0 || width <= 0 || height <= 0) {
    throw captureError('capture_invalid', 'Expected a positive crop and visible viewport');
  }
  const x = Math.max(0, rect.x);
  const y = Math.max(0, rect.y);
  const right = Math.min(width, rect.x + rect.width);
  const bottom = Math.min(height, rect.y + rect.height);
  if (right <= x || bottom <= y) throw captureError('capture_not_visible', 'The selected region is outside the viewport');
  return { x, y, width: right - x, height: bottom - y };
}

function validViewportOptions({ width, height, reset } = {}) {
  if (reset === true) return width === undefined && height === undefined;
  return reset === undefined && Number.isInteger(width) && width >= MIN_VIEWPORT_SIDE && width <= MAX_VIEWPORT_WIDTH &&
    Number.isInteger(height) && height >= MIN_VIEWPORT_SIDE && height <= MAX_VIEWPORT_HEIGHT;
}

function boundedDocument(rect) {
  if (!rect || ![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) || rect.width <= 0 || rect.height <= 0) {
    throw captureError('capture_invalid', 'The page has no available document bounds');
  }
  if (rect.width > MAX_DOCUMENT_SIDE || rect.height > MAX_DOCUMENT_SIDE || rect.width * rect.height > MAX_DOCUMENT_PIXELS) {
    throw captureError('capture_limit', 'The document is too large for a full-page screenshot. Capture a viewport or a crop.');
  }
  return rect;
}

function jpegDimensions(buffer) {
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return null;
  const isFrame = marker => marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker);
  let offset = 2;
  while (offset + 3 < buffer.length && buffer[offset] === 0xff) {
    while (buffer[offset] === 0xff) offset++;
    const marker = buffer[offset++];
    if (marker === 0xda || marker === 0xd9 || offset + 2 > buffer.length) return null;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    const length = buffer.readUInt16BE(offset);
    if (length < 2 || offset + length > buffer.length) return null;
    if (isFrame(marker) && length >= 7) {
      const height = buffer.readUInt16BE(offset + 3);
      const width = buffer.readUInt16BE(offset + 5);
      return width > 0 && height > 0 ? { width, height } : null;
    }
    offset += length;
  }
  return null;
}

async function beforeDeadline(run, deadline) {
  const remaining = Math.ceil(deadline - performance.now());
  const timeoutError = () => captureError('capture_timeout', 'No rendered crop was available in time');
  if (remaining <= 0) throw timeoutError();
  let timer;
  try {
    return await Promise.race([run(), new Promise((_, reject) => {
      timer = setTimeout(() => reject(timeoutError()), remaining);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

async function copyParkedRegion(contents, rect, viewport, deadline) {
  if ((viewport.scale ?? 1) !== 1 || (viewport.offsetX ?? 0) !== 0 || (viewport.offsetY ?? 0) !== 0) return null;
  const zoom = contents.getZoomFactor?.() ?? viewport.zoom ?? 1;
  if (!Number.isFinite(zoom) || zoom <= 0) return null;

  // capturePage accepts viewport-local DIPs and returns a physical-pixel bitmap.
  const left = rect.x * zoom, top = rect.y * zoom;
  const right = (rect.x + rect.width) * zoom, bottom = (rect.y + rect.height) * zoom;
  const x = Math.floor(left), y = Math.floor(top);
  const dip = { x, y, width: Math.ceil(right) - x, height: Math.ceil(bottom) - y };
  const image = await beforeDeadline(() => contents.capturePage(dip, { stayHidden: true }),
    Math.min(deadline, performance.now() + PARKED_COPY_TIMEOUT_MS));
  if (!image || image.isEmpty()) return null;

  const { width, height } = image.getSize();
  const px = Math.round((left - x) * width / dip.width), py = Math.round((top - y) * height / dip.height);
  const w = Math.round((right - x) * width / dip.width) - px;
  const h = Math.round((bottom - y) * height / dip.height) - py;
  if (w <= 0 || h <= 0) return null;
  return (w === width && h === height) ? image : image.crop({ x: px, y: py, width: w, height: h });
}

async function captureRegion({ engine, options = {} }) {
  const { ref, rect: requested, revision, fullPage } = options;
  if (typeof revision !== 'string' || !revision || revision.length > 128 ||
      (fullPage !== undefined && typeof fullPage !== 'boolean') ||
      (fullPage && (ref !== undefined || requested !== undefined)) ||
      (ref !== undefined && requested !== undefined) ||
      (ref !== undefined && (typeof ref !== 'string' || !ref || ref.length > 128))) {
    throw captureError('capture_invalid', 'Provide the current revision and at most one of fullPage, ref or rect');
  }
  if (requested && ![requested.x, requested.y, requested.width, requested.height].every(Number.isFinite)) {
    throw captureError('capture_invalid', 'Crop coordinates must be finite numbers');
  }
  if (requested !== undefined && (!requested || requested.width <= 0 || requested.height <= 0)) {
    throw captureError('capture_invalid', 'Crop width and height must be positive');
  }
  let quality = bounded(options.quality, 60, 35, 85, 'quality');
  const maxWidth = bounded(options.maxWidth, DEFAULT_IMAGE_SIDE, 16, MAX_IMAGE_SIDE, 'maxWidth');
  const maxHeight = bounded(options.maxHeight, fullPage ? 2048 : DEFAULT_IMAGE_SIDE, 16,
    fullPage ? MAX_LONG_IMAGE_HEIGHT : MAX_IMAGE_SIDE, 'maxHeight');
  const maxBytes = bounded(options.maxBytes, DEFAULT_IMAGE_BYTES, 4096, MAX_IMAGE_BYTES, 'maxBytes');

  const resolved = await engine.resolveCaptureRegion(options);
  if (resolved?.revision !== revision) throw captureError('stale_ref', 'Read the latest snapshot before capturing');
  const { viewport, scroll, verify } = resolved;
  const rect = fullPage ? boundedDocument(resolved.rect) : clipToViewport(resolved.rect, viewport);
  const scrollX = fullPage ? 0 : scroll?.x ?? viewport.pageX ?? 0;
  const scrollY = fullPage ? 0 : scroll?.y ?? viewport.pageY ?? 0;
  const x = scrollX + rect.x;
  const y = scrollY + rect.y;
  if (![x, y].every(Number.isFinite)) throw captureError('capture_invalid', 'Invalid viewport position');

  const send = resolved.send ?? ((method, params) => engine.command(method, params));
  const dpr = Number.isFinite(resolved.dpr) && resolved.dpr >= 1 ? resolved.dpr : 1;
  let scale = Math.min(1, maxWidth / (dpr * rect.width), maxHeight / (dpr * rect.height));
  const deadline = performance.now() + (fullPage ? 8000 : SCREENSHOT_TIMEOUT_MS);
  let tryParked = !fullPage && !options.annotate && !options.preferCDP && engine.presented === false && typeof engine.contents?.capturePage === 'function';
  let image;
  let somMarks;
  let somInjected = false;
  const annotate = options.annotate === true && !fullPage;

  if (annotate) {
    const buildSomScanExpr = (cropObj, startMark, maxMarks, drawBadges) => `((crop, startMark, maxMarks, drawBadges) => {
      if (drawBadges) document.getElementById('__tm_som_overlay__')?.remove();
      const semanticSel = 'button,a[href],input:not([type="hidden"]),select,textarea,[role="button"],[role="link"],[role="textbox"],[role="checkbox"],[role="switch"],[role="radio"],[role="tab"],[role="menuitem"],[role="option"],[role="combobox"],[role="listbox"]';

      function deepElementFromPoint(x, y) {
        let el = document.elementFromPoint(x, y);
        for (let depth = 0; el && el.shadowRoot && depth < 12; depth++) {
          const inner = el.shadowRoot.elementFromPoint(x, y);
          if (!inner || inner === el) break;
          el = inner;
        }
        return el;
      }

      function hitBelongsTo(hit, target) {
        for (let node = hit, depth = 0; node && depth < 64; depth++) {
          if (node === target) return true;
          node = node.assignedSlot || node.parentNode || (node.nodeType === 11 ? node.host : null);
        }
        return false;
      }

      // Reuse observe's icon-button semantic naming logic (#v132-8).
      function inferIconLabel(el) {
        const clean = v => String(v || '').replace(/\\s+/gu, ' ').trim().slice(0, 60);
        const labelledBy = clean(el.getAttribute('aria-labelledby'));
        if (labelledBy) {
          const root = el.getRootNode?.() || document;
          const parts = labelledBy.split(/\\s+/u).map(id => (root.getElementById?.(id) || document.getElementById(id))?.textContent || '').filter(Boolean);
          if (parts.length) return clean(parts.join(' '));
        }
        const attrLabel = clean(
          el.getAttribute('title') ||
          el.getAttribute('data-tooltip') ||
          el.getAttribute('data-original-title') ||
          el.getAttribute('data-title') ||
          el.getAttribute('aria-description') ||
          el.querySelector?.('[title]')?.getAttribute('title') ||
          el.querySelector?.('svg title')?.textContent ||
          el.querySelector?.('img[alt]')?.getAttribute('alt') ||
          ''
        );
        if (attrLabel) return attrLabel;
        const hints = [
          el.getAttribute('data-testid'),
          el.getAttribute('name'),
          el.id,
          typeof el.className === 'string' ? el.className : '',
          el.querySelector?.('i,svg,span')?.getAttribute?.('class') || '',
          el.getAttribute('href') || '',
        ].filter(Boolean).join(' ').toLowerCase();
        if (!hints) return '';
        const rules = [
          [/\\b(?:save|check|checkmark|tick|confirm|apply|ok|submit)\\b|fa-check|icon-check|icon-save/, 'Save'],
          [/\\b(?:delete|trash|remove|bin|discard|destroy)\\b|fa-trash|icon-trash|icon-delete/, 'Delete'],
          [/\\b(?:edit|pencil|pen|modify|rename)\\b|fa-edit|fa-pencil|icon-edit/, 'Edit'],
          [/\\b(?:close|dismiss|cancel|times)\\b|fa-times|fa-close|icon-close/, 'Close'],
          [/\\b(?:add|plus|create|new)\\b|fa-plus|icon-plus|icon-add/, 'Add'],
          [/\\b(?:copy|clipboard|duplicate)\\b|fa-copy|icon-copy/, 'Copy'],
          [/\\b(?:settings?|gear|cog|config)\\b|fa-cog|fa-gear/, 'Settings'],
          [/\\b(?:more|ellipsis|kebab|dots|overflow|menu)\\b|fa-ellipsis/, 'More'],
          [/\\b(?:download|export)\\b|fa-download/, 'Download'],
          [/\\b(?:refresh|reload|sync)\\b|fa-refresh|fa-sync/, 'Refresh'],
          [/\\b(?:search|magnify)\\b|fa-search/, 'Search'],
        ];
        for (const [re, label] of rules) {
          if (re.test(hints)) return label;
        }
        const testId = clean(el.getAttribute('data-testid'));
        if (testId && testId.length <= 40 && /[a-z]/i.test(testId)) {
          return testId.replace(/[-_]+/g, ' ').trim();
        }
        return '';
      }

      const vw = window.innerWidth, vh = window.innerHeight;
      const cLeft = Math.max(0, crop.left), cTop = Math.max(0, crop.top);
      const cRight = Math.min(vw, crop.right), cBottom = Math.min(vh, crop.bottom);
      const TRIGGER_HINT_RE = /(?:trigger|dropdown|select|picker|toggle|tab|menu|option|btn|button|action|item|chip|pill|edit|save|delete|combo)/i;
      const POINTER_TAGS = new Set(['DIV', 'SPAN', 'LI', 'LABEL', 'P', 'DT', 'DD', 'SUMMARY']);

      function collectNodes(root, inPortal = false, out = { portal: [], main: [] }, depth = 0) {
        if (!root || depth > 12 || (out.portal.length + out.main.length) > 1500) return out;
        const all = root.querySelectorAll ? root.querySelectorAll('*') : [];
        for (const el of all) {
          if ((out.portal.length + out.main.length) > 1500) break;
          if (el.id === '__tm_som_overlay__') continue;
          const elRole = (el.getAttribute?.('role') || '').toLowerCase();
          const nextPortal = inPortal || elRole === 'dialog' || elRole === 'alertdialog' || elRole === 'menu' || elRole === 'listbox' || (el.tagName === 'DIALOG' && el.hasAttribute('open'));
          const isSemantic = el.matches && el.matches(semanticSel);
          let isHeuristic = false;
          if (!isSemantic && el.querySelector && !el.querySelector(semanticSel)) {
            const rCheck = el.getBoundingClientRect();
            if (rCheck.width >= 4 && rCheck.height >= 4 && rCheck.right > cLeft && rCheck.left < cRight && rCheck.bottom > cTop && rCheck.top < cBottom) {
              const txt = (el.innerText || el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
              if (el.hasAttribute && el.hasAttribute('tabindex')) {
                const ti = Number.parseInt(el.getAttribute('tabindex'), 10);
                if (Number.isInteger(ti) && ti >= 0 && txt && getComputedStyle(el).cursor === 'pointer') {
                  isHeuristic = true;
                }
              } else if (POINTER_TAGS.has(el.tagName) && txt.length >= 1 && txt.length <= 80 &&
                         rCheck.width >= 16 && rCheck.width <= 480 && rCheck.height >= 16 && rCheck.height <= 96) {
                // Capture unmarked pointer-cursor dropdown triggers / fake buttons (e.g. Namecheap div+ul/li, #v132-7).
                const st = getComputedStyle(el);
                if (st.cursor === 'pointer') {
                  const hasDupChild = Array.from(el.children || []).some(ch => {
                    const cr = ch.getBoundingClientRect();
                    return cr.width >= 16 && getComputedStyle(ch).cursor === 'pointer' &&
                      (ch.innerText || '').replace(/\\s+/g, ' ').trim() === txt;
                  });
                  if (!hasDupChild) {
                    const idCls = (el.id || '') + ' ' + (typeof el.className === 'string' ? el.className : '');
                    const parent = el.parentElement;
                    const hasAdjacentList = Boolean(
                      (el.nextElementSibling && /^(UL|OL)$/.test(el.nextElementSibling.tagName)) ||
                      (parent && parent.querySelector(':scope > ul, :scope > ol, :scope > [class*="menu"], :scope > [class*="dropdown"]'))
                    );
                    if (el.tagName === 'LI' || el.hasAttribute('onclick') || typeof el.onclick === 'function' ||
                        TRIGGER_HINT_RE.test(idCls) || hasAdjacentList) {
                      isHeuristic = true;
                    }
                  }
                }
              }
            }
          }
          if (isSemantic || isHeuristic) {
            const r = el.getBoundingClientRect();
            if (r.width >= 4 && r.height >= 4 && r.right > cLeft && r.left < cRight && r.bottom > cTop && r.top < cBottom) {
              (nextPortal ? out.portal : out.main).push(el);
            }
          }
          if (el.shadowRoot) collectNodes(el.shadowRoot, nextPortal, out, depth + 1);
        }
        return out;
      }

      const collected = collectNodes(document);
      const nodes = [...collected.portal, ...collected.main];
      let host = null;
      if (drawBadges) {
        host = document.createElement('div');
        host.id = '__tm_som_overlay__';
        host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;overflow:hidden;';
      }
      const marks = [];
      for (const el of nodes) {
        if (marks.length >= maxMarks) break;
        const r = el.getBoundingClientRect();
        if (r.width < 4 || r.height < 4) continue;
        const ix1 = Math.max(r.left, cLeft);
        const iy1 = Math.max(r.top, cTop);
        const ix2 = Math.min(r.right, cRight);
        const iy2 = Math.min(r.bottom, cBottom);
        if (ix2 - ix1 < 2 || iy2 - iy1 < 2) continue;
        const st = getComputedStyle(el);
        if (st.visibility === 'hidden' || st.display === 'none' || Number(st.opacity) === 0 || st.pointerEvents === 'none') continue;
        // Filter occluded background controls behind modals/backdrops via Shadow-piercing hit test (#B10).
        const samplePoints = [
          [(ix1 + ix2) / 2, (iy1 + iy2) / 2],
          [ix1 + (ix2 - ix1) * 0.25, (iy1 + iy2) / 2],
          [ix1 + (ix2 - ix1) * 0.75, (iy1 + iy2) / 2],
        ];
        const visibleHit = samplePoints.find(([px, py]) => {
          const hit = deepElementFromPoint(px, py);
          return hit && (hitBelongsTo(hit, el) || hitBelongsTo(el, hit));
        });
        if (!visibleHit) continue;
        const mark = startMark + marks.length;
        if (host) {
          const badge = document.createElement('div');
          badge.textContent = String(mark);
          badge.style.cssText = 'position:fixed;left:' + Math.max(0, Math.round(ix1)) + 'px;top:' + Math.max(0, Math.round(iy1)) +
            'px;background:#dc2626;color:#fff;font:700 11px/1 monospace;padding:2px 4px;border-radius:3px;box-shadow:0 1px 2px rgba(0,0,0,.45);';
          host.appendChild(badge);
        }
        const rawName = (el.getAttribute('aria-label') || el.innerText || el.getAttribute('placeholder') || el.getAttribute('name') || '').replace(/\\s+/g, ' ').trim().slice(0, 60);
        const name = rawName || inferIconLabel(el);
        const role = el.getAttribute('role') || (el.matches && el.matches(semanticSel) ? el.tagName.toLowerCase() : (el.tagName === 'LI' ? 'menuitem' : 'button'));
        marks.push({
          mark, role, name,
          rect: { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) },
          visibleRect: { x: ix1, y: iy1, width: ix2 - ix1, height: iy2 - iy1 },
        });
      }
      if (host) document.documentElement.appendChild(host);
      return marks;
    })(${JSON.stringify(cropObj)}, ${startMark}, ${maxMarks}, ${drawBadges ? 'true' : 'false'})`;

    try {
      const mainCrop = { left: rect.x, top: rect.y, right: rect.x + rect.width, bottom: rect.y + rect.height };
      const res = await send('Runtime.evaluate', { expression: buildSomScanExpr(mainCrop, 1, 40, true), returnByValue: true });
      somMarks = Array.isArray(res?.result?.value) ? res.result.value : [];
      somInjected = true;

      // Also scan visible penetrated child frames / OOPIFs and draw their badges in the top overlay (#v132-4).
      const childFrames = Array.isArray(resolved.childFrames) ? resolved.childFrames : [];
      const extraBadges = [];
      for (const cf of childFrames) {
        if (somMarks.length >= 40) break;
        const visLeft = Math.max(rect.x, cf.clipLeft);
        const visTop = Math.max(rect.y, cf.clipTop);
        const visRight = Math.min(rect.x + rect.width, cf.clipRight);
        const visBottom = Math.min(rect.y + rect.height, cf.clipBottom);
        if (visRight - visLeft < 4 || visBottom - visTop < 4) continue;
        const childCrop = {
          left: Math.max(0, visLeft - cf.offsetX),
          top: Math.max(0, visTop - cf.offsetY),
          right: visRight - cf.offsetX,
          bottom: visBottom - cf.offsetY,
        };
        const expr = buildSomScanExpr(childCrop, somMarks.length + 1, 40 - somMarks.length, false);
        let childRes = null;
        if (cf.sessionId) {
          childRes = await engine.command('Runtime.evaluate', { expression: expr, returnByValue: true }, cf.sessionId).catch(() => null);
        } else if (typeof engine.command === 'function') {
          const ctx = await engine.command('Page.createIsolatedWorld', {
            frameId: cf.frameId,
            worldName: 'TaskMaster.som',
            grantUniveralAccess: false,
          }).catch(() => null);
          if (ctx?.executionContextId) {
            childRes = await engine.command('Runtime.evaluate', {
              contextId: ctx.executionContextId,
              expression: expr,
              returnByValue: true,
            }).catch(() => null);
          }
        }
        const childMarks = Array.isArray(childRes?.result?.value) ? childRes.result.value : [];
        for (const cm of childMarks) {
          if (somMarks.length >= 40) break;
          const absRect = {
            x: Math.round(cm.rect.x + cf.offsetX),
            y: Math.round(cm.rect.y + cf.offsetY),
            width: cm.rect.width,
            height: cm.rect.height,
          };
          const vLeft = Math.max(visLeft, cm.visibleRect.x + cf.offsetX);
          const vTop = Math.max(visTop, cm.visibleRect.y + cf.offsetY);
          const vRight = Math.min(visRight, cm.visibleRect.x + cm.visibleRect.width + cf.offsetX);
          const vBottom = Math.min(visBottom, cm.visibleRect.y + cm.visibleRect.height + cf.offsetY);
          if (vRight - vLeft < 2 || vBottom - vTop < 2) continue;
          const markNum = somMarks.length + 1;
          somMarks.push({
            mark: markNum,
            role: cm.role,
            name: cm.name,
            frameId: cf.frameId,
            rect: absRect,
            visibleRect: { x: vLeft, y: vTop, width: vRight - vLeft, height: vBottom - vTop },
          });
          extraBadges.push({ mark: markNum, x: Math.max(0, Math.round(vLeft)), y: Math.max(0, Math.round(vTop)) });
        }
      }
      if (extraBadges.length) {
        await send('Runtime.evaluate', {
          expression: `((badges) => {
            let host = document.getElementById('__tm_som_overlay__');
            if (!host) {
              host = document.createElement('div');
              host.id = '__tm_som_overlay__';
              host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;overflow:hidden;';
              document.documentElement.appendChild(host);
            }
            for (const b of badges) {
              const d = document.createElement('div');
              d.textContent = String(b.mark);
              d.style.cssText = 'position:fixed;left:' + b.x + 'px;top:' + b.y +
                'px;background:#dc2626;color:#fff;font:700 11px/1 monospace;padding:2px 4px;border-radius:3px;box-shadow:0 1px 2px rgba(0,0,0,.45);';
              host.appendChild(d);
            }
          })(${JSON.stringify(extraBadges)})`,
          returnByValue: true,
        }).catch(() => {});
      }
    } catch {}
  }

  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (!annotate) await verify?.();
      if (tryParked) {
        tryParked = false;
        image = await copyParkedRegion(engine.contents, rect, viewport, deadline).catch(() => null);
        if (image && !image.isEmpty()) {
          const { width, height } = image.getSize();
          scale = Math.min(1, maxWidth / width, maxHeight / height);
        } else {
          image = null;
          await verify?.();
        }
      }
      let data;
      if (image) {
        const { width, height } = image.getSize();
        const raster = scale < 1 ? image.resize({
          width: Math.max(1, Math.floor(width * scale)), height: Math.max(1, Math.floor(height * scale)),
        }) : image;
        data = raster.toJPEG(quality).toString('base64');
      } else {
        try {
          ({ data } = await beforeDeadline(() => send('Page.captureScreenshot', {
            format: 'jpeg', quality, fromSurface: true, captureBeyondViewport: Boolean(fullPage), optimizeForSpeed: true,
            clip: { x, y, width: rect.width, height: rect.height, scale },
          }), deadline));
        } catch (shotErr) {
          if (typeof engine.contents?.bringToFront !== 'function') throw shotErr;
          // Legacy Chromium (<115) fallback: activate surface & omit optimizeForSpeed if needed (#35).
          await engine.contents.bringToFront().catch(() => {});
          ({ data } = await beforeDeadline(() => send('Page.captureScreenshot', {
            format: 'jpeg', quality, fromSurface: true, captureBeyondViewport: Boolean(fullPage),
            clip: { x, y, width: rect.width, height: rect.height, scale },
          }), Math.max(deadline, performance.now() + 2500)));
        }
      }
      if (!annotate) await verify?.();
      if (typeof data !== 'string' || data.length > 8 * 1024 * 1024) {
        throw captureError('capture_limit', 'Chromium produced an invalid or excessively large crop');
      }
      const buffer = Buffer.from(data, 'base64');
      const dimensions = jpegDimensions(buffer);
      if (!dimensions) throw captureError('capture_failed', 'Chromium did not return a JPEG crop');
      const { width, height } = dimensions;
      const bytes = buffer.length;
      if (width <= maxWidth && height <= maxHeight && bytes <= maxBytes) {
        if (somInjected) {
          somInjected = false;
          await send('Runtime.evaluate', { expression: "document.getElementById('__tm_som_overlay__')?.remove(); void 0;" }).catch(() => {});
        }
        const captureId = fullPage ? undefined : engine.rememberVisualCapture?.({ revision, rect, width, height, verify });
        const sx = width / Math.max(1, rect.width);
        const sy = height / Math.max(1, rect.height);
        const marks = somMarks?.reduce((acc, m) => {
          const ix1 = Math.max(m.rect.x, rect.x);
          const iy1 = Math.max(m.rect.y, rect.y);
          const ix2 = Math.min(m.rect.x + m.rect.width, rect.x + rect.width);
          const iy2 = Math.min(m.rect.y + m.rect.height, rect.y + rect.height);
          if (ix2 <= ix1 || iy2 <= iy1) return acc;
          const vis = m.visibleRect || { x: ix1, y: iy1, width: ix2 - ix1, height: iy2 - iy1 };
          const { visibleRect: _v, ...rest } = m;
          acc.push({
            ...rest,
            point: {
              x: Math.max(0, Math.min(width - 1, Math.round((vis.x - rect.x + vis.width / 2) * sx))),
              y: Math.max(0, Math.min(height - 1, Math.round((vis.y - rect.y + vis.height / 2) * sy))),
            },
          });
          return acc;
        }, []);
        return {
          type: 'image', mimeType: 'image/jpeg', data, width, height, bytes, revision, rect,
          ...(captureId && { captureId }),
          ...(ref && { ref }),
          ...(fullPage && { fullPage: true }),
          ...(marks && { annotated: true, marks }),
        };
      }
      const ratio = Math.min(maxWidth / width, maxHeight / height, Math.sqrt(maxBytes / bytes));
      scale *= 0.9 * ratio;
      quality = Math.max(35, quality - 8);
    }
    throw captureError('capture_limit', 'The region could not fit the image limits. Use a smaller crop.');
  } finally {
    if (somInjected) {
      somInjected = false;
      await send('Runtime.evaluate', { expression: "document.getElementById('__tm_som_overlay__')?.remove(); void 0;" }).catch(() => {});
    }
  }
}

module.exports = { MAX_IMAGE_BYTES, MAX_IMAGE_SIDE, MAX_LONG_IMAGE_HEIGHT, MIN_VIEWPORT_SIDE, MAX_VIEWPORT_WIDTH,
  MAX_VIEWPORT_HEIGHT, validViewportOptions, captureRegion, jpegDimensions };
