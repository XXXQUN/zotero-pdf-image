"use strict";

const PLUGIN_ID = "clipboard-image-annotations@local.zotero";
const LAYER = "clipboard-image-annotation-layer";
const IMAGE_TARGET = ".clipboard-image-stamp, .clipboard-image-selection";
const FONT_PREFERENCE = "extensions.zotero.clipboardImageAnnotations.defaultTextSize";
const PNG_PREFIX = "data:image/png;base64,";
const IMAGE_ID_PATTERN = /^[a-f0-9-]{36}$/;
const IMAGE_ORDER_PATTERN = /^image-order-(\d+)\.json$/;
const MAX_IMAGE_BYTES = 32 * 1024 * 1024;
const MAX_IMAGE_SIDE = 2400;
const HANDLES = {
  nw: [0, 0], n: [0.5, 0], ne: [1, 0], e: [1, 0.5],
  se: [1, 1], s: [0.5, 1], sw: [0, 1], w: [0, 0.5],
};
let plugin;

function startup() {
  plugin = new ClipboardAnnotations();
}

function shutdown() {
  plugin?.destroy();
  plugin = undefined;
}

class ClipboardAnnotations {
  constructor() {
    this.views = new Map();
    this.documents = new Map();
    this.toolbars = new Map();
    this.colorMenu = ({ reader }) => this.toolbars.get(reader)?.textSize.openMenu();
    this.quickFontMenu = ({ reader, params, append }) => {
      this.toolbars.get(reader)?.textSize.addQuickAdjust(params, append);
    };
    this.textMenu = ({ reader, params, append }) => {
      for (const view of this.views.values()) {
        const request = view.textMenuRequest;
        if (view.toolbar.reader !== reader || !request || request.x !== params.x || request.y !== params.y) continue;
        view.textMenuRequest = null;
        append({ label: "添加文本", onCommand: () => view.addTextAt(request.position) });
        break;
      }
    };
    Zotero.Reader.registerEventListener("createColorContextMenu", this.colorMenu, PLUGIN_ID);
    Zotero.Reader.registerEventListener("createAnnotationContextMenu", this.quickFontMenu, PLUGIN_ID);
    Zotero.Reader.registerEventListener("createViewContextMenu", this.textMenu, PLUGIN_ID);
    // Zotero creates PDF.js frames asynchronously and replaces them when splitting the reader.
    this.timer = setInterval(() => this.refresh(), 500);
    this.refresh();
  }

  pdfViews(reader) {
    if (reader.type !== "pdf") return [];
    const internal = reader._internalReader;
    if (!isLive(internal)) return [];
    return [internal._primaryView, internal._secondaryView].filter(view => {
      const win = isLive(view) && view._iframeWindow;
      return isLive(win) && win.PDFViewerApplication?.pdfDocument;
    });
  }

  refresh() {
    const active = new Set();
    const readers = new Set();
    for (const reader of Zotero.Reader._readers) {
      if (reader.type !== "pdf" || !isLive(reader._iframeWindow)) continue;
      const doc = reader._iframeWindow.document;
      let toolbar = this.toolbars.get(reader);
      if (toolbar?.doc !== doc) {
        toolbar?.destroy();
        toolbar = new ImageToolbar(reader, doc, this.views);
        this.toolbars.set(reader, toolbar);
      }
      toolbar.mount();
      readers.add(reader);
      for (const view of this.pdfViews(reader)) {
        const win = view._iframeWindow;
        const app = win.PDFViewerApplication;
        const existing = this.views.get(win);
        if (existing?.pdf !== app.pdfDocument) {
          if (existing) this.detach(win);
          const attachment = Zotero.Items.get(reader.itemID);
          if (!attachment) continue;
          const path = PathUtils.join(Zotero.DataDirectory.dir, "clipboard-image-annotations",
            String(attachment.libraryID), attachment.key);
          let store = this.documents.get(path);
          if (!store) {
            store = new ImageStore(path);
            this.documents.set(path, store);
          }
          this.views.set(win, new PDFImageView(win, app, store, toolbar, view));
        }
        active.add(win);
      }
    }
    for (const win of this.views.keys()) {
      if (!active.has(win)) this.detach(win);
    }
    for (const [reader, toolbar] of this.toolbars) {
      if (readers.has(reader)) continue;
      toolbar.destroy();
      this.toolbars.delete(reader);
    }
  }

  detach(win) {
    const view = this.views.get(win);
    this.views.delete(win);
    view.destroy();
    const { store } = view;
    if (!store.views.size) {
      store.idle.then(() => {
        if (!store.views.size && this.documents.get(store.path) === store) {
          this.documents.delete(store.path);
        }
      });
    }
  }

  destroy() {
    clearInterval(this.timer);
    Zotero.Reader.unregisterEventListener("createColorContextMenu", this.colorMenu);
    Zotero.Reader.unregisterEventListener("createAnnotationContextMenu", this.quickFontMenu);
    Zotero.Reader.unregisterEventListener("createViewContextMenu", this.textMenu);
    for (const win of this.views.keys()) this.detach(win);
    for (const toolbar of this.toolbars.values()) toolbar.destroy();
    this.toolbars.clear();
  }
}

class ImageToolbar {
  constructor(reader, doc, views) {
    this.reader = reader;
    this.doc = doc;
    this.views = views;
    this.textSize = new TextSizeControl(reader, doc);
    this.history = new ImageHistory(reader, doc);
    this.enabled = false;
    this.button = doc.createElement("button");
    this.button.id = "clipboard-image-annotation-tool";
    this.button.type = "button";
    this.button.className = "toolbar-button";
    this.button.setAttribute("aria-label", "PDF 图片批注");
    this.button.setAttribute("aria-pressed", "false");
    this.button.title = "PDF 图片批注（启用后可导入图片或按 Ctrl+V 粘贴）";
    this.button.append(pictureIcon(doc));
    this.button.addEventListener("mousedown", event => event.preventDefault());
    this.button.addEventListener("click", () => this.toggle(!this.enabled));
    this.button.addEventListener("keydown", event => this.currentView()?.onKey(event));
    this.importButton = doc.createElement("button");
    this.importButton.id = "clipboard-image-import-tool";
    this.importButton.type = "button";
    this.importButton.className = "toolbar-button";
    this.importButton.textContent = "选择图片";
    this.importButton.title = "从电脑选择图片";
    this.importButton.addEventListener("mousedown", event => event.preventDefault());
    this.importButton.addEventListener("click", () => this.chooseImage());
    this.style = doc.createElement("style");
    this.style.textContent = `
#clipboard-image-import-tool {
  display: none;
  width: auto;
  padding-inline: 7px;
  white-space: nowrap;
}
#clipboard-image-annotation-tool.active ~ .toolbar-dropdown-button:has(+ #clipboard-image-import-tool) {
  display: none;
}
#clipboard-image-annotation-tool.active ~ #clipboard-image-import-tool {
  display: flex;
}
`;
    doc.head.append(this.style);
    this.onToolClick = event => {
      if (event.target.closest?.("button.text.toolbar-button")) this.textSize.prepare();
      if (!this.enabled || this.button.contains(event.target)) return;
      if (event.target.closest?.("button.highlight, button.underline, button.note, button.text, button.area, button.ink")) {
        this.toggle(false);
      }
    };
    doc.addEventListener("click", this.onToolClick, true);
  }

  mount() {
    this.history.mount();
    const tools = this.doc.querySelector(".toolbar .center.tools");
    if (!tools) return;
    const internal = this.reader._internalReader;
    const readingMode = !!internal?._state?.[internal._lastViewPrimary === false
      ? "secondaryReadingModeEnabled" : "primaryReadingModeEnabled"];
    if (this.button.disabled !== readingMode) {
      this.button.disabled = readingMode;
      this.toggle(false);
      if (readingMode) this.button.title = "请先退出阅读模式，再添加 PDF 图片批注";
    }
    this.textSize.observeTools(tools);
    if (!this.button.isConnected) tools.querySelector(":scope > .divider")?.before(this.button);
    const color = tools.querySelector(":scope > button.toolbar-dropdown-button");
    if (color && color.nextElementSibling !== this.importButton) color.after(this.importButton);
  }

  currentView() {
    const internal = this.reader._internalReader;
    if (!isLive(internal)) return null;
    if (internal._state?.[internal._lastViewPrimary === false
      ? "secondaryReadingModeEnabled" : "primaryReadingModeEnabled"]) return null;
    const active = internal._lastViewPrimary === false ? internal._secondaryView : internal._primaryView;
    return this.views.get(active?._iframeWindow) ?? this.views.get(internal._primaryView?._iframeWindow);
  }

  async chooseImage() {
    if (!this.enabled || this.importButton.disabled) return;
    const view = this.currentView();
    if (!view) return;
    this.importButton.disabled = true;
    try {
      const { FilePicker } = ChromeUtils.importESModule("chrome://zotero/content/modules/filePicker.mjs");
      const picker = new FilePicker();
      picker.init(this.reader._window, "从电脑选择图片", picker.modeOpenMultiple);
      picker.appendFilter("图片文件", "*.png; *.jpg; *.jpeg; *.webp; *.gif; *.bmp; *.avif");
      if (await picker.show() !== picker.returnOK || !this.enabled || view.destroyed) return;
      view.focus();
      await view.insertImages(picker.files, true);
    } catch (error) {
      view.failed(error, "无法打开或读取所选图片。");
    } finally {
      if (isLive(this.importButton)) this.importButton.disabled = false;
    }
  }

  toggle(enabled) {
    this.enabled = enabled;
    this.button.classList.toggle("active", enabled);
    this.button.setAttribute("aria-pressed", String(enabled));
    this.button.title = enabled ? "剪贴板图片批注已启用（再次单击关闭）" : "剪贴板图片批注（启用后按 Ctrl+V）";
    for (const view of this.views.values()) {
      if (view.toolbar === this) view.modeChanged();
    }
    if (!enabled) return;
    this.reader._internalReader?.setTool(Components.utils.cloneInto({ type: "pointer" }, this.reader._iframeWindow));
    this.currentView()?.focus();
  }

  destroy() {
    this.history.destroy();
    this.textSize.destroy();
    if (isLive(this.doc)) this.doc.removeEventListener("click", this.onToolClick, true);
    if (isLive(this.button)) this.button.remove();
    if (isLive(this.importButton)) this.importButton.remove();
    if (isLive(this.style)) this.style.remove();
  }
}

class ImageHistory {
  constructor(reader, doc) {
    this.reader = reader;
    this.doc = doc;
    this.actions = new Map();
    this.onBack = event => {
      if (!event.target.closest?.("#navigateBack") || !this.undoImage()) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    doc.addEventListener("click", this.onBack, true);
  }

  mount() {
    const manager = this.reader._internalReader?._annotationManager;
    if (!isLive(manager)) return;
    if (manager !== this.manager) {
      this.unbind();
      this.manager = manager;
      this.originalUndo = manager.undo;
      this.undoHook = Components.utils.exportFunction(() => {
        const changed = this.undoImage() || this.originalUndo.call(manager);
        this.updateButton();
        return changed;
      }, this.reader._iframeWindow.wrappedJSObject);
      manager.undo = this.undoHook;
    }
    this.updateButton();
  }

  track(operation, undo, onError) {
    this.mount();
    // Zotero 10 wraps the annotations Map in a history point with client metadata.
    // An empty point keeps native annotation edits from merging into image operations.
    const stack = this.manager?._undoStack;
    const win = this.reader._iframeWindow.wrappedJSObject;
    const annotations = new win.Map();
    const marker = typeof this.manager?._notifyChangeHistory === "function"
      ? Object.assign(new win.Object(), {
        id: ++this.manager._lastHistoryPointID,
        revision: 0, action: "update-annotations", count: 1, annotations,
      })
      : annotations;
    if (stack) {
      stack.push(marker);
      this.manager._redoStack.length = 0;
      this.actions.set(marker, { undo, onError });
      if (this.actions.size > 20) this.forget(this.actions.keys().next().value);
      this.manager._notifyChangeHistory?.();
    }
    this.updateButton();
    return operation.catch(error => {
      this.forget(marker);
      onError(error);
    });
  }

  forget(marker) {
    this.actions.delete(marker);
    const stack = isLive(this.manager) && this.manager._undoStack;
    const index = stack ? stack.indexOf(marker) : -1;
    if (index >= 0) {
      stack.splice(index, 1);
      this.manager._notifyChangeHistory?.();
    }
    this.updateButton();
  }

  nextAction() {
    const stack = isLive(this.manager) && this.manager._undoStack;
    return stack?.[stack.length - 1];
  }

  undoImage() {
    const marker = this.nextAction();
    const action = this.actions.get(marker);
    if (!action) return false;
    this.forget(marker);
    action.undo().catch(action.onError);
    return true;
  }

  updateButton() {
    if (!isLive(this.doc)) return;
    const button = this.doc.getElementById("navigateBack");
    if (!button) return;
    const hasUndo = this.actions.has(this.nextAction());
    if (hasUndo) {
      if (!this.backButton) this.backTitle = button.title;
      this.backButton = button;
      button.disabled = false;
      button.title = "撤销图片操作";
    } else if (this.backButton) {
      const state = this.reader._internalReader?._state;
      const stats = state?.primary ? state.primaryViewStats : state?.secondaryViewStats;
      button.disabled = !stats?.canNavigateBack;
      button.title = this.backTitle;
      this.backButton = null;
    }
  }

  unbind() {
    for (const marker of this.actions.keys()) this.forget(marker);
    if (isLive(this.manager) && this.manager.undo === this.undoHook) this.manager.undo = this.originalUndo;
    this.manager = null;
  }

  destroy() {
    this.unbind();
    if (isLive(this.doc)) this.doc.removeEventListener("click", this.onBack, true);
  }
}

class TextSizeControl {
  constructor(reader, doc) {
    this.reader = reader;
    this.doc = doc;
    this.toolObserver = new doc.defaultView.MutationObserver(() => this.toolChanged());
    this.menuObserver = new doc.defaultView.MutationObserver(() => this.addMenuRow());
  }

  get enabled() {
    return Services.prefs.getBoolPref(FONT_PREFERENCE + ".enabled", false);
  }

  get value() {
    return Number(Services.prefs.getStringPref(FONT_PREFERENCE + ".value", "14.0"));
  }

  get native() {
    return this.reader._internalReader;
  }

  prepare() {
    if (!this.enabled || this.native?._state.tool.type === "text" || !this.native?._tools.text) return;
    this.native._tools.text.size = this.value;
  }

  observeTools(tools) {
    if (tools === this.tools) return;
    this.toolObserver.disconnect();
    this.tools = tools;
    this.toolObserver.observe(tools, { attributes: true, attributeFilter: ["class"], subtree: true });
    this.toolChanged();
  }

  toolChanged() {
    const selected = this.native?._state.tool.type === "text";
    if (selected === this.selected) return;
    this.selected = selected;
    if (selected) this.applyDefault();
  }

  applyDefault() {
    if (!this.enabled || this.native?._state.tool.type !== "text" || this.native._state.tool.size === this.value) return;
    this.native.setTool(Components.utils.cloneInto({ size: this.value }, this.reader._iframeWindow));
  }

  addQuickAdjust(params, append) {
    if (params?.ids?.length !== 1 || !isLive(this.native)) return;
    const id = params.ids[0];
    const annotation = this.native._state.annotations.find(item => item.id === id);
    if (annotation?.type !== "text") return;
    const size = this.value;
    append({
      label: `快速调整为大小 ${size.toFixed(1)}`,
      checked: annotation.position.fontSize === size,
      disabled: this.native._state.readOnly || annotation.readOnly,
      persistent: true,
      onCommand: () => this.resizeTextAnnotation(id, size),
    });
  }

  resizeTextAnnotation(id, fontSize) {
    const reader = this.native;
    if (!isLive(reader) || reader._state.readOnly) return;
    const annotation = reader._state.annotations.find(item => item.id === id);
    if (annotation?.type !== "text" || annotation.readOnly || annotation.position.fontSize === fontSize) return;

    const win = this.reader._iframeWindow;
    const position = reader._primaryView.adjustTextAnnotationPosition(Components.utils.cloneInto({
      comment: annotation.comment,
      position: { ...annotation.position, fontSize },
    }, win));
    reader._annotationManager.updateAnnotations(Components.utils.cloneInto([{
      id,
      sortIndex: annotation.sortIndex,
      position,
    }], win));
  }

  openMenu() {
    if (this.native?._state.tool.type !== "text") return;
    this.stopWatchingMenu();
    this.previousMenu = this.doc.querySelector(".context-menu");
    this.menuObserver.observe(this.doc.body, { childList: true, subtree: true });
    this.menuTimer = setTimeout(() => this.stopWatchingMenu(), 1000);
  }

  stopWatchingMenu() {
    if (isLive(this.menuObserver)) this.menuObserver.disconnect();
    clearTimeout(this.menuTimer);
  }

  addMenuRow() {
    const menu = this.doc.querySelector(".context-menu");
    const slider = menu?.querySelector(".row.slider");
    if (!slider || menu === this.previousMenu || menu.querySelector(".clipboard-image-default-font")) return;
    this.stopWatchingMenu();

    const row = this.doc.createElement("div");
    row.className = "row clipboard-image-default-font";
    row.style.cssText = "display:flex;align-items:center;gap:7px;white-space:nowrap;padding:3px 10px;";
    const label = this.doc.createElement("label");
    label.style.cssText = "display:flex;align-items:center;gap:6px;";
    const enabled = this.doc.createElement("input");
    enabled.type = "checkbox";
    enabled.checked = this.enabled;
    const value = this.doc.createElement("input");
    value.type = "number";
    value.min = "6";
    value.max = "192";
    value.step = "0.1";
    value.value = this.value.toFixed(1);
    value.setAttribute("aria-label", "默认字体大小数值");
    value.style.width = "5em";
    const saveValue = () => {
      const size = value.valueAsNumber;
      if (Number.isFinite(size) && size >= 6 && size <= 192) {
        Services.prefs.setStringPref(FONT_PREFERENCE + ".value", size.toFixed(1));
        this.applyDefault();
      }
      value.value = this.value.toFixed(1);
    };
    value.addEventListener("change", saveValue);
    row.addEventListener("keydown", event => {
      if (event.key === "Escape" || event.key === "Tab") return;
      event.stopPropagation();
      if (event.key === "Enter" && event.target === value) {
        event.preventDefault();
        saveValue();
      }
    });
    enabled.addEventListener("change", () => {
      Services.prefs.setBoolPref(FONT_PREFERENCE + ".enabled", enabled.checked);
      saveValue();
    });
    label.append(enabled, "默认字体大小：");
    row.append(label, value);
    slider.after(row);
    this.row = row;
  }

  destroy() {
    this.stopWatchingMenu();
    if (isLive(this.toolObserver)) this.toolObserver.disconnect();
    if (isLive(this.row)) this.row.remove();
  }
}

class ImageStore {
  constructor(path) {
    this.path = path;
    this.images = new Map();
    this.pageOrders = new Map();
    this.views = new Set();
    this.ready = this.load();
    this.idle = this.ready.catch(() => {});
  }

  async load() {
    if (!await IOUtils.exists(this.path)) return;
    const paths = await IOUtils.getChildren(this.path);
    for (const path of paths) {
      const name = PathUtils.filename(path);
      const orderFile = IMAGE_ORDER_PATTERN.exec(name);
      if (!orderFile && !(name.endsWith(".json") && IMAGE_ID_PATTERN.test(name.slice(0, -5)))) continue;
      try {
        const image = await IOUtils.readJSON(path);
        if (orderFile) {
          if (Array.isArray(image)) {
            const ids = image.filter(id => typeof id === "string" && IMAGE_ID_PATTERN.test(id));
            this.pageOrders.set(Number(orderFile[1]), new Map(ids.map((id, index) => [id, index])));
          }
          continue;
        }
        if (image.version === 1 && name === `${image.id}.json`
          && Number.isInteger(image.pageIndex) && image.pageIndex >= 0
          && Array.isArray(image.points) && image.points.length === 6
          && image.points.every(Number.isFinite)
          && typeof image.source === "string" && image.source.startsWith(PNG_PREFIX)) {
          if (!Number.isFinite(image.createdAt)) {
            const info = await IOUtils.stat(path).catch(() => null);
            image.createdAt = info?.lastModified ?? 0;
          }
          this.images.set(image.id, image);
        }
      } catch (error) {
        Zotero.logError(error);
      }
    }
    for (const [pageIndex, order] of this.pageOrders) {
      for (const id of order.keys()) {
        if (this.images.get(id)?.pageIndex !== pageIndex) order.delete(id);
      }
    }
    this.updateViews();
  }

  orderedImages(images) {
    return [...images].sort((a, b) => {
      if (a.pageIndex !== b.pageIndex) return a.pageIndex - b.pageIndex;
      const order = this.pageOrders.get(a.pageIndex);
      const indexA = order?.get(a.id) ?? Number.MAX_SAFE_INTEGER;
      const indexB = order?.get(b.id) ?? Number.MAX_SAFE_INTEGER;
      // Preserve the relative order of the old foreground and background images.
      return indexA - indexB
        || Number(a.behindText !== true) - Number(b.behindText !== true)
        || a.createdAt - b.createdAt || a.id.localeCompare(b.id);
    });
  }

  pageImageIDs(pageIndex) {
    const images = [...this.images.values()].filter(image => image.pageIndex === pageIndex);
    return this.orderedImages(images).map(image => image.id);
  }

  moveLayer(id, distance) {
    return this.queue(async () => {
      const image = this.images.get(id);
      if (!image) return null;
      const { pageIndex } = image;
      const visible = this.pageImageIDs(pageIndex);
      const index = visible.indexOf(id);
      const destination = clamp(index + distance, 0, visible.length - 1);
      if (destination === index) return null;

      // Keep the positions of recently deleted images available for undo.
      const current = this.pageOrders.get(pageIndex);
      const order = [...(current?.keys() ?? []), ...visible.filter(key => !current?.has(key))];
      const insertion = order.indexOf(visible[destination]);
      order.splice(order.indexOf(id), 1);
      order.splice(insertion, 0, id);
      const path = PathUtils.join(this.path, `image-order-${pageIndex}.json`);
      await IOUtils.writeUTF8(path, JSON.stringify(order), { tmpPath: `${path}.tmp` });
      this.pageOrders.set(pageIndex, new Map(order.map((key, position) => [key, position])));
      this.updateViews();
      return { position: destination + 1, count: visible.length };
    });
  }

  save(image) {
    return this.queue(async () => {
      await IOUtils.makeDirectory(this.path, { createAncestors: true });
      const path = PathUtils.join(this.path, `${image.id}.json`);
      await IOUtils.writeUTF8(path, JSON.stringify(image), { tmpPath: `${path}.tmp` });
      this.images.set(image.id, image);
      this.updateViews();
    });
  }

  remove(image) {
    return this.queue(async () => {
      await IOUtils.remove(PathUtils.join(this.path, `${image.id}.json`), { ignoreAbsent: true });
      this.images.delete(image.id);
      this.updateViews();
    });
  }

  queue(operation) {
    const done = this.idle.then(() => this.ready).then(operation);
    this.idle = done.catch(() => {});
    return done;
  }

  updateViews() {
    for (const view of this.views) view.scheduleRender();
  }
}

const IMAGE_STYLES = `
.clipboard-image-annotation-layer {
  position: absolute; inset: 0; pointer-events: none; overflow: hidden;
}
.clipboard-image-plane { position: absolute; inset: 0; pointer-events: none; z-index: 3; }
.clipboard-image-text-selections { position: absolute; inset: 0; z-index: 9; pointer-events: none; }
.clipboard-image-text-selection {
  position: absolute; outline: 2px dashed #6d95e0; outline-offset: -1px;
  --rotation-handle: calc(5px - 16px * var(--scale-factor));
}
.clipboard-image-text-selection > span,
.clipboard-image-text-selection[data-editable]::after {
  position: absolute; width: 8px; height: 8px; border-radius: 50%;
  background: #81b3ff; transform: translate(-50%, -50%);
}
.clipboard-image-text-selection[data-editable]::before {
  content: ""; position: absolute; left: calc(50% - 1px); width: 2px;
  top: min(0px, var(--rotation-handle));
  height: max(var(--rotation-handle), calc(-1 * var(--rotation-handle)));
  background: #6d95e0;
}
.clipboard-image-text-selection[data-editable]::after {
  content: ""; left: 50%; top: var(--rotation-handle);
}
.clipboard-image-stamp, .clipboard-image-selection {
  position: absolute; transform-origin: 0 0; user-select: none;
}
.clipboard-image-stamp > img { display: block; width: 100%; height: 100%; object-fit: fill; user-select: none; }
.clipboard-image-annotation-layer[data-editing] .clipboard-image-stamp {
  pointer-events: auto; cursor: move; touch-action: none;
}
[data-clipboard-image-dragging] #viewer .textLayer,
[data-clipboard-image-dragging] #viewer .textLayer * { user-select: none !important; }
.clipboard-image-selection {
  outline: 2px solid #3080ee; outline-offset: -2px;
  pointer-events: none; touch-action: none;
}
.clipboard-image-resize { display: none; position: absolute; transform: translate(-50%, -50%); }
.clipboard-image-selection:not([data-saving], [data-cropping]) > .clipboard-image-resize {
  display: block; pointer-events: auto;
}
.clipboard-image-resize {
  width: 9px; height: 9px; box-sizing: border-box;
  background: #3080ee; border: 1px solid white; border-radius: 2px;
}
.clipboard-image-resize::before { content: ""; position: absolute; inset: -3px; }
.clipboard-image-crop-mask {
  position: absolute; inset: 0; overflow: hidden; pointer-events: none;
}
.clipboard-image-crop-frame {
  position: absolute; box-sizing: border-box; pointer-events: auto; cursor: move;
  border: 1px solid #3080ee; box-shadow: 0 0 0 150vmax rgb(0 0 0 / 55%);
  background-image: linear-gradient(to right, transparent 33%, rgb(255 255 255 / 55%) 33%, rgb(255 255 255 / 55%) 34%, transparent 34%, transparent 66%, rgb(255 255 255 / 55%) 66%, rgb(255 255 255 / 55%) 67%, transparent 67%), linear-gradient(to bottom, transparent 33%, rgb(255 255 255 / 55%) 33%, rgb(255 255 255 / 55%) 34%, transparent 34%, transparent 66%, rgb(255 255 255 / 55%) 66%, rgb(255 255 255 / 55%) 67%, transparent 67%);
}
.clipboard-image-crop-frame > .clipboard-image-resize {
  display: block; width: 10px; height: 10px; border-radius: 0;
}
.clipboard-image-crop-frame > :is([data-handle="nw"], [data-handle="ne"], [data-handle="se"], [data-handle="sw"]) {
  background: transparent; border: 0 solid #3080ee;
}
.clipboard-image-crop-frame > [data-handle="nw"] { border-width: 3px 0 0 3px; transform: translate(-1px, -1px); }
.clipboard-image-crop-frame > [data-handle="ne"] { border-width: 3px 3px 0 0; transform: translate(calc(-100% + 1px), -1px); }
.clipboard-image-crop-frame > [data-handle="se"] { border-width: 0 3px 3px 0; transform: translate(calc(-100% + 1px), calc(-100% + 1px)); }
.clipboard-image-crop-frame > [data-handle="sw"] { border-width: 0 0 3px 3px; transform: translate(-1px, calc(-100% + 1px)); }
.clipboard-image-crop-frame > [data-handle="n"], .clipboard-image-crop-frame > [data-handle="s"] { height: 5px; }
.clipboard-image-crop-frame > [data-handle="e"], .clipboard-image-crop-frame > [data-handle="w"] { width: 5px; }
.clipboard-image-crop-actions {
  position: fixed; z-index: 10001; top: 12px; left: 50%; transform: translateX(-50%);
  display: flex; gap: 8px; padding: 6px; border-radius: 7px; background: #242831;
}
.clipboard-image-crop-actions > button {
  padding: 5px 10px; border: 1px solid #698097; border-radius: 4px;
  background: #303744; color: white; cursor: pointer; font: 13px sans-serif;
}
.clipboard-image-crop-actions > button:first-child { background: #1769cf; }
.clipboard-image-crop-actions > button:disabled { opacity: .55; cursor: default; }
}
.clipboard-image-status {
  position: fixed; top: 14px; left: 50%; transform: translateX(-50%); z-index: 10000;
  max-width: 90%; padding: 8px 12px; border-radius: 6px; background: #242831;
  color: white; font: 13px sans-serif; pointer-events: none;
}
`;

class PDFImageView {
  constructor(win, app, store, toolbar, nativeView) {
    this.win = win;
    this.doc = win.document;
    this.app = app;
    this.pdf = app.pdfDocument;
    this.store = store;
    this.toolbar = toolbar;
    this.nativeView = nativeView;
    this.layers = new Map();
    this.stampSources = new WeakMap();
    this.selection = this.doc.createElement("div");
    this.selection.className = "clipboard-image-selection";
    appendHandles(this.selection);
    this.previews = new Map();
    this.deletions = new Set();
    this.handlers = new win.AbortController();
    this.style = this.doc.createElement("style");
    this.style.textContent = IMAGE_STYLES;
    this.doc.head.append(this.style);
    this.scheduleRender = this.scheduleRender.bind(this);
    this.nativeRender = nativeView._render;
    this.nativeRenderHook = Components.utils.exportFunction(pageIndexes => {
      this.nativeRender.call(nativeView, pageIndexes);
      if (!this.toolbar.enabled && this.layers.size) this.scheduleRender();
    }, toolbar.reader._iframeWindow.wrappedJSObject);
    nativeView._render = this.nativeRenderHook;
    this.onViewportChange = () => {
      this.cancelDrag();
      this.scheduleRender();
    };
    for (const event of ["pagesinit", "pagerendered"]) app.eventBus.on(event, this.scheduleRender);
    for (const event of ["scalechanging", "rotationchanging"]) app.eventBus.on(event, this.onViewportChange);

    const listen = (type, handler) => win.addEventListener(type, handler, {
      signal: this.handlers.signal,
      capture: true,
    });
    listen("keydown", event => this.onKey(event));
    listen("paste", event => this.onPaste(event));
    listen("pointerdown", event => this.startDrag(event));
    listen("pointermove", event => this.moveDrag(event));
    listen("pointerup", event => this.finishDrag(event));
    listen("pointercancel", event => this.cancelPointer(event));
    listen("lostpointercapture", event => this.cancelPointer(event));
    this.imageContextMenu = Components.utils.exportFunction(event => this.openContextMenu(event), win);
    win.addEventListener("contextmenu", this.imageContextMenu, true);
    listen("mousedown", event => {
      if (!this.toolbar.enabled || event.button !== 0 || !event.target.closest?.(IMAGE_TARGET)) return;
      event.stopImmediatePropagation();
      event.preventDefault();
    });
    listen("selectstart", event => {
      if (!this.drag) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    });

    store.views.add(this);
    this.scheduleRender();
  }

  focus() {
    if (!isLive(this.win)) return;
    this.win.focus();
    this.doc.getElementById("viewerContainer")?.focus({ preventScroll: true });
  }

  modeChanged() {
    if (!this.toolbar.enabled) {
      this.cancelCrop();
      this.decoding = null;
      clearTimeout(this.clipboardTimer);
      this.selected = null;
      this.cancelDrag();
      this.clearStatus();
    }
    for (const layer of this.layers.values()) {
      layer.node.toggleAttribute("data-editing", this.toolbar.enabled);
    }
    this.scheduleRender();
  }

  onKey(event) {
    if (isTextField(event.target)) return;
    if ((event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey
      && event.key.toLowerCase() === "z" && !event.defaultPrevented && this.toolbar.history.undoImage()) {
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    if (!this.toolbar.enabled) return;
    if (this.selected && (event.ctrlKey || event.metaKey) && !event.altKey && ["[", "]", "{", "}"].includes(event.key)) {
      event.preventDefault();
      event.stopImmediatePropagation();
      const direction = event.key === "[" || event.key === "{" ? -1 : 1;
      if (!event.repeat) this.moveImageLayer(this.selected, direction * (event.shiftKey ? Infinity : 1));
      return;
    }
    if (this.selected && (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey
      && event.key.toLowerCase() === "x") {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (!event.repeat) this.cutImage(this.selected);
      return;
    }
    if (event.key === "Delete" && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && this.selected) {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (!event.repeat) this.deleteImage(this.selected);
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (this.drag) this.cancelDrag();
      else if (this.crop) this.cancelCrop();
      else this.toolbar.toggle(false);
      return;
    }
    if (event.key === "Enter" && this.crop) {
      event.preventDefault();
      event.stopImmediatePropagation();
      this.commitCrop();
      return;
    }
    const paste = (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey
      && !event.repeat && event.key.toLowerCase() === "v";
    if (!paste) return;
    clearTimeout(this.clipboardTimer);
    try {
      const image = readClipboardPNG();
      if (image) {
        event.preventDefault();
        event.stopImmediatePropagation();
        this.insertImage(image);
        return;
      }
    } catch (error) {
      if (error.message === "image-too-large") {
        event.preventDefault();
        event.stopImmediatePropagation();
        this.status("剪贴板图片超过 32 MB。");
        return;
      }
    }
    // Let Gecko dispatch its paste event for image formats the native PNG reader could not access.
    this.clipboardTimer = setTimeout(() => {
      if (this.toolbar.enabled) this.status("剪贴板里没有可粘贴的图片，请先复制截图。");
    }, 350);
  }

  onPaste(event) {
    if (!this.toolbar.enabled || isTextField(event.target)) return;
    const files = event.clipboardData?.files;
    for (let index = 0; index < (files?.length ?? 0); index++) {
      const image = files.item(index);
      if (!image || !/^image\/(png|jpeg|gif|webp|bmp|x-ms-bmp)$/.test(image.type)) continue;
      event.preventDefault();
      event.stopImmediatePropagation();
      clearTimeout(this.clipboardTimer);
      this.insertImage(image);
      return;
    }
  }

  insertImage(blob) {
    if (!this.toolbar.importButton.disabled) return this.insertImages([blob]);
  }

  async insertImages(sources, local = false) {
    if (!sources.length) return;
    this.clearStatus();
    const pageIndex = this.app.pdfViewer.currentPageNumber - 1;
    const page = this.app.pdfViewer.getPageView(pageIndex);
    const region = visiblePageRegion(page, this.doc.getElementById("viewerContainer"));
    if (!region) {
      this.status("PDF 页面正在加载，请稍后重试。");
      return;
    }
    const { viewport } = page;
    const request = {};
    this.decoding = request;
    const columns = Math.ceil(Math.sqrt(sources.length));
    const rows = Math.ceil(sources.length / columns);
    const [left, top, right, bottom] = region;
    const cellWidth = (right - left) / columns;
    const cellHeight = (bottom - top) / rows;
    let lastID;
    let inserted = 0;
    let tooLarge = 0;
    try {
      for (const [index, source] of sources.entries()) {
        if (this.decoding !== request) return;
        try {
          const blob = local ? await File.createFromFileName(source) : source;
          if (blob.size > MAX_IMAGE_BYTES) {
            tooLarge++;
            continue;
          }
          const data = await blobDataURL(blob);
          if (this.decoding !== request) return;
          const image = this.doc.createElement("img");
          image.src = data;
          await image.decode();
          if (this.decoding !== request) return;
          const scale = Math.min(1, MAX_IMAGE_SIDE / Math.max(image.naturalWidth, image.naturalHeight));
          const canvas = this.doc.createElement("canvas");
          canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
          canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
          canvas.getContext("2d").drawImage(image, 0, 0, canvas.width, canvas.height);

          const x = left + index % columns * cellWidth;
          const y = top + Math.floor(index / columns) * cellHeight;
          const points = centeredImagePoints(viewport, [x, y, x + cellWidth, y + cellHeight],
            canvas.width / canvas.height, sources.length === 1 ? 0.4 : 0.88);
          const record = {
            version: 1, id: crypto.randomUUID(), pageIndex, createdAt: Date.now(), behindText: true,
            points, source: canvas.toDataURL("image/png"),
          };
          if (await this.persist(record, local ? "" : "图片批注保存失败，请重试。")) {
            lastID = record.id;
            inserted++;
          }
        } catch (error) {
          if (!local && this.decoding === request) this.status("无法读取剪贴板图片。");
        }
      }
      if (this.decoding !== request) return;
      if (lastID) {
        this.clearPDFTextSelection();
        this.cancelCrop();
        this.selectImage(lastID);
      }
      if (local && inserted < sources.length) {
        const oversized = tooLarge ? `（其中 ${tooLarge} 张超过 32 MB）` : "";
        this.status(`已插入 ${inserted} 张，${sources.length - inserted} 张未插入${oversized}。`);
      } else if (!local && tooLarge) {
        this.status("剪贴板图片超过 32 MB。");
      }
    } finally {
      if (this.decoding === request) this.decoding = null;
    }
  }

  startDrag(event) {
    if (!this.toolbar.enabled || event.button !== 0 || this.drag || this.crop?.saving) return;
    const target = event.target.closest?.(IMAGE_TARGET);
    if (!target) {
      if (!this.crop) this.selected = null;
      this.scheduleRender();
      return;
    }
    event.stopImmediatePropagation();
    event.preventDefault();
    const id = target.dataset.imageId;
    if (this.deletions.has(id)) return;
    const image = this.previews.get(id) ?? this.store.images.get(id);
    if (!image) return;
    const page = this.app.pdfViewer.getPageView(image.pageIndex);
    if (!page?.div.clientWidth || !page.div.clientHeight) return;
    if (this.crop?.image.id !== id) this.cancelCrop();
    if (this.crop && !event.target.closest(".clipboard-image-crop-frame")) return;
    this.selectImage(id);
    this.focus();
    this.clearPDFTextSelection();
    this.doc.documentElement.setAttribute("data-clipboard-image-dragging", "");
    this.drag = {
      target,
      image,
      page,
      pointer: event.pointerId,
      origin: clientToViewport(page, event.clientX, event.clientY),
      points: image.points,
      handle: event.target.closest(".clipboard-image-resize")?.dataset.handle,
      cropBounds: this.crop?.bounds,
    };
    if (event.isTrusted) target.setPointerCapture(event.pointerId);
    this.scheduleRender();
  }

  moveDrag(event) {
    const drag = this.drag;
    if (!drag || event.pointerId !== drag.pointer) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    const { viewport } = drag.page;
    const [x, y] = clientToViewport(drag.page, event.clientX, event.clientY);
    const bounds = projectedPoints(viewport, drag.image.points);
    if (drag.cropBounds && this.crop) {
      const [u, v] = imageLocalPoint(bounds, x, y);
      const [startU, startV] = imageLocalPoint(bounds, ...drag.origin);
      this.crop.bounds = draggedCropBounds(drag.cropBounds, drag.handle, u - startU, v - startV);
      this.syncCrop();
      return;
    }
    const dx = x - drag.origin[0];
    const dy = y - drag.origin[1];
    const moved = drag.handle ? resizedPoints(bounds, dx, dy, viewport, drag.handle) : movedPoints(bounds, dx, dy, viewport);
    drag.points = pdfPoints(viewport, moved);
    this.scheduleRender();
  }

  finishDrag(event) {
    const drag = this.drag;
    if (!drag || event.pointerId !== drag.pointer) return;
    this.moveDrag(event);
    this.cancelDrag();
    if (!drag.cropBounds && drag.points.some((point, index) => Math.abs(point - drag.image.points[index]) > 0.01)) {
      this.persist({ ...drag.image, points: drag.points }, "图片位置保存失败。");
    }
  }

  selectImage(id) {
    this.selected = id;
    const reader = this.toolbar.reader._internalReader;
    if (id && reader?._state.selectedAnnotationIDs.length) {
      reader.setSelectedAnnotations(Components.utils.cloneInto([], this.toolbar.reader._iframeWindow));
    }
    this.scheduleRender();
  }

  cancelPointer(event) {
    if (this.drag?.pointer === event.pointerId) this.cancelDrag();
  }

  cancelDrag() {
    const drag = this.drag;
    if (!drag) return;
    this.drag = null;
    if (isLive(this.doc)) this.doc.documentElement.removeAttribute("data-clipboard-image-dragging");
    this.clearPDFTextSelection();
    if (isLive(drag.target) && drag.target.hasPointerCapture(drag.pointer)) {
      drag.target.releasePointerCapture(drag.pointer);
    }
    this.scheduleRender();
  }

  cutImage(id) {
    const image = this.previews.get(id) ?? this.store.images.get(id);
    if (!image || this.deletions.has(id) || this.crop?.saving) return;
    try {
      writeClipboardPNG(image.source);
    } catch (error) {
      this.failed(error, "无法将图片写入剪贴板，原图片已保留。");
      return;
    }
    this.deleteImage(id);
  }

  deleteImage(id) {
    const image = this.previews.get(id) ?? this.store.images.get(id);
    if (!image || this.deletions.has(id)) return;
    if (this.drag?.image.id === id) this.cancelDrag();
    if (this.crop?.image.id === id) this.cancelCrop();
    if (this.selected === id) this.selected = null;
    this.deletions.add(id);
    this.scheduleRender();
    const restore = async () => {
      await this.store.save(image);
      if (!this.destroyed && this.toolbar.enabled && !this.selected) this.selectImage(id);
    };
    this.toolbar.history.track(this.store.remove(image), restore,
      error => this.failed(error, "图片删除或恢复失败。"))
      .finally(() => {
        this.deletions.delete(id);
        this.scheduleRender();
      });
  }

  beginCrop(image) {
    if (this.deletions.has(image.id) || this.previews.has(image.id)) return;
    this.cancelCrop();
    if (!this.toolbar.enabled) this.toolbar.toggle(true);
    this.focus();
    this.selectImage(image.id);

    const mask = this.doc.createElement("div");
    mask.className = "clipboard-image-crop-mask";
    const frame = this.doc.createElement("div");
    frame.className = "clipboard-image-crop-frame";
    appendHandles(frame);
    mask.append(frame);
    const actions = this.doc.createElement("div");
    actions.className = "clipboard-image-crop-actions";
    const apply = this.doc.createElement("button");
    apply.type = "button";
    apply.textContent = "确认裁剪";
    apply.addEventListener("click", () => this.commitCrop());
    const cancel = this.doc.createElement("button");
    cancel.type = "button";
    cancel.textContent = "取消";
    cancel.addEventListener("click", () => { this.cancelCrop(); this.focus(); });
    actions.append(apply, cancel);
    this.crop = { image, frame, mask, actions, apply, bounds: [0, 0, 1, 1] };
    this.doc.body.append(actions);
    this.scheduleRender();
  }

  syncCrop() {
    const crop = this.crop;
    if (!crop || crop.image.id !== this.selection.dataset.imageId) return;
    if (crop.mask.parentNode !== this.selection) this.selection.append(crop.mask);
    const [left, top, right, bottom] = crop.bounds;
    Object.assign(crop.frame.style, {
      left: left * 100 + "%",
      top: top * 100 + "%",
      width: (right - left) * 100 + "%",
      height: (bottom - top) * 100 + "%",
    });
    crop.apply.disabled = crop.saving || crop.bounds.every((value, index) => value === (index < 2 ? 0 : 1));
  }

  cancelCrop() {
    const crop = this.crop;
    if (!crop) return;
    if (this.drag?.cropBounds) this.cancelDrag();
    this.crop = null;
    if (isLive(crop.mask)) crop.mask.remove();
    if (isLive(crop.actions)) crop.actions.remove();
    this.scheduleRender();
  }

  async commitCrop() {
    const crop = this.crop;
    if (!crop || crop.saving || crop.bounds.every((value, index) => value === (index < 2 ? 0 : 1))) return;
    const { image, bounds } = crop;
    crop.saving = true;
    crop.apply.disabled = true;
    try {
      const bitmap = this.doc.createElement("img");
      bitmap.src = image.source;
      await bitmap.decode();
      if (this.crop !== crop) return;
      const { naturalWidth: w, naturalHeight: h } = bitmap;
      const x = Math.floor(bounds[0] * w);
      const y = Math.floor(bounds[1] * h);
      const right = Math.min(w, Math.ceil(bounds[2] * w));
      const bottom = Math.min(h, Math.ceil(bounds[3] * h));
      if (x === 0 && y === 0 && right === w && bottom === h) {
        this.cancelCrop();
        return;
      }
      const canvas = this.doc.createElement("canvas");
      canvas.width = right - x;
      canvas.height = bottom - y;
      canvas.getContext("2d").drawImage(bitmap, x, y, canvas.width, canvas.height, 0, 0, canvas.width, canvas.height);
      const points = croppedImagePoints(image.points, [x / w, y / h, right / w, bottom / h]);
      const cropped = { ...image, points, source: canvas.toDataURL("image/png") };
      this.cancelCrop();
      this.selectImage(image.id);
      this.focus();
      this.previews.set(image.id, cropped);
      await this.toolbar.history.track(this.store.save(cropped), () => this.store.save(image),
        error => this.failed(error, "图片裁剪或撤销失败。"));
      if (this.previews.get(image.id) === cropped) this.previews.delete(image.id);
      this.scheduleRender();
    } catch (error) {
      this.cancelCrop();
      this.failed(error, "无法裁剪这张图片。");
    }
  }

  clearPDFTextSelection() {
    if (!isLive(this.win) || !isLive(this.nativeView) || this.nativeView._destroyed) return;
    this.win.getSelection()?.removeAllRanges();
    this.nativeView._setSelectionRanges();
    this.nativeView._render();
  }

  openContextMenu(event) {
    this.textMenuRequest = null;
    if (event.button !== 2 || isTextField(event.target)) return;
    // Zotero's text annotation elements can be pointer-transparent until edited.
    const position = this.nativeView.pointerEventToPosition(event);
    if (position && this.nativeView.getSelectableAnnotations(position)?.length) return;

    const { left, top } = this.nativeView._iframe.getBoundingClientRect();
    const x = left + event.clientX;
    const y = top + event.clientY;
    const target = this.imageTargetAt(event);
    if (!target) {
      if (!position || this.nativeView._readOnly || event.mozInputSource === 6
          || event.target.closest?.(".textLayer span, a")
          || this.nativeView._selectionRanges.some(range => !range.collapsed)
          || this.nativeView._getSelectableOverlay(position)) return;
      this.textMenuRequest = { x, y, position };
      if (this.nativeView._pdfPages[position.pageIndex]?.chars?.length) return;
      // An empty or scanned page has no searchable words for the native click handler.
      event.preventDefault();
      event.stopImmediatePropagation();
      this.nativeView._pointerDownTriggered = false;
      this.nativeView._onOpenViewContextMenu(Components.utils.cloneInto({ x, y }, this.toolbar.reader._iframeWindow));
      return;
    }

    const items = this.imageMenuItems(target.dataset.imageId);
    if (!items) return;

    // An image menu does not need Zotero to look up text at the click position.
    event.preventDefault();
    event.stopImmediatePropagation();
    this.nativeView._pointerDownTriggered = false;
    this.toolbar.reader._openContextMenu({
      x, y,
      itemGroups: [items],
    }).catch(error => this.failed(error, "无法打开图片菜单。"));
  }

  addTextAt(position) {
    if (this.destroyed || this.nativeView._readOnly || this.crop?.saving) return;
    const page = this.app.pdfViewer.getPageView(position.pageIndex);
    if (!page?.div.isConnected || !page.pdfPage) return;
    const [x, y] = position.rects[0];
    const [viewX, viewY] = page.viewport.convertToViewportPoint(x, y);
    const rect = page.div.getBoundingClientRect();
    const clientX = rect.left + viewX - page.div.scrollLeft;
    const clientY = rect.top + viewY - page.div.scrollTop;
    const target = this.doc.elementFromPoint(clientX, clientY);
    if (Number(target?.closest(".page")?.dataset.pageNumber) !== position.pageIndex + 1) return;

    if (this.toolbar.enabled) this.toolbar.toggle(false);
    const reader = this.toolbar.reader;
    this.toolbar.textSize.prepare();
    reader._internalReader.setTool(Components.utils.cloneInto({ type: "text" }, reader._iframeWindow));
    this.toolbar.textSize.applyDefault();
    this.focus();
    // Use the text tool's placement path, including Zotero's sort index, selection and editor focus.
    const init = { bubbles: true, cancelable: true, clientX, clientY, button: 0, detail: 1 };
    target.dispatchEvent(new this.win.MouseEvent("mousedown", Components.utils.cloneInto({ ...init, buttons: 1 }, this.win)));
    target.dispatchEvent(new this.win.PointerEvent("pointerup", Components.utils.cloneInto({ ...init, pointerType: "mouse" }, this.win)));
  }

  imageTargetAt({ target, clientX: x, clientY: y }) {
    const imageTarget = target?.closest?.(IMAGE_TARGET);
    if (imageTarget || this.toolbar.enabled) return imageTarget;

    // In viewing mode, the image layer allows pointer events to reach the page.
    const page = target?.closest?.("#viewer .page");
    const layer = this.layers.get(Number(page?.dataset.pageNumber) - 1);
    if (!layer?.node.isConnected || !containsPoint(layer.node.getBoundingClientRect(), x, y)) return;
    return [...layer.images.values()]
      .filter(stamp => containsPoint(stamp.getBoundingClientRect(), x, y))
      .sort((a, b) => Number(b.style.zIndex) - Number(a.style.zIndex))[0];
  }

  async moveImageLayer(id, distance) {
    try {
      const result = await this.store.moveLayer(id, distance);
      if (result) this.status(`图片层级 ${result.position}/${result.count}（由底到顶）`);
    } catch (error) {
      this.failed(error, "图片层级保存失败。");
    }
  }

  imageMenuItems(id) {
    const image = this.previews.get(id) ?? this.store.images.get(id);
    if (!image || this.deletions.has(id)) return;
    if (this.toolbar.enabled) {
      if (this.crop?.image.id !== id) this.cancelCrop();
      this.selectImage(image.id);
    }
    const ids = this.store.pageImageIDs(image.pageIndex);
    const index = ids.indexOf(id);
    const layerCommands = [
      ["上移一层", 1], ["下移一层", -1],
      ["置于顶层", Infinity], ["置于底层", -Infinity],
    ].map(([label, distance]) => ({
      label,
      disabled: index < 0 || index === clamp(index + distance, 0, ids.length - 1),
      persistent: true,
      onCommand: () => this.moveImageLayer(id, distance),
    }));
    return [{
      label: "添加至笔记",
      disabled: !this.noteEditor(),
      persistent: true,
      onCommand: () => this.addImageToNote(image),
    }, {
      label: "图片层级",
      groups: [layerCommands],
      persistent: true,
    }, {
      label: "裁剪图片…",
      disabled: this.previews.has(id),
      persistent: true,
      onCommand: () => this.beginCrop(image),
    }, {
      label: "删除图片",
      onCommand: () => this.deleteImage(id),
    }];
  }

  noteEditor() {
    const editor = this.toolbar.reader._window.ZoteroContextPane?.activeEditor?.getCurrentInstance();
    return editor && !editor._readOnly && !editor._filesReadOnly ? editor : null;
  }

  async addImageToNote(image) {
    const editor = this.noteEditor();
    if (!editor) return;
    const [x, y, rx, ry, bx, by] = image.points;
    const xs = [x, rx, bx, rx + bx - x];
    const ys = [y, ry, by, ry + by - y];
    const annotation = {
      type: "image",
      attachmentItemID: this.toolbar.reader.itemID,
      pageLabel: this.nativeView._getPageLabel(image.pageIndex, true) ?? String(image.pageIndex + 1),
      position: { pageIndex: image.pageIndex, rects: [[Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]] },
      image: image.source,
    };
    try {
      editor.focus();
      await editor._ensureNoteCreated();
      const annotations = [annotation];
      await editor.importImages(annotations);
      if (!annotation.imageAttachmentKey) throw new Error("Zotero did not embed the image");
      const { html } = Zotero.EditorInstanceUtilities.serializeAnnotations(annotations);
      // An explicit end position also works in a newly opened, empty note.
      editor._postMessage({ action: "insertHTML", pos: -1, html });
    } catch (error) {
      this.failed(error, "图片未能添加至当前笔记。");
    }
  }

  persist(image, errorMessage) {
    this.previews.set(image.id, image);
    this.scheduleRender();
    return this.store.save(image)
      .then(() => true, error => {
        if (errorMessage) this.failed(error, errorMessage);
        else Zotero.logError(error);
        return false;
      })
      .finally(() => {
        if (this.previews.get(image.id) === image) this.previews.delete(image.id);
        this.scheduleRender();
      });
  }

  clearStatus() {
    if (isLive(this.message)) this.message.remove();
    this.message = null;
    clearTimeout(this.messageTimer);
  }

  status(text) {
    if (this.destroyed || !isLive(this.doc)) return;
    this.clearStatus();
    const message = this.doc.createElement("div");
    message.className = "clipboard-image-status";
    message.setAttribute("role", "status");
    message.textContent = text;
    this.doc.body.append(message);
    this.message = message;
    this.messageTimer = setTimeout(() => this.clearStatus(), 3000);
  }

  failed(error, text) {
    Zotero.logError(error);
    this.status(text);
  }

  scheduleRender() {
    if (this.frame !== undefined || this.destroyed || !isLive(this.win)) return;
    this.frame = this.win.requestAnimationFrame(() => {
      this.frame = undefined;
      this.render();
    });
  }

  render() {
    const images = new Map(this.store.images);
    for (const [id, image] of this.previews) images.set(id, image);
    for (const id of this.deletions) images.delete(id);
    const ordered = this.store.orderedImages(images.values());
    const rendered = new Set();
    let selectionRendered = false;
    for (const image of ordered) {
      const view = this.app.pdfViewer.getPageView(image.pageIndex);
      const page = view?.div;
      if (!page?.isConnected || !view.pdfPage || !page.clientWidth || !page.clientHeight) continue;
      const layer = this.getLayer(image.pageIndex, page);
      let stamp = layer.images.get(image.id);
      if (!stamp) {
        stamp = this.createStamp(image);
        layer.images.set(image.id, stamp);
      }
      if (this.stampSources.get(stamp) !== image.source) {
        stamp.firstElementChild.src = image.source;
        this.stampSources.set(stamp, image.source);
      }
      if (stamp.parentNode !== layer.plane) layer.plane.append(stamp);
      const points = this.drag?.image.id === image.id ? this.drag.points : image.points;
      positionStamp(stamp, view, points);
      const selected = this.toolbar.enabled && this.selected === image.id;
      stamp.style.zIndex = rendered.size + 1;
      stamp.toggleAttribute("data-selected", selected);
      if (selected) {
        const selection = this.selection;
        selection.dataset.imageId = image.id;
        selection.style.zIndex = ordered.length + 1;
        selection.toggleAttribute("data-saving", this.previews.has(image.id));
        selection.toggleAttribute("data-cropping", this.crop?.image.id === image.id);
        positionStamp(selection, view, points);
        if (selection.parentNode !== layer.plane) layer.plane.append(selection);
        this.syncCrop();
        selectionRendered = true;
      }
      rendered.add(image.id);
    }
    if (!selectionRendered) this.selection.remove();
    for (const [index, layer] of this.layers) {
      for (const [id, stamp] of layer.images) {
        if (rendered.has(id)) continue;
        stamp.remove();
        layer.images.delete(id);
      }
      if (layer.images.size) continue;
      layer.node.remove();
      this.layers.delete(index);
    }
    this.renderTextSelections();
  }

  renderTextSelections() {
    if (!this.layers.size) return;
    const selections = this.toolbar.enabled ? [] : this.nativeView.getSelectedAnnotations();
    const textIDs = new Set(selections.filter(annotation => annotation.type === "text")
      .map(annotation => annotation.id));
    for (const { node, images, textSelections } of this.layers.values()) {
      const layer = textIDs.size && node.parentElement.querySelector(":scope > .customAnnotationLayer");
      const frames = [];
      for (const textarea of layer?.children ?? []) {
        if (!textarea.matches("textarea.textAnnotation") || !textIDs.has(textarea.dataset.id)) continue;
        const frame = this.doc.createElement("div");
        frame.className = "clipboard-image-text-selection";
        const { left, top, width, height, transform } = textarea.style;
        Object.assign(frame.style, {
          left: `calc(${left} - 5px)`,
          top: `calc(${top} - 5px)`,
          width: `calc(${width} + 10px)`,
          height: `calc(${height} + 10px)`,
          transform,
        });
        if (!textarea.disabled) {
          frame.setAttribute("data-editable", "");
          for (const handle of ["nw", "ne", "e", "se", "sw", "w"]) {
            const [x, y] = HANDLES[handle];
            const dot = this.doc.createElement("span");
            dot.style.left = x * 100 + "%";
            dot.style.top = y * 100 + "%";
            frame.append(dot);
          }
        }
        frames.push(frame);
      }
      if (frames.length) {
        // Native controls are already visible outside the images.
        const origin = node.getBoundingClientRect();
        const path = [...images.values()].map(stamp => {
          const rect = stamp.getBoundingClientRect();
          const x = rect.left - origin.left;
          const y = rect.top - origin.top;
          return `M${x} ${y}h${rect.width}v${rect.height}h${-rect.width}Z`;
        }).join(" ");
        textSelections.style.clipPath = `path("${path}")`;
      }
      if (frames.length || textSelections.firstChild) textSelections.replaceChildren(...frames);
    }
  }

  getLayer(index, page) {
    let layer = this.layers.get(index);
    if (layer?.node.parentNode === page) return layer;
    layer?.node.remove();
    const node = this.doc.createElement("div");
    node.className = LAYER;
    node.toggleAttribute("data-editing", this.toolbar.enabled);
    const plane = this.doc.createElement("div");
    plane.className = "clipboard-image-plane";
    const textSelections = this.doc.createElement("div");
    textSelections.className = "clipboard-image-text-selections";
    textSelections.setAttribute("aria-hidden", "true");
    node.append(plane, textSelections);
    // Share the native text plane's stacking level, with native text painted later.
    page.insertBefore(node, page.querySelector(":scope > .customAnnotationLayer"));
    layer = { node, plane, textSelections, images: new Map() };
    this.layers.set(index, layer);
    return layer;
  }

  createStamp({ id }) {
    const stamp = this.doc.createElement("div");
    stamp.className = "clipboard-image-stamp";
    stamp.dataset.imageId = id;
    const picture = this.doc.createElement("img");
    picture.alt = "PDF 图片批注";
    picture.draggable = false;
    stamp.append(picture);
    return stamp;
  }

  destroy() {
    this.destroyed = true;
    if (isLive(this.win)) this.win.removeEventListener("contextmenu", this.imageContextMenu, true);
    if (isLive(this.nativeView) && this.nativeView._render === this.nativeRenderHook) {
      this.nativeView._render = this.nativeRender;
    }
    this.cancelCrop();
    this.store.views.delete(this);
    this.decoding = null;
    clearTimeout(this.clipboardTimer);
    this.cancelDrag();
    this.clearStatus();
    if (isLive(this.handlers)) this.handlers.abort();
    if (this.frame !== undefined && isLive(this.win)) this.win.cancelAnimationFrame(this.frame);
    if (isLive(this.app)) {
      for (const event of ["pagesinit", "pagerendered"]) this.app.eventBus.off(event, this.scheduleRender);
      for (const event of ["scalechanging", "rotationchanging"]) this.app.eventBus.off(event, this.onViewportChange);
    }
    for (const { node } of this.layers.values()) {
      if (isLive(node)) node.remove();
    }
    if (isLive(this.style)) this.style.remove();
    this.layers.clear();
  }
}

function pictureIcon(doc) {
  const icon = doc.createElement("span");
  icon.setAttribute("aria-hidden", "true");
  icon.style.cssText = "position:relative;display:block;width:19px;height:16px;box-sizing:border-box;"
    + "border:1.6px solid currentColor;border-radius:2px;";
  const sun = doc.createElement("span");
  sun.style.cssText = "position:absolute;top:2px;left:3px;width:3px;height:3px;"
    + "border-radius:50%;background:currentColor;";
  const hills = doc.createElement("span");
  hills.style.cssText = "position:absolute;inset:4px 1px 1px;background:currentColor;"
    + "clip-path:polygon(0% 100%, 32% 43%, 48% 66%, 70% 8%, 100% 100%);";
  icon.append(sun, hills);
  return icon;
}

function appendHandles(node) {
  const cursors = { nw: "nwse", n: "ns", ne: "nesw", e: "ew", se: "nwse", s: "ns", sw: "nesw", w: "ew" };
  for (const [direction, [x, y]] of Object.entries(HANDLES)) {
    const handle = node.ownerDocument.createElement("span");
    handle.className = "clipboard-image-resize";
    handle.dataset.handle = direction;
    handle.setAttribute("aria-hidden", "true");
    handle.style.cssText = `left:${x * 100}%;top:${y * 100}%;cursor:${cursors[direction]}-resize;`;
    node.append(handle);
  }
}

function isLive(object) {
  return object && !Components.utils.isDeadWrapper(object);
}

function containsPoint(rect, x, y) {
  return x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom;
}

function visiblePageRegion(page, container) {
  const node = page?.div;
  if (!page?.pdfPage || !node.clientWidth || !node.clientHeight || !container) return null;
  const pageRect = node.getBoundingClientRect();
  const viewerRect = container.getBoundingClientRect();
  const left = Math.max(pageRect.left + node.clientLeft, viewerRect.left);
  const top = Math.max(pageRect.top + node.clientTop, viewerRect.top);
  const right = Math.min(pageRect.left + node.clientLeft + node.clientWidth, viewerRect.right);
  const bottom = Math.min(pageRect.top + node.clientTop + node.clientHeight, viewerRect.bottom);
  if (right <= left || bottom <= top) return null;
  return [...clientToViewport(page, left, top), ...clientToViewport(page, right, bottom)];
}

function clientToViewport(page, clientX, clientY) {
  const { div, viewport } = page;
  const rect = div.getBoundingClientRect();
  return [
    (clientX - rect.left - div.clientLeft) * viewport.width / div.clientWidth,
    (clientY - rect.top - div.clientTop) * viewport.height / div.clientHeight,
  ];
}

function centeredImagePoints(viewport, [left, top, right, bottom], ratio, fraction) {
  const width = Math.min((right - left) * fraction, (bottom - top) * fraction * ratio);
  const height = width / ratio;
  const x = (left + right - width) / 2;
  const y = (top + bottom - height) / 2;
  return pdfPoints(viewport, [x, y, x + width, y, x, y + height]);
}

function projectedPoints(viewport, [x, y, rightX, rightY, bottomX, bottomY]) {
  return [
    ...viewport.convertToViewportPoint(x, y),
    ...viewport.convertToViewportPoint(rightX, rightY),
    ...viewport.convertToViewportPoint(bottomX, bottomY),
  ];
}

function pdfPoints(viewport, [x, y, rightX, rightY, bottomX, bottomY]) {
  return [
    ...viewport.convertToPdfPoint(x, y),
    ...viewport.convertToPdfPoint(rightX, rightY),
    ...viewport.convertToPdfPoint(bottomX, bottomY),
  ];
}

function positionStamp(stamp, { div, viewport }, points) {
  const [x, y, rightX, rightY, bottomX, bottomY] = projectedPoints(viewport, points);
  const sx = div.clientWidth / viewport.width;
  const sy = div.clientHeight / viewport.height;
  const ax = (rightX - x) * sx;
  const ay = (rightY - y) * sy;
  const bx = (bottomX - x) * sx;
  const by = (bottomY - y) * sy;
  const width = Math.hypot(ax, ay);
  const height = Math.hypot(bx, by);
  if (!width || !height) return;
  Object.assign(stamp.style, {
    left: x * sx + "px",
    top: y * sy + "px",
    width: width + "px",
    height: height + "px",
    transform: "matrix(" + [ax / width, ay / width, bx / height, by / height, 0, 0].join(",") + ")",
  });
}

function movedPoints([x, y, rx, ry, bx, by], dx, dy, viewport) {
  const xs = [x, rx, bx, rx + bx - x];
  const ys = [y, ry, by, ry + by - y];
  dx = clamp(dx, -Math.min(...xs), viewport.width - Math.max(...xs));
  dy = clamp(dy, -Math.min(...ys), viewport.height - Math.max(...ys));
  return [x + dx, y + dy, rx + dx, ry + dy, bx + dx, by + dy];
}

function resizedPoints(points, dx, dy, viewport, handle) {
  const [x, y, rx, ry, bx, by] = points;
  const [u, v] = HANDLES[handle];
  const right = [rx - x, ry - y];
  const down = [bx - x, by - y];
  const axis = (u, v) => [u * right[0] + v * down[0], u * right[1] + v * down[1]];
  const [axisX, axisY] = axis(2 * u - 1, 2 * v - 1);
  const axisLengthSquared = axisX ** 2 + axisY ** 2;
  if (!axisLengthSquared) return points;

  const corners = [[0, 0], [1, 0], [0, 1], [1, 1]].map(([a, b]) => {
    const [offsetX, offsetY] = axis(a, b);
    // A midpoint handle leaves the perpendicular image dimension unchanged.
    const [moveX, moveY] = axis(u === 0.5 ? 0 : a - (1 - u), v === 0.5 ? 0 : b - (1 - v));
    return [x + offsetX, y + offsetY, moveX, moveY];
  });
  const limit = (position, delta, size) => {
    if (delta > 0) return (size - position) / delta;
    if (delta < 0) return -position / delta;
    return Infinity;
  };
  const maximum = Math.min(...corners.flatMap(([x, y, moveX, moveY]) => [
    limit(x, moveX, viewport.width), limit(y, moveY, viewport.height),
  ]));
  const resizedLength = Math.max(u === 0.5 ? 0 : Math.hypot(...right), v === 0.5 ? 0 : Math.hypot(...down));
  const minimum = Math.min(maximum, Math.min(1, 24 / resizedLength) - 1);
  const change = clamp((dx * axisX + dy * axisY) / axisLengthSquared, minimum, maximum);
  return corners.slice(0, 3).flatMap(([x, y, moveX, moveY]) => [x + moveX * change, y + moveY * change]);
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(value, max));
}

function imageLocalPoint([x, y, rx, ry, bx, by], px, py) {
  const ax = rx - x, ay = ry - y;
  const cx = bx - x, cy = by - y;
  const determinant = ax * cy - ay * cx;
  return [((px - x) * cy - (py - y) * cx) / determinant,
    (ax * (py - y) - ay * (px - x)) / determinant];
}

function draggedCropBounds([left, top, right, bottom], handle, dx, dy) {
  if (!handle) {
    dx = clamp(dx, -left, 1 - right);
    dy = clamp(dy, -top, 1 - bottom);
    return [left + dx, top + dy, right + dx, bottom + dy];
  }
  const [x, y] = HANDLES[handle];
  const minimum = 0.025;
  if (x === 0) left = clamp(left + dx, 0, right - minimum);
  if (x === 1) right = clamp(right + dx, left + minimum, 1);
  if (y === 0) top = clamp(top + dy, 0, bottom - minimum);
  if (y === 1) bottom = clamp(bottom + dy, top + minimum, 1);
  return [left, top, right, bottom];
}

function croppedImagePoints(points, [u, v, maxU, maxV]) {
  const [x, y, rx, ry, bx, by] = points;
  const at = (left, top) => [x + left * (rx - x) + top * (bx - x), y + left * (ry - y) + top * (by - y)];
  return [...at(u, v), ...at(maxU, v), ...at(u, maxV)];
}

function isTextField(target) {
  return target?.isContentEditable || target?.closest?.("input, textarea, select");
}

function writeClipboardPNG(source) {
  const { classes: Cc, interfaces: Ci } = Components;
  const mime = "image/png";
  const flavor = "application/x-moz-nativeimage";
  const bytes = Uint8Array.fromBase64(source.slice(PNG_PREFIX.length));
  const tools = Cc["@mozilla.org/image/tools;1"].getService(Ci.imgITools);
  const image = tools.decodeImageFromArrayBuffer(bytes.buffer, mime);
  const transferable = Cc["@mozilla.org/widget/transferable;1"].createInstance(Ci.nsITransferable);
  transferable.init(null);
  transferable.addDataFlavor(flavor);
  transferable.setTransferData(flavor, image);
  const clipboard = Services.clipboard;
  const type = clipboard.kGlobalClipboard;
  clipboard.setData(transferable, null, type);
  if (!clipboard.hasDataMatchingFlavors([mime], type)) throw new Error("clipboard-image-unavailable");
}

function readClipboardPNG() {
  const { classes: Cc, interfaces: Ci } = Components;
  const clipboard = Services.clipboard;
  const flavor = "image/png";
  const type = clipboard.kGlobalClipboard;
  if (!clipboard.hasDataMatchingFlavors([flavor], type)) return null;

  const transferable = Cc["@mozilla.org/widget/transferable;1"].createInstance(Ci.nsITransferable);
  transferable.init(null);
  transferable.addDataFlavor(flavor);
  clipboard.getData(transferable, type);
  const data = {};
  transferable.getTransferData(flavor, data);
  const stream = Cc["@mozilla.org/binaryinputstream;1"].createInstance(Ci.nsIBinaryInputStream);
  stream.setInputStream(data.value.QueryInterface(Ci.nsIInputStream));
  try {
    const length = stream.available();
    if (length > MAX_IMAGE_BYTES) throw new Error("image-too-large");
    const bytes = new ArrayBuffer(length);
    stream.readArrayBuffer(length, bytes);
    return new Blob([bytes], { type: flavor });
  } finally {
    stream.close();
  }
}

function blobDataURL(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}
