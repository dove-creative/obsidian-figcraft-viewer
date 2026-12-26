'use strict';

const { execFile } = require('child_process');
const { createHash } = require('crypto');
const { existsSync, promises: fs } = require('fs');
const os = require('os');
const path = require('path');
const { Component, FileView, Notice, Plugin, PluginSettingTab, Setting, debounce, setIcon } = require('obsidian');

const EXT = 'figcraft';
const VIEW_TYPE = 'figcraft-view';
const TIERS = [1, 2, 4];
const BASE_SCALES = [1, 0.5, 0.25, 0.1]; // below 1 only for designs over the limits
const MAX_SIDE = 16384; // figcraft-cli shrinks larger pages and refuses larger layers
const MAX_PIXELS = 64e6; // about 256 MB once decoded
const CLI_TIMEOUT = 90_000;
const CACHE_DAYS = 7;
const NO_CLI = "Showing the preview saved in the file, because figcraft-cli wasn't found. Set its path in the plugin settings.";
const DEFAULT_SETTINGS = { wheelZoom: true, cliPath: '' };

// ---------------------------------------------------------------------------
// Pure helpers

/** `#id=3&rect=10,20,300,200`, `#Frame name` or nothing → { id, name, rect }. */
function parseSubpath(subpath) {
  let rest = (subpath || '').replace(/^#/, '');
  let rect = null;
  rest = rest.replace(/(?:^|&)rect=(-?[\d.]+),(-?[\d.]+),([\d.]+),([\d.]+)$/, (_, x, y, w, h) => {
    rect = { x: +x, y: +y, w: +w, h: +h };
    return '';
  });
  if (rect && !(rect.w > 0 && rect.h > 0)) rect = null;
  const id = /^id=(\d+)$/.exec(rest);
  return { id: id ? +id[1] : null, name: id ? null : rest.trim() || null, rect };
}

function formatSubpath(id, rect) {
  const area = rect ? `&rect=${[rect.x, rect.y, rect.w, rect.h].map(Math.round).join(',')}` : '';
  return `#id=${id}${area}`;
}

/** What to draw: a whole page, or one layer. Throws when an id or name can't be a layer. */
function resolveTarget(info, sel) {
  const pages = info.pages || [];
  const frames = pages.flatMap((p) => p.frames || []);
  const page = (p) => ({ kind: 'page', id: p.id, name: p.name });
  const node = (n) => ({ kind: 'node', id: n.id, name: n.name });
  if (sel.id !== null) {
    const p = pages.find((x) => x.id === sel.id);
    if (p) return page(p);
    return node(frames.find((x) => x.id === sel.id) || { id: sel.id, name: null });
  }
  if (sel.name !== null) {
    const f = frames.find((x) => x.name === sel.name);
    if (f) return node(f);
    const p = pages.find((x) => x.name === sel.name);
    return p ? page(p) : { kind: 'node', id: null, name: sel.name };
  }
  const first = pages.find((p) => p.topLevel > 0) || pages[0];
  if (!first) throw new Error('This file has no pages.');
  // A lone frame keeps its own origin, so saved areas survive edits outside it.
  return first.topLevel === 1 && first.frames.length === 1 ? node(first.frames[0]) : page(first);
}

/** The smallest render scale that looks sharp at `wanted`, or the largest within the size limits. */
function pickTier(wanted, size) {
  const allowed = TIERS.filter((t) => Math.max(size.w, size.h) * t < MAX_SIDE && size.w * size.h * t * t <= MAX_PIXELS);
  return allowed.find((t) => t >= wanted - 0.05) || allowed[allowed.length - 1] || 0;
}

function pngSize(bytes) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.byteLength < 24 || v.getUint32(0) !== 0x89504e47) throw new Error('The render is not a PNG.');
  return { w: v.getUint32(16), h: v.getUint32(20) };
}

/** One entry of a zip, read through `read(offset, length)` so large files aren't loaded whole. */
async function readZipEntry(read, size, name) {
  const view = (b) => new DataView(b.buffer, b.byteOffset, b.byteLength);
  const tailLen = Math.min(size, 65557);
  const tail = await read(size - tailLen, tailLen);
  const tv = view(tail);
  let end = tailLen - 22;
  while (end >= 0 && tv.getUint32(end, true) !== 0x06054b50) end--;
  if (end < 0) return null;
  const dirLen = tv.getUint32(end + 12, true);
  const dir = await read(tv.getUint32(end + 16, true), dirLen);
  const dv = view(dir);
  for (let p = 0; p + 46 <= dirLen && dv.getUint32(p, true) === 0x02014b50; ) {
    const nameLen = dv.getUint16(p + 28, true);
    if (new TextDecoder().decode(dir.subarray(p + 46, p + 46 + nameLen)) === name) {
      let packed = dv.getUint32(p + 20, true);
      let at = dv.getUint32(p + 42, true);
      // Zip64: FigCraft streams some entries, whose real sizes are in an extra field.
      const extraEnd = p + 46 + nameLen + dv.getUint16(p + 30, true);
      for (let x = p + 46 + nameLen; x + 4 <= extraEnd; x += 4 + dv.getUint16(x + 2, true)) {
        if (dv.getUint16(x, true) !== 1) continue;
        let q = x + 4;
        const next = () => Number(dv.getBigUint64((q += 8) - 8, true));
        if (dv.getUint32(p + 24, true) === 0xffffffff) next();
        if (packed === 0xffffffff) packed = next();
        if (at === 0xffffffff) at = next();
      }
      const local = view(await read(at, 30));
      const data = await read(at + 30 + local.getUint16(26, true) + local.getUint16(28, true), packed);
      if (dv.getUint16(p + 10, true) === 0) return data;
      const out = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
      return new Uint8Array(await new Response(out).arrayBuffer());
    }
    p += 46 + nameLen + dv.getUint16(p + 30, true) + dv.getUint16(p + 32, true);
  }
  return null;
}

// ---------------------------------------------------------------------------
// Rendering through figcraft-cli

class Renderer {
  constructor(plugin) {
    this.plugin = plugin;
    this.app = plugin.app;
    this.running = 0;
    this.waiting = [];
    this.pending = new Map();
    this.infos = new Map();
    this.crops = new Map();
  }

  get available() {
    return !!this.cliPath();
  }

  cliPath() {
    const set = this.plugin.settings.cliPath.trim();
    if (set) return existsSync(set) ? set : null;
    const exe = process.platform === 'win32' ? 'figcraft-cli.exe' : 'figcraft-cli';
    const env = process.env;
    const dirs = [
      env.ProgramFiles && path.join(env.ProgramFiles, 'ArtCraft', 'FigCraft'),
      env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs', 'ArtCraft', 'FigCraft'),
      ...(env.PATH || '').split(path.delimiter),
    ];
    return dirs.filter(Boolean).map((d) => path.join(d, exe)).find((p) => existsSync(p)) || null;
  }

  cacheDir() {
    return path.join(os.tmpdir(), 'obsidian-figcraft-viewer');
  }

  async pruneCache() {
    const dir = this.cacheDir();
    const limit = Date.now() - CACHE_DAYS * 86_400_000;
    for (const name of await fs.readdir(dir).catch(() => [])) {
      if (!/^[0-9a-f]{40}.*\.png$/.test(name)) continue;
      const file = path.join(dir, name);
      const stat = await fs.stat(file).catch(() => null);
      if (stat && stat.mtimeMs < limit) await fs.unlink(file).catch(() => {});
    }
  }

  /** Runs the CLI, two at a time so a note full of embeds stays responsive. */
  async run(args) {
    if (this.running >= 2) await new Promise((go) => this.waiting.push(go));
    else this.running++;
    try {
      return await new Promise((resolve, reject) => {
        const options = { windowsHide: true, timeout: CLI_TIMEOUT, maxBuffer: 64 * 1024 * 1024 };
        execFile(this.cliPath(), args, options, (err, stdout, stderr) => {
          if (!err) resolve(stdout);
          else if (err.killed) reject(new Error('Rendering took too long.'));
          else reject(new Error((stderr || err.message).trim().split('\n').pop().replace(/^error: /, '')));
        });
      });
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.running--;
    }
  }

  once(key, work) {
    if (!this.pending.has(key)) this.pending.set(key, work().finally(() => this.pending.delete(key)));
    return this.pending.get(key);
  }

  fullPath(file) {
    return this.app.vault.adapter.getFullPath(file.path);
  }

  key(file, ...parts) {
    const id = [this.fullPath(file), file.stat.mtime, file.stat.size, ...parts].join('\n');
    return createHash('sha1').update(id).digest('hex');
  }

  info(file) {
    const key = this.key(file, 'info');
    return this.once(key, async () => {
      const hit = this.infos.get(file.path);
      if (hit && hit.key === key) return hit.info;
      const info = JSON.parse(await this.run(['info', this.fullPath(file), '--json']));
      this.infos.set(file.path, { key, info });
      return info;
    });
  }

  /** The target as a PNG at `scale`: { blob, px } with its pixel size. */
  render(file, target, scale, force = false) {
    const node = target.id !== null ? String(target.id) : target.name;
    const what = target.kind === 'page' ? `page:${target.id}` : `node:${node}`;
    const key = this.key(file, what, scale);
    return this.once(key + force, async () => {
      const out = path.join(this.cacheDir(), `${key}.png`);
      let bytes = force ? null : await fs.readFile(out).catch(() => null);
      if (!bytes) {
        await fs.mkdir(this.cacheDir(), { recursive: true });
        const tmp = path.join(this.cacheDir(), `${key}.${Math.random().toString(36).slice(2)}.png`);
        const args = target.kind === 'page' ? ['render', `--page=${target.name}`] : ['export', `--node=${node}`];
        try {
          await this.run([...args, `--scale=${scale}`, '-o', tmp, this.fullPath(file)]);
          bytes = await fs.readFile(tmp);
          await fs.rename(tmp, out);
        } finally {
          await fs.unlink(tmp).catch(() => {});
        }
      }
      return { blob: new Blob([bytes], { type: 'image/png' }), px: pngSize(bytes) };
    });
  }

  /** The 1x render (smaller for huge designs), with the target's size in design units. */
  async base(file, target, force) {
    for (const scale of BASE_SCALES) {
      let shot;
      try {
        shot = await this.render(file, target, scale, force);
      } catch (e) {
        if (/limited to \d+ px/.test(e.message)) continue;
        throw e;
      }
      const { w, h } = shot.px;
      if (Math.max(w, h) < MAX_SIDE && w * h <= MAX_PIXELS) return { ...shot, scale, size: { w: w / scale, h: h / scale } };
    }
    throw new Error('The design is too large to render.');
  }

  /**
   * What an embed shows: the target, or the part of it inside `rect`. Yields the 1x picture first,
   * then one sharp enough for `cssWidth(width)` when that needs a slower, larger render.
   */
  async *pictures(file, sel, cssWidth, dpr) {
    const target = resolveTarget(await this.info(file), sel);
    const base = await this.base(file, target);
    const { size } = base;
    let area = { x: 0, y: 0, w: size.w, h: size.h };
    if (sel.rect) {
      const x = Math.max(0, sel.rect.x);
      const y = Math.max(0, sel.rect.y);
      area = { x, y, w: Math.min(size.w, sel.rect.x + sel.rect.w) - x, h: Math.min(size.h, sel.rect.y + sel.rect.h) - y };
      if (area.w < 1 || area.h < 1) throw new Error('The saved area is outside the design. Select it again in the viewer.');
    }
    const tier = pickTier((cssWidth(area.w) * dpr) / area.w, size);
    const cropKey = (scale) => this.key(file, target.kind, target.id, target.name, scale, JSON.stringify(sel.rect));
    const cut = async (shot, scale) => {
      const key = cropKey(scale);
      const blob = this.crops.get(key) || (sel.rect ? await this.crop(shot, size, area) : shot.blob);
      this.crops.delete(key);
      this.crops.set(key, blob);
      if (this.crops.size > 30) this.crops.delete(this.crops.keys().next().value);
      return { blob, width: area.w };
    };
    if (tier <= base.scale || !this.crops.has(cropKey(tier))) yield await cut(base, base.scale);
    if (tier > base.scale) yield await cut(await this.render(file, target, tier), tier);
  }

  async crop(shot, size, area) {
    const k = shot.px.w / size.w;
    const w = Math.max(1, Math.round(area.w * k));
    const h = Math.max(1, Math.round(area.h * k));
    const bitmap = await createImageBitmap(shot.blob, Math.round(area.x * k), Math.round(area.y * k), w, h);
    const canvas = new OffscreenCanvas(w, h);
    canvas.getContext('2d').drawImage(bitmap, 0, 0);
    bitmap.close();
    return canvas.convertToBlob({ type: 'image/png' });
  }

  /** The small preview FigCraft saves in the file, for when the CLI is missing. */
  async thumbnail(file) {
    const handle = await fs.open(this.fullPath(file), 'r');
    const read = async (offset, length) => {
      const buffer = new Uint8Array(length);
      await handle.read(buffer, 0, length, offset);
      return buffer;
    };
    try {
      const bytes = await readZipEntry(read, (await handle.stat()).size, 'thumbnail.png');
      return bytes && new Blob([bytes], { type: 'image/png' });
    } finally {
      await handle.close();
    }
  }
}

/** Shows blobs in an <img>, releasing the previous object URL. */
class Picture {
  constructor(img) {
    this.img = img;
    this.url = null;
  }

  /** Decodes first, so the old picture stays until the new one is ready and still `wanted`. */
  async show(blob, wanted = () => true) {
    const url = URL.createObjectURL(blob);
    const probe = new Image();
    probe.src = url;
    await probe.decode().catch(() => {});
    if (!wanted()) return URL.revokeObjectURL(url);
    this.clear();
    this.url = url;
    this.img.src = url;
  }

  clear() {
    if (this.url) URL.revokeObjectURL(this.url);
    this.url = null;
    this.img.removeAttribute('src');
  }
}

// ---------------------------------------------------------------------------
// ![[file.figcraft]] in notes

class FigcraftEmbed extends Component {
  constructor(plugin, ctx, file, subpath) {
    super();
    this.plugin = plugin;
    this.ctx = ctx;
    this.file = file;
    this.subpath = subpath || '';
    this.el = ctx.containerEl;
    this.turn = 0;
  }

  onload() {
    this.el.empty();
    this.el.addClass('figcraft-embed');
    this.img = this.el.createEl('img', { attr: { alt: this.file.basename, draggable: 'false' } });
    this.picture = new Picture(this.img);
    this.message = this.el.createDiv({ cls: 'figcraft-message', text: 'Rendering…' });
    const bar = this.el.createDiv({ cls: 'figcraft-embed-bar' });
    this.button(bar, 'maximize-2', 'Open in viewer', (e) => {
      this.plugin.app.workspace.openLinkText(this.file.path + this.subpath, this.ctx.sourcePath || '', e.ctrlKey || e.metaKey);
    });
    this.button(bar, 'external-link', 'Open in FigCraft', () => this.plugin.openExternally(this.file));
    this.plugin.watch(this, () => this.file, () => this.loadFile());
    // Editing `|300` in live preview keeps this embed and only changes the attribute.
    const resized = new MutationObserver(() => this.loadFile());
    resized.observe(this.el, { attributes: true, attributeFilter: ['width'] });
    this.register(() => resized.disconnect());
  }

  button(parent, icon, label, onClick) {
    const el = parent.createEl('button', { cls: 'clickable-icon', attr: { 'aria-label': label } });
    setIcon(el, icon);
    this.registerDomEvent(el, 'click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      onClick(e);
    });
  }

  /** The `300` of `![[file|300]]`. */
  requestedWidth() {
    const width = this.el.getAttribute('width') || /^\s*(\d+)(?:x\d+)?\s*$/.exec(this.el.getAttribute('alt') || '')?.[1];
    return +width > 0 ? +width : null;
  }

  async loadFile() {
    const turn = ++this.turn;
    const { renderer } = this.plugin;
    const asked = this.requestedWidth();
    let shown = false;
    const show = async (blob, width, note) => {
      if (blob) await this.picture.show(blob, () => turn === this.turn);
      if (turn !== this.turn) return;
      if (!blob) this.picture.clear();
      shown = !!blob;
      this.img.style.width = width ? `${width}px` : '';
      this.message.setText(note);
      this.message.toggle(!!note);
    };
    const thumbnail = async (note) => show(await renderer.thumbnail(this.file).catch(() => null), asked, note);
    if (!renderer.available) return thumbnail(NO_CLI);
    try {
      const room = this.el.clientWidth || 700;
      const fit = (w) => asked || Math.min(room, w);
      for await (const shot of renderer.pictures(this.file, parseSubpath(this.subpath), fit, this.el.win.devicePixelRatio || 1)) {
        if (turn !== this.turn) return;
        await show(shot.blob, asked || shot.width, '');
      }
    } catch (e) {
      console.error('FigCraft Viewer', e);
      if (turn === this.turn && !shown) await show(null, null, `Can't show this FigCraft file: ${e.message}`);
    }
  }

  onunload() {
    this.turn++;
    this.picture.clear();
  }
}

// ---------------------------------------------------------------------------
// The viewer tab

class FigcraftView extends FileView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.turn = 0; // goes up with every load, so slower, older ones are dropped
    this.shownTurn = 0; // the load whose picture is on screen
    this.reset();
  }

  reset() {
    this.info = null;
    this.target = null;
    this.size = null;
    this.tier = 0;
    this.zoom = 1;
    this.pan = { x: 0, y: 0 };
    this.wantedSubpath = null;
  }

  getViewType() { return VIEW_TYPE; }
  getDisplayText() { return this.file ? this.file.basename : 'FigCraft'; }
  getIcon() { return 'frame'; }
  canAcceptExtension(ext) { return ext === EXT; }

  async onOpen() {
    const root = this.contentEl;
    root.empty();
    root.addClass('figcraft-view');
    const bar = root.createDiv({ cls: 'figcraft-toolbar' });
    this.select = bar.createEl('select', { cls: 'dropdown', attr: { 'aria-label': 'Page or frame' } });
    this.registerDomEvent(this.select, 'change', () => this.showTarget(resolveTarget(this.info, { id: +this.select.value, name: null }), null));
    bar.createDiv({ cls: 'figcraft-spacer' });
    this.button(bar, 'minus', 'Zoom out', () => this.zoomCentre(1 / 1.25));
    this.zoomLabel = bar.createEl('button', { cls: 'figcraft-zoom', attr: { 'aria-label': 'Zoom to 100%' } });
    this.registerDomEvent(this.zoomLabel, 'click', () => this.zoomCentre(1 / this.zoom));
    this.button(bar, 'plus', 'Zoom in', () => this.zoomCentre(1.25));
    this.button(bar, 'scan', 'Zoom to fit', () => this.fit());
    this.cropButton = this.button(bar, 'crop', 'Drag over an area to copy its embed link', () => this.setPicking(!this.picking));
    this.button(bar, 'link', 'Copy embed link', () => this.copyLink(null));
    this.button(bar, 'refresh-cw', 'Render again', () => this.reload(true));
    this.button(bar, 'external-link', 'Open in FigCraft', () => this.plugin.openExternally(this.file));

    this.stage = root.createDiv({ cls: 'figcraft-stage' });
    this.img = this.stage.createEl('img', { cls: 'figcraft-picture', attr: { alt: '', draggable: 'false' } });
    this.picture = new Picture(this.img);
    this.marquee = this.stage.createDiv({ cls: 'figcraft-marquee' });
    this.marquee.hide();
    this.message = this.stage.createDiv({ cls: 'figcraft-message' });
    this.message.hide();
    this.sharpen = debounce(() => this.renderSharper(), 250, true);
    this.bindPointer();
    this.registerDomEvent(this.containerEl, 'keydown', (e) => e.key === 'Escape' && this.setPicking(false));
    this.plugin.watch(this, () => this.file, () => this.reload(false));
  }

  button(parent, icon, label, onClick) {
    const el = parent.createEl('button', { cls: 'clickable-icon', attr: { 'aria-label': label } });
    setIcon(el, icon);
    this.registerDomEvent(el, 'click', onClick);
    return el;
  }

  bindPointer() {
    let drag = null;
    const at = (e) => {
      const box = this.stage.getBoundingClientRect();
      return { x: e.clientX - box.left, y: e.clientY - box.top };
    };
    this.registerDomEvent(this.stage, 'pointerdown', (e) => {
      if (!this.size || (e.button !== 0 && e.button !== 1)) return;
      e.preventDefault();
      this.stage.setPointerCapture(e.pointerId);
      drag = { from: at(e), pan: { ...this.pan }, pick: this.picking && e.button === 0 };
      this.stage.toggleClass('is-dragging', !drag.pick);
    });
    this.registerDomEvent(this.stage, 'pointermove', (e) => {
      if (!drag) return;
      const p = at(e);
      if (drag.pick) return this.drawMarquee(drag.from, p);
      this.pan = { x: drag.pan.x + p.x - drag.from.x, y: drag.pan.y + p.y - drag.from.y };
      this.place();
    });
    this.registerDomEvent(this.stage, 'pointerup', (e) => {
      const done = drag;
      drag = null;
      this.stage.removeClass('is-dragging');
      if (done && done.pick) this.finishPick(done.from, at(e));
    });
    this.registerDomEvent(this.stage, 'pointercancel', () => {
      drag = null;
      this.stage.removeClass('is-dragging');
      this.marquee.hide();
    });
    this.registerDomEvent(this.stage, 'wheel', (e) => {
      if (!this.size) return;
      e.preventDefault();
      const unit = e.deltaMode === 1 ? 32 : 1;
      // Trackpad pinches arrive as Ctrl+wheel, so those zoom whatever the setting.
      const zooms = e.ctrlKey || e.metaKey || (this.plugin.settings.wheelZoom && !e.shiftKey && e.deltaY);
      if (zooms) return this.zoomAt(at(e), Math.exp(-e.deltaY * unit * 0.002));
      const flip = e.shiftKey && !e.deltaX;
      this.pan.x -= (flip ? e.deltaY : e.deltaX) * unit;
      this.pan.y -= (flip ? 0 : e.deltaY) * unit;
      this.place();
    }, { passive: false });
  }

  async onLoadFile(file) {
    await super.onLoadFile(file);
    this.reset();
    this.picture.clear();
    // The subpath of a link arrives in setEphemeralState, right after this returns.
    this.loading = this.reload(false);
  }

  async onUnloadFile(file) {
    this.turn++;
    this.setPicking(false);
    this.picture.clear();
    await super.onUnloadFile(file);
  }

  async onClose() {
    this.turn++;
    this.picture.clear();
  }

  setEphemeralState(state) {
    super.setEphemeralState(state);
    if (!state || typeof state.subpath !== 'string') return;
    this.wantedSubpath = state.subpath;
    if (this.info) this.goToWanted();
  }

  goToWanted() {
    const sel = parseSubpath(this.wantedSubpath);
    this.wantedSubpath = null;
    return this.showTarget(resolveTarget(this.info, sel), sel.rect);
  }

  /** Reads the file again, keeping the page, zoom and position when they still make sense. */
  async reload(force) {
    if (!this.file) return;
    const turn = ++this.turn;
    const { renderer } = this.plugin;
    if (!renderer.available) return this.showThumbnail(NO_CLI);
    if (!this.size) this.say('Rendering…');
    try {
      const info = await renderer.info(this.file);
      if (turn !== this.turn) return;
      this.info = info;
      this.fillSelect();
      if (this.wantedSubpath !== null) return await this.goToWanted();
      const known = this.target && info.pages.some((p) => p.id === this.target.id || p.frames.some((f) => f.id === this.target.id));
      if (known && this.size) await this.showTarget(resolveTarget(info, { id: this.target.id, name: null }), undefined, force);
      else await this.showTarget(resolveTarget(info, parseSubpath('')), null, force);
    } catch (e) {
      if (turn === this.turn) this.fail(e);
    }
  }

  fillSelect() {
    this.select.empty();
    for (const page of this.info.pages) {
      const group = this.select.createEl('optgroup', { attr: { label: page.name } });
      group.createEl('option', { value: String(page.id), text: `${page.name} (whole page)` });
      for (const f of page.frames) group.createEl('option', { value: String(f.id), text: f.name });
    }
  }

  /** `focus`: a rect to zoom to, null to fit everything, undefined to stay where we are. */
  async showTarget(target, focus, force = false) {
    const turn = ++this.turn;
    try {
      const shot = await this.plugin.renderer.base(this.file, target, force);
      if (turn !== this.turn) return;
      await this.picture.show(shot.blob, () => turn === this.turn);
      if (turn !== this.turn) return;
      this.target = target;
      this.size = shot.size;
      this.tier = shot.scale;
      this.shownTurn = turn;
      this.select.value = String(target.id);
      this.say('');
      if (focus !== undefined) this.fit(focus);
      this.place();
    } catch (e) {
      if (turn === this.turn) this.fail(e);
    }
  }

  /** Swaps in a higher resolution render once the zoom settles. */
  async renderSharper() {
    if (!this.size || !this.target || !this.plugin.renderer.available) return;
    const turn = this.turn;
    if (turn !== this.shownTurn) return; // another target is loading, and will sharpen itself
    const tier = pickTier(this.zoom * (this.contentEl.win.devicePixelRatio || 1), this.size);
    if (tier <= this.tier) return;
    try {
      const shot = await this.plugin.renderer.render(this.file, this.target, tier);
      if (turn !== this.turn || tier <= this.tier) return;
      this.tier = tier;
      await this.picture.show(shot.blob, () => turn === this.turn && tier === this.tier);
    } catch (e) {
      console.error('FigCraft Viewer', e);
    }
  }

  async showThumbnail(reason) {
    const turn = this.turn;
    const blob = await this.plugin.renderer.thumbnail(this.file).catch(() => null);
    if (turn !== this.turn) return;
    this.say(reason);
    if (!blob) return;
    await this.picture.show(blob, () => turn === this.turn);
    if (turn !== this.turn) return;
    this.size = { w: this.img.naturalWidth, h: this.img.naturalHeight };
    this.fit();
  }

  fail(e) {
    console.error('FigCraft Viewer', e);
    const text = `Can't show this FigCraft file: ${e.message}`;
    if (this.size) new Notice(text);
    else this.showThumbnail(text);
  }

  say(text) {
    this.message.setText(text);
    this.message.toggle(!!text);
  }

  fit(rect) {
    if (!this.size) return;
    const area = rect || { x: 0, y: 0, ...this.size };
    const { clientWidth: w, clientHeight: h } = this.stage;
    if (!w || !h) return;
    this.zoom = Math.min((w - 32) / area.w, (h - 32) / area.h, rect ? 4 : 1);
    this.pan = { x: (w - area.w * this.zoom) / 2 - area.x * this.zoom, y: (h - area.h * this.zoom) / 2 - area.y * this.zoom };
    this.place();
  }

  zoomCentre(factor) {
    this.zoomAt({ x: this.stage.clientWidth / 2, y: this.stage.clientHeight / 2 }, factor);
  }

  zoomAt(point, factor) {
    if (!this.size) return;
    const zoom = Math.min(16, Math.max(0.02, this.zoom * factor));
    const k = zoom / this.zoom;
    this.pan = { x: point.x - (point.x - this.pan.x) * k, y: point.y - (point.y - this.pan.y) * k };
    this.zoom = zoom;
    this.place();
  }

  place() {
    if (!this.size) return;
    this.img.style.width = `${this.size.w * this.zoom}px`;
    this.img.style.height = `${this.size.h * this.zoom}px`;
    this.img.style.transform = `translate(${this.pan.x}px, ${this.pan.y}px)`;
    this.zoomLabel.setText(`${Math.round(this.zoom * 100)}%`);
    this.sharpen();
  }

  setPicking(on) {
    this.picking = on && !!this.target;
    this.cropButton.toggleClass('is-active', this.picking);
    this.stage.toggleClass('is-picking', this.picking);
    this.marquee.hide();
  }

  drawMarquee(a, b) {
    this.marquee.show();
    this.marquee.setCssStyles({
      left: `${Math.min(a.x, b.x)}px`,
      top: `${Math.min(a.y, b.y)}px`,
      width: `${Math.abs(a.x - b.x)}px`,
      height: `${Math.abs(a.y - b.y)}px`,
    });
  }

  finishPick(a, b) {
    const clamp = (v, max) => Math.min(max, Math.max(0, v));
    const x = (v) => clamp((v - this.pan.x) / this.zoom, this.size.w);
    const y = (v) => clamp((v - this.pan.y) / this.zoom, this.size.h);
    const left = x(Math.min(a.x, b.x));
    const top = y(Math.min(a.y, b.y));
    const rect = { x: left, y: top, w: x(Math.max(a.x, b.x)) - left, h: y(Math.max(a.y, b.y)) - top };
    this.marquee.hide();
    if (rect.w < 4 || rect.h < 4) return; // a click, or a drag beside the design
    this.setPicking(false);
    this.copyLink(rect);
  }

  async copyLink(rect) {
    if (!this.target) return;
    const { metadataCache } = this.app;
    const path = metadataCache.getFirstLinkpathDest(this.file.name, '') === this.file ? this.file.name : this.file.path;
    const link = `![[${path}${formatSubpath(this.target.id ?? this.target.name, rect)}]]`;
    await navigator.clipboard.writeText(link);
    new Notice(`Embed link copied.\n${link}`);
  }
}

// ---------------------------------------------------------------------------

class SettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl, plugin } = this;
    containerEl.empty();
    new Setting(containerEl)
      .setName('Zoom with the mouse wheel')
      .setDesc('When off, the wheel scrolls the design, and Ctrl/Cmd+wheel zooms.')
      .addToggle((toggle) =>
        toggle.setValue(plugin.settings.wheelZoom).onChange(async (value) => {
          plugin.settings.wheelZoom = value;
          await plugin.saveData(plugin.settings);
        }),
      );
    const row = new Setting(containerEl).setName('Path to figcraft-cli');
    const describe = () => {
      const found = plugin.renderer.cliPath();
      if (found) return row.setDesc(`Using ${found}`);
      row.setDesc(plugin.settings.cliPath.trim() ? 'There is no file at this path.' : "Not found automatically. Enter the full path to the figcraft-cli program.");
    };
    row.addText((text) =>
      text.setPlaceholder('Leave empty to detect').setValue(plugin.settings.cliPath).onChange(async (value) => {
        plugin.settings.cliPath = value.trim().replace(/^"(.*)"$/, '$1');
        await plugin.saveData(plugin.settings);
        describe();
        for (const update of plugin.updates) update();
      }),
    );
    describe();
  }
}

class FigcraftPlugin extends Plugin {
  async onload() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    this.renderer = new Renderer(this);
    this.updates = new Set();
    this.registerView(VIEW_TYPE, (leaf) => new FigcraftView(leaf, this));
    this.registerExtensions([EXT], VIEW_TYPE);
    this.addSettingTab(new SettingTab(this.app, this));

    // Not in the public API, but the only way to embed a custom file type in both editor modes.
    const { embedRegistry } = this.app;
    if (embedRegistry && embedRegistry.registerExtension) {
      embedRegistry.registerExtension(EXT, (ctx, file, subpath) => new FigcraftEmbed(this, ctx, file, subpath));
      this.register(() => embedRegistry.unregisterExtension(EXT));
    }
    this.renderer.pruneCache().catch((e) => console.error('FigCraft Viewer', e));
  }

  /** Calls `update` when the file `getFile()` names is saved or the settings change, while `owner` is loaded. */
  watch(owner, getFile, update) {
    const later = debounce(update, 400, true);
    owner.registerEvent(this.app.vault.on('modify', (file) => file === getFile() && later()));
    this.updates.add(later);
    owner.register(() => {
      this.updates.delete(later);
      later.cancel();
    });
  }

  openExternally(file) {
    this.app.openWithDefaultApp(file.path);
  }
}

module.exports = FigcraftPlugin;
module.exports.internals = { parseSubpath, formatSubpath, resolveTarget, pickTier, pngSize, readZipEntry };
