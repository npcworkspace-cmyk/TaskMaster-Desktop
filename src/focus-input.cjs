'use strict';

const { open } = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const { validUploadPaths } = require('./file-upload.cjs');

const MAX_IMAGE_INPUT = 4 * 1024 * 1024;
const MAX_FOCUS_TEXT = 20000;
const MAX_PASTE_CONTENT = 100_000;
const currentFocusActions = ['type', 'pasteImage'];
const optionalFocusActions = ['pasteContent', 'press'];

function validFocusInput({ type, focusId, text, content, format, key, imagePath, ref, match, frameId }) {
  const validId = typeof focusId === 'string' && /^[a-f\d-]{36}$/i.test(focusId) &&
    ref === undefined && match === undefined && frameId === undefined;
  if (!validId) return false;
  if (type === 'type') {
    return typeof text === 'string' && text.length > 0 && text.length <= MAX_FOCUS_TEXT && imagePath === undefined;
  }
  if (type === 'pasteImage') {
    return text === undefined && validUploadPaths([imagePath]);
  }
  if (type === 'pasteContent') {
    const raw = typeof content === 'string' ? content : (typeof text === 'string' ? text : '');
    return raw.length > 0 && raw.length <= MAX_PASTE_CONTENT && imagePath === undefined &&
      (format === undefined || ['text', 'html', 'tsv'].includes(format));
  }
  if (type === 'press') {
    return typeof key === 'string' && key.length > 0 && imagePath === undefined;
  }
  return false;
}

function activeNode() {
  let active = document.activeElement;
  while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
  return active;
}

function editorState(checkText) {
  if (!this.isConnected || this.getRootNode().activeElement !== this ||
      this.matches(':disabled,[readonly],[aria-disabled="true"],[aria-readonly="true"]') || this.closest('[inert]')) return null;
  if (this.matches('input[type=password]')) {
    return checkText
      ? { protected: true, length: this.value.length, start: this.selectionStart, end: this.selectionEnd }
      : { protected: true };
  }
  if (this.editContext) {
    return checkText ? { value: this.editContext.text.slice(0, 80000),
      start: this.editContext.selectionStart, end: this.editContext.selectionEnd } : {};
  }
  if (this.matches('textarea,input:not([type]),input:is([type=text],[type=search],[type=url],[type=tel],[type=email],[type=number])')) {
    return checkText ? { value: this.value.slice(0, 80000), start: this.selectionStart, end: this.selectionEnd } : {};
  }
  if (!this.isContentEditable) return null;
  if (!checkText) return {};
  const value = this.textContent.slice(0, 80000);
  const selection = this.getRootNode().getSelection?.() || this.ownerDocument.getSelection();
  if (!selection?.rangeCount || !this.contains(selection.anchorNode) || !this.contains(selection.focusNode)) return { value };
  const current = selection.getRangeAt(0);
  const prefix = this.ownerDocument.createRange();
  prefix.selectNodeContents(this);
  prefix.setEnd(current.startContainer, current.startOffset);
  const start = prefix.toString().length;
  return { value, start, end: start + current.toString().length };
}

function selectedImage(name, mime, encoded) {
  const bytes = Uint8Array.from(atob(encoded), character => character.charCodeAt(0));
  const transfer = new DataTransfer();
  transfer.items.add(new File([bytes], name, { type: mime }));
  this.dispatchEvent(new ClipboardEvent('paste', {
    clipboardData: transfer, bubbles: true, composed: true, cancelable: true
  }));
}

function detectedMime(bytes) {
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg';
  if (['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6))) return 'image/gif';
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
}

async function imageFile(filename) {
  if (!validUploadPaths([filename])) throw Object.assign(Error('Use one absolute local image path.'), { code: 'invalid_image' });
  let file;
  try {
    file = await open(filename, constants.O_RDONLY | (constants.O_NONBLOCK || 0));
    const stat = await file.stat();
    if (!stat.isFile() || !stat.size || stat.size > MAX_IMAGE_INPUT) throw Error();
    const bytes = Buffer.alloc(stat.size);
    const read = await file.read(bytes, 0, bytes.length, 0);
    const mime = read.bytesRead === bytes.length && detectedMime(bytes);
    if (!mime) throw Error();
    return { name: path.basename(filename), mime, encoded: bytes.toString('base64') };
  } catch {
    throw Object.assign(Error('Choose a readable PNG, JPEG, GIF or WebP file up to 4 MiB.'), { code: 'invalid_image' });
  } finally { await file?.close(); }
}

module.exports = { MAX_FOCUS_TEXT, MAX_IMAGE_INPUT, activeNode, currentFocusActions, optionalFocusActions, editorState, imageFile, selectedImage, validFocusInput };
